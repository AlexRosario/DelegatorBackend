import * as cheerio from 'cheerio';
import prisma from '../../prisma/prisma';
import { makeBillId } from '../ingestion/makeBillId';
import { markSource } from './sourceStatus';

/**
 * congress.gov "Most-Viewed Bills": a weekly top-10 list ("compiled from weekly
 * usage statistics"), published only as a single-item RSS feed with no archive.
 * We fetch it daily and keep a dated snapshot per day, so history starts the day
 * this ships. Source of the Trending tab.
 */
export const MOST_VIEWED_SOURCE = 'congressMostViewed';
export const MOST_VIEWED_FEED_URL = 'https://www.congress.gov/rss/most-viewed-bills.xml';
export const MOST_VIEWED_PAGE_URL = 'https://www.congress.gov/most-viewed-bills';

const FETCH_TIMEOUT_MS = 20_000;

/** congress.gov URL slug → our bill type. */
const SLUG_TYPE: Record<string, string> = {
	'house-bill': 'hr',
	'senate-bill': 's',
	'house-resolution': 'hres',
	'senate-resolution': 'sres',
	'house-joint-resolution': 'hjres',
	'senate-joint-resolution': 'sjres',
	'house-concurrent-resolution': 'hconres',
	'senate-concurrent-resolution': 'sconres',
};

export type MostViewedRow = { rank: number; url: string; billId: string | null; headline: string | null };

/** The feed's ranked list. rank is the position in the feed (1-based), whether or not we can map the link. */
export function parseMostViewed(xml: string): MostViewedRow[] {
	const $ = cheerio.load(xml, { xmlMode: true });
	const html = $('channel > item').first().find('description').text();
	if (!html) return [];
	const list = cheerio.load(html);
	return list('ol > li')
		.toArray()
		.map((li, n) => {
			const a = list(li).find('a').first();
			const url = (a.attr('href') ?? '').trim();
			const m = /\/bill\/(\d+)(?:st|nd|rd|th)-congress\/([a-z-]+)\/(\d+)/.exec(url);
			const type = m ? SLUG_TYPE[m[2]] : undefined;
			const billId = m && type ? makeBillId(Number(m[1]), type, m[3]) : null;
			// "<a>H.R.6509</a> [119th] - SAFE Drugs Act of 2025" → "SAFE Drugs Act of 2025"
			const headline = list(li).text().replace(/^[^]*?\]\s*-\s*/, '').replace(/\s+/g, ' ').trim() || null;
			return { rank: n + 1, url, billId, headline };
		})
		.filter((r) => r.url);
}

/** Today's date in Eastern time, as a UTC-midnight Date (what a @db.Date column stores). */
export function etToday(now = new Date()): Date {
	return new Date(`${now.toLocaleDateString('en-CA', { timeZone: 'America/New_York' })}T00:00:00Z`);
}

export async function hasMostViewedSnapshot(day = etToday()): Promise<boolean> {
	return (await prisma.attentionItem.count({ where: { source: MOST_VIEWED_SOURCE, observedOn: day } })) > 0;
}

/**
 * Fetch the feed and store it as today's snapshot, replacing any earlier run
 * today (the feed changes weekly, so a same-day rerun must not merge two lists).
 * Unmatched links (a bill we don't have) are logged and stored with billId null.
 * Never throws for a feed problem: logs and returns a message instead.
 */
export async function snapshotMostViewed(now = new Date()): Promise<{ message: string; saved: number }> {
	let xml: string;
	try {
		const res = await fetch(MOST_VIEWED_FEED_URL, {
			headers: { 'User-Agent': 'Mozilla/5.0 (DelegatorBackend)', Accept: 'application/rss+xml, application/xml' },
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
		if (!res.ok) {
			await markSource(MOST_VIEWED_SOURCE, false, `HTTP ${res.status}`);
			return { message: `feed HTTP ${res.status}; nothing saved`, saved: 0 };
		}
		xml = await res.text();
	} catch (err) {
		await markSource(MOST_VIEWED_SOURCE, false, (err as Error).name);
		return { message: `feed fetch failed (${(err as Error).name}); nothing saved`, saved: 0 };
	}

	const rows = parseMostViewed(xml);
	if (!rows.length) {
		await markSource(MOST_VIEWED_SOURCE, false, 'no items');
		return { message: 'feed had no items; nothing saved', saved: 0 };
	}

	const ids = rows.flatMap((r) => (r.billId ? [r.billId] : []));
	const known = new Set((await prisma.bill.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((b) => b.id));
	const unmatched = rows.filter((r) => !r.billId || !known.has(r.billId));
	for (const r of unmatched) console.warn(`[most-viewed] #${r.rank} not matched to a bill: ${r.billId ?? r.url}`);

	const observedOn = etToday(now);
	const seen = new Set<string>();
	const data = rows.map((r) => {
		// A bill listed twice keeps its best rank (the unique key allows one row per bill per day).
		const billId = r.billId && known.has(r.billId) && !seen.has(r.billId) ? r.billId : null;
		if (billId) seen.add(billId);
		return { source: MOST_VIEWED_SOURCE, billId, rank: r.rank, url: r.url, headline: r.headline, observedOn };
	});
	await prisma.$transaction([
		prisma.attentionItem.deleteMany({ where: { source: MOST_VIEWED_SOURCE, observedOn } }),
		prisma.attentionItem.createMany({ data }),
	]);
	await markSource(MOST_VIEWED_SOURCE, true);
	const matched = data.filter((d) => d.billId).length;
	return { message: `observedOn=${observedOn.toISOString().slice(0, 10)} listed=${rows.length} matched=${matched} unmatched=${rows.length - matched}`, saved: data.length };
}
