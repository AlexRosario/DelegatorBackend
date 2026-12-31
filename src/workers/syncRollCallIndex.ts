import { Prisma } from '@prisma/client';
import * as cheerio from 'cheerio';
import prisma from '../../prisma/prisma';
import { CURRENT_CONGRESS, congressStart } from '../services/congress';
import { getRollCallXml } from '../services/rollCallXml';
import { errSummary } from '../utils/safeError';

/**
 * Roll calls congress.gov doesn't attach to a bill's actions (amendment and procedural votes, mostly), from
 * each chamber's own vote list: the Senate's vote menu per session and the House Clerk's numbered roll files.
 * Each becomes a RollCall with source 'index', linked to its bill (an amendment vote to the bill it amends),
 * and is then filled by the regular vote sync. Out of scope: nominations (PN), and votes with no bill in our
 * DB (quorum calls, the Journal, the Speaker election), which are skipped and counted.
 *
 * Every vote file is fetched upstream once (RollCallXmlCache), 300 ms apart; later runs read the cache, so
 * the daily cost is the two Senate menus plus each day's new roll calls.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const UA = { 'User-Agent': 'Mozilla/5.0 (DelegatorBackend)' };
const PACE_MS = 300;

type IndexVote = { chamber: 'House' | 'Senate'; session: number; rollNumber: number; url: string };
type Meta = { billId: string | null; date: Date; question: string; result: string };

const pad = (n: number, w: number) => String(n).padStart(w, '0');
const houseUrl = (year: number, n: number) => `https://clerk.house.gov/evs/${year}/roll${pad(n, 3)}.xml`;
const senateUrl = (congress: number, session: number, n: number) =>
	`https://www.senate.gov/legislative/LIS/roll_call_votes/vote${congress}${session}/vote_${congress}_${session}_${pad(n, 5)}.xml`;

/** "H.R. 2347", "H R 185", "S.J.Res. 12", "H RES 977" → "119-hr-2347" (null when it isn't a bill or resolution). */
export function billIdFrom(doc: string | undefined, congress: number): string | null {
	const m = doc
		?.replace(/[.\s]/g, '')
		.toLowerCase()
		.match(/^(hr|s|hres|sres|hjres|sjres|hconres|sconres)(\d+)$/);
	return m ? `${congress}-${m[1]}-${Number(m[2])}` : null;
}

/** Wall-clock time in Washington → UTC Date (handles DST via Intl, no tz library). */
function easternToUtc(y: number, mo: number, d: number, h = 12, mi = 0): Date {
	const guess = Date.UTC(y, mo, d, h, mi);
	const asEt = new Date(new Date(guess).toLocaleString('en-US', { timeZone: 'America/New_York' }));
	const asUtc = new Date(new Date(guess).toLocaleString('en-US', { timeZone: 'UTC' }));
	return new Date(guess + (asUtc.getTime() - asEt.getTime()));
}
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Bill, date, question and result from a vote file's header. null when it isn't vote XML. */
export function parseVoteMeta(xml: string, congress: number): Meta | null {
	const $ = cheerio.load(xml, { xmlMode: true });
	const t = (sel: string) => $(sel).first().text().trim();
	if ($('rollcall-vote').length) {
		// House: <action-date>7-Jan-2026</action-date> <action-time time-etz="16:57">
		const [d, mon, y] = t('action-date').split('-');
		const [h, mi] = ($('action-time').attr('time-etz') ?? '12:00').split(':').map(Number);
		const mo = MONTHS.indexOf((mon ?? '').slice(0, 3).toLowerCase());
		if (mo < 0) return null;
		const amendment = t('amendment-num');
		// amendment-num is the amendment's order within the bill, not its H.Amdt. number.
		const question = [t('vote-question'), amendment && `(Amendment ${amendment})`].filter(Boolean).join(' ');
		return { billId: billIdFrom(t('legis-num'), congress), date: easternToUtc(+y, mo, +d, h, mi), question, result: t('vote-result') };
	}
	if ($('roll_call_vote').length) {
		// Senate: <vote_date>November 18, 2026,  12:42 PM</vote_date>
		const m = t('vote_date').match(/^(\w+) (\d+), (\d{4}),\s+(\d+):(\d+) (AM|PM)/);
		if (!m) return null;
		const mo = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase());
		const h = (Number(m[4]) % 12) + (m[6] === 'PM' ? 12 : 0);
		const doc = t('amendment > amendment_to_document_number') || `${t('document > document_type')} ${t('document > document_number')}`;
		return {
			billId: billIdFrom(doc, congress),
			date: easternToUtc(+m[3], mo, +m[2], h, +m[5]),
			question: t('vote_question_text') || t('question'),
			result: t('vote_result_text') || t('vote_result'),
		};
	}
	return null;
}

/** The Senate's vote menu for one session, without nominations. */
async function senateMenu(congress: number, session: number): Promise<IndexVote[]> {
	const url = `https://www.senate.gov/legislative/LIS/roll_call_lists/vote_menu_${congress}_${session}.xml`;
	const res = await fetch(url, { headers: UA });
	if (!res.ok) return [];
	const $ = cheerio.load(await res.text(), { xmlMode: true });
	const out: IndexVote[] = [];
	$('votes > vote').each((_, el) => {
		const issue = $(el).find('issue').text().trim();
		const n = Number($(el).find('vote_number').text());
		if (!n || !issue || /^PN/i.test(issue)) return; // nominations (and votes with no issue) are out of scope
		out.push({ chamber: 'Senate', session, rollNumber: n, url: senateUrl(congress, session, n) });
	});
	return out;
}

export async function syncRollCallIndex(opts: { congress?: number } = {}) {
	const congress = opts.congress ?? CURRENT_CONGRESS;
	const firstYear = congressStart(congress).getUTCFullYear();
	const sessions = [1, 2].filter((s) => firstYear + s - 1 <= new Date().getUTCFullYear());

	// Roll calls we already have, as "chamber|session|rollNumber" (one physical vote) for this Congress.
	const existing = await prisma.rollCall.findMany({ where: { bill: { congress } }, select: { chamber: true, session: true, rollNumber: true } });
	const keyOf = (chamber: string, session: number, n: number) => `${chamber}|${session}|${n}`;
	const known = new Set(existing.map((r) => keyOf(r.chamber, r.session, r.rollNumber)));
	const billIds = new Set((await prisma.bill.findMany({ where: { congress }, select: { id: true } })).map((b) => b.id));

	let fetched = 0;
	let created = 0;
	const skipped = { noBill: 0, billNotStored: 0, unavailable: 0 };

	/** Fetch (or read cached) one vote file and store it as an index RollCall. Returns false when it doesn't exist yet. */
	async function take(v: IndexVote): Promise<boolean> {
		const res = await getRollCallXml(v.url);
		// Every upstream request is paced, including 404s and senate.gov's "not available" page (never cached).
		if (!(res.ok && res.cache === 'hit')) {
			fetched++;
			await sleep(PACE_MS);
		}
		if (!res.ok || !/^\s*<\?xml/.test(res.xml)) return false;
		const meta = parseVoteMeta(res.xml, congress);
		if (!meta) return false;
		if (!meta.billId) return skipped.noBill++, true;
		if (!billIds.has(meta.billId)) return skipped.billNotStored++, true;
		try {
			await prisma.rollCall.create({
				data: { billId: meta.billId, chamber: v.chamber, session: v.session, rollNumber: v.rollNumber, date: meta.date, question: meta.question, result: meta.result, source: 'index', url: v.url },
			});
			known.add(keyOf(v.chamber, v.session, v.rollNumber));
			created++;
			// A passage vote congress.gov didn't attach to the bill: kept, but it doesn't drive MemberVote (its
			// question isn't congress.gov's action text). Logged so the gap is visible.
			if (/^On (Passage|the Joint Resolution|the Resolution|the Concurrent Resolution|Motion to Suspend the Rules and Pass)/i.test(meta.question))
				console.log(`[rollcall-index] passage vote only in the ${v.chamber} list: ${meta.billId} #${v.rollNumber} (${meta.question.slice(0, 60)})`);
		} catch (err) {
			// Stored meanwhile under the same bill (the unique includes the session, so it's the same vote).
			if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') known.add(keyOf(v.chamber, v.session, v.rollNumber));
			else console.warn(`[rollcall-index] ${v.url}: ${errSummary(err)}`);
		}
		return true;
	}

	// Senate: the menu lists every vote, so only the ones we lack are read.
	for (const session of sessions) {
		for (const v of await senateMenu(congress, session))
			if (!known.has(keyOf('Senate', session, v.rollNumber)) && !(await take(v))) skipped.unavailable++;
		await sleep(PACE_MS);
	}

	// House: roll files are numbered from 1 each year with no list, so walk the numbers and stop after
	// three in a row that don't exist past the highest we know.
	for (const session of sessions) {
		const year = firstYear + session - 1;
		const highestKnown = Math.max(0, ...existing.filter((r) => r.chamber === 'House' && r.session === session).map((r) => r.rollNumber));
		let misses = 0;
		for (let n = 1; misses < 3; n++) {
			if (known.has(keyOf('House', session, n))) continue;
			if (await take({ chamber: 'House', session, rollNumber: n, url: houseUrl(year, n) })) misses = 0;
			else if (n > highestKnown) misses++;
			else skipped.unavailable++;
		}
	}

	return {
		created,
		fetched,
		skipped,
		message: `index roll calls: ${created} created, ${fetched} fetched; skipped ${JSON.stringify(skipped)}`,
	};
}
