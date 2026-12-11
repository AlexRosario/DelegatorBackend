import { Prisma, type BillEventType } from '@prisma/client';
import prisma from '../../prisma/prisma';
import { billLabel, billTypeOf } from './billLabel';
import { parseTally } from '../ingestion/billEvents';
import { CURRENT_CONGRESS } from './congress';
import { failedOverrideIds } from './vetoes';
import { MOST_VIEWED_PAGE_URL, MOST_VIEWED_SOURCE } from './mostViewed';
import { GDELT_CHANNELS, GDELT_HOME_URL, GDELT_SOURCE } from './gdeltReports';
import { NEWS_SOURCE, OUTLETS } from './newsFeeds';
import { parseShowId } from './pdfLinks';
import { STALE_AFTER_MS } from './sourceStatus';
import { companionKey, ScoredGroup, scoreGroups, SignalRow, Signals, SRC, TRENDING, trendingLine } from './trending';

/**
 * "What's Moving" log (GET /log). Two tabs:
 *  - pertinent: every pending bill in the current Congress, ranked by stage
 *               (national order cached 15 min; per-reader reorder within a tier)
 *  - trending:  one combined list from outside attention (AttentionItem) over 7 days:
 *               congress.gov most viewed, GDELT daily reports, free outlets' news feeds
 */

export type LogTab = 'pertinent' | 'trending';
export type EntryType = 'advanced' | 'rollcall' | 'yourRep';
type ReasonType = Exclude<EntryType, 'yourRep'>;

type Reason = { type: ReasonType; score: number; date: Date; line: string; tag: string };

export type LogReader = {
	userId: number;
	reps: { id: string; name: string; firstName: string | null; lastName: string | null; chamber: string | null }[];
};

const DAY = 864e5;
const WINDOW_DAYS = 7;
const CACHE_MS = 15 * 60_000;
const DECAY_PER_DAY = 3;

const EVENT_POINTS: Record<BillEventType, number> = {
	toPresident: 50,
	signed: 50,
	vetoed: 50,
	passedHouse: 40,
	passedSenate: 40,
	passedBoth: 40,
	reported: 20,
};
const EVENT_TAG: Record<BillEventType, string> = {
	reported: 'Cleared committee',
	passedHouse: 'Passed House',
	passedSenate: 'Passed Senate',
	passedBoth: 'Passed both chambers',
	toPresident: 'Sent to President',
	signed: 'Signed into law',
	vetoed: 'Vetoed',
};
const FINISHED_STAGES = new Set(['Became Law', 'Vetoed', 'Failed']);
const RESOLUTION = new Set(['hres', 'sres', 'hconres', 'sconres', 'hjres', 'sjres']);

// Simple resolutions (H.Res./S.Res.) only need one chamber and are mostly
// commemorative ("designating National X Week", adopted by unanimous consent), so
// their adoption scores like a committee report rather than a chamber passage.
const SIMPLE_RES_PASSED_POINTS = 20;
const SIMPLE_RES = new Set(['hres', 'sres']);

const eventPoints = (type: BillEventType, billId: string) =>
	(type === 'passedHouse' || type === 'passedSenate') && SIMPLE_RES.has(billTypeOf(billId)) ? SIMPLE_RES_PASSED_POINTS : EVENT_POINTS[type];

/** Roll-call timestamps are UTC; Congress works on Eastern time (a 9:44pm vote is that day). */
export function etDay(d: Date): Date {
	return new Date(`${d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' })}T00:00:00Z`);
}

const daysAgo = (date: Date, now: Date) => Math.max(0, Math.floor((now.getTime() - date.getTime()) / DAY));
const decayed = (base: number, date: Date, now: Date) => base - DECAY_PER_DAY * daysAgo(date, now);
const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const tallyText = (t: [number, number]) => `${t[0]}–${t[1]}`;

// ---------- plain-English lines ----------

type EventDetail = { text?: string; chamber?: 'House' | 'Senate'; tally?: [number, number]; method?: string } | null;

export function eventLine(type: BillEventType, billId: string, detail: EventDetail): string {
	const X = billLabel(billId);
	switch (type) {
		case 'passedHouse':
		case 'passedSenate': {
			const chamber = type === 'passedHouse' ? 'House' : 'Senate';
			const verb = RESOLUTION.has(billTypeOf(billId)) && billTypeOf(billId) !== 'hjres' && billTypeOf(billId) !== 'sjres'
				? `was adopted by the ${chamber}`
				: `passed the ${chamber}`;
			if (detail?.tally) return `${X} ${verb}, ${tallyText(detail.tally)}.`;
			if (detail?.method === 'voice') return `${X} ${verb} by voice vote.`;
			if (detail?.method === 'unanimous') return `${X} ${verb} by unanimous consent.`;
			return `${X} ${verb}.`;
		}
		case 'passedBoth':
			return `${X} has now passed both the House and the Senate.`;
		case 'toPresident':
			return `${X} was sent to the President's desk.`;
		case 'signed':
			return `${X} was signed into law.`;
		case 'vetoed':
			return `The President vetoed ${X}.`;
		case 'reported':
			return `${X} was approved by a ${/Senator/.test(detail?.text ?? '') ? 'Senate' : 'House'} committee.`;
	}
}

type VoteKind = { phrase: string; short: string; passage: boolean };

/** What a roll call was about, from congress.gov's action text. `{X}` = bill label. */
export function rollCallKind(question: string, billId: string): VoteKind {
	const q = question.toLowerCase();
	const adopt = RESOLUTION.has(billTypeOf(billId)) && !/^(hjres|sjres)$/.test(billTypeOf(billId));
	if (/cloture/.test(q)) return { phrase: 'to end debate on {X}', short: 'on ending debate', passage: false };
	if (/motion to proceed/.test(q)) return { phrase: 'to start debate on {X}', short: 'on starting debate', passage: false };
	if (/recommit/.test(q)) return { phrase: 'to send {X} back to committee', short: 'on sending it back to committee', passage: false };
	if (/waive/.test(q)) return { phrase: 'to waive budget rules for {X}', short: 'on waiving budget rules', passage: false };
	if (/veto/.test(q)) return { phrase: 'to override the veto of {X}', short: 'on overriding the veto', passage: false };
	if (/conference report/.test(q)) return { phrase: 'to approve the final version of {X}', short: 'on the final version', passage: true };
	if (/previous question|providing for (the )?consideration/.test(q)) return { phrase: 'on the rules for debating {X}', short: 'on the rules for debate', passage: false };
	if (/amendment/.test(q) && !/pass/.test(q)) return { phrase: 'on an amendment to {X}', short: 'on an amendment', passage: false };
	if (/pass|passage|agreeing to the (resolution|concurrent resolution|joint resolution)|agreed to in (house|senate)/.test(q)) {
		return { phrase: adopt ? 'to adopt {X}' : 'to pass {X}', short: '', passage: true };
	}
	return { phrase: 'on {X}', short: 'on a procedural vote', passage: false };
}

export function rollCallLine(chamber: string, question: string, billId: string): string {
	const X = billLabel(billId);
	const kind = rollCallKind(question, billId);
	const phrase = kind.phrase.replace('{X}', X);
	const tally = parseTally(question);
	const failed = /fail|not agreed|rejected|not invoked|not sustained/i.test(question);
	if (!tally) return `The ${chamber} held a roll-call vote ${phrase}.`;
	return failed ? `A ${chamber} vote ${phrase} failed, ${tallyText(tally)}.` : `The ${chamber} voted ${tallyText(tally)} ${phrase}.`;
}

// ---------- shared ----------

// Same filter as the bill feed: "Reserved for the Speaker" placeholders have no content.
const NOT_RESERVED: Prisma.BillWhereInput = { NOT: { title: { startsWith: 'Reserved for the', mode: 'insensitive' } } };

async function recentEventsAndRollCalls(now: Date) {
	const since = new Date(now.getTime() - WINDOW_DAYS * DAY);
	const [events, rollCalls] = await Promise.all([
		prisma.billEvent.findMany({ where: { date: { gte: since, lte: now } }, select: { billId: true, type: true, date: true, detail: true } }),
		prisma.rollCall.findMany({ where: { date: { gte: since, lte: now } }, select: { billId: true, chamber: true, date: true, question: true } }),
	]);
	const eventTypesByBill = new Map<string, Set<string>>();
	for (const e of events) {
		if (!eventTypesByBill.has(e.billId)) eventTypesByBill.set(e.billId, new Set());
		eventTypesByBill.get(e.billId)!.add(e.type);
	}
	return { events, rollCalls, eventTypesByBill };
}

// ---------- Pertinent v2: every pending bill, ranked by stage ----------

export type Tier = 'toPresident' | 'vetoed' | 'passedBoth' | 'passedOneChamber' | 'reported' | 'introduced';
// Vetoed sits just below the President's desk: an override is the last step before law.
const TIER_RANK: Record<Tier, number> = { toPresident: 6, vetoed: 5, passedBoth: 4, passedOneChamber: 3, reported: 2, introduced: 1 };
const TIER_TAG: Record<Tier, string> = {
	toPresident: "On the President's desk",
	vetoed: 'Vetoed: override possible',
	passedBoth: 'Passed both chambers',
	passedOneChamber: 'Passed one chamber',
	reported: 'Cleared committee',
	introduced: 'In committee',
};
const CONRES = new Set(['hconres', 'sconres']);

/** One pending bill in the national order. Small on purpose: thousands of these are cached. */
export type PendingItem = {
	billId: string;
	tier: Tier;
	policyArea: string | null;
	sponsorBioguideId: string | null;
	latestActionDate: Date | null;
	week: Reason | null; // best roll call / milestone in the last 7 days (in-tier boost)
};

const OVERRIDDEN_IN = /passed (house|senate) over veto/i;

/**
 * Stage → tier, or null when the bill is done: became law, failed, a veto whose
 * override already failed, or a resolution that needs no President (simple res
 * adopted by its chamber, concurrent res agreed to by both).
 */
function tierOf(stage: string | null, billType: string, reported: boolean, overrideFailed = false): Tier | null {
	if (stage === 'Vetoed') return overrideFailed ? null : 'vetoed';
	if (FINISHED_STAGES.has(stage ?? '')) return null;
	if (stage === 'To President') return 'toPresident';
	if (stage === 'Passed Both Chambers') return CONRES.has(billType) || SIMPLE_RES.has(billType) ? null : 'passedBoth';
	if (stage === 'Passed House' || stage === 'Passed Senate') return SIMPLE_RES.has(billType) ? null : 'passedOneChamber';
	return reported ? 'reported' : 'introduced';
}

/** National order of every pending bill in the current Congress. No personal data. */
export async function buildPending(now: Date): Promise<PendingItem[]> {
	const [bills, reportedRows, { events, rollCalls }, vetoed] = await Promise.all([
		prisma.bill.findMany({
			where: { congress: CURRENT_CONGRESS, OR: [{ stage: null }, { stage: { notIn: ['Became Law', 'Failed'] } }], ...NOT_RESERVED },
			select: { id: true, billType: true, stage: true, policyArea: true, sponsorBioguideId: true, latestActionDate: true },
		}),
		prisma.billEvent.findMany({ where: { type: 'reported', date: { lte: now }, bill: { congress: CURRENT_CONGRESS } }, select: { billId: true }, distinct: ['billId'] }),
		recentEventsAndRollCalls(now),
		failedOverrideIds(),
	]);
	const reported = new Set(reportedRows.map((r) => r.billId));
	const overrideFailed = new Set(vetoed);

	// This week's best signal per bill (same lines/scores as v1).
	const week = new Map<string, Reason>();
	const offer = (billId: string, r: Reason) => {
		const prev = week.get(billId);
		if (!prev || r.score > prev.score) week.set(billId, r);
	};
	for (const e of events) {
		offer(e.billId, { type: 'advanced', score: decayed(eventPoints(e.type, e.billId), e.date, now), date: e.date, line: eventLine(e.type, e.billId, e.detail as EventDetail), tag: EVENT_TAG[e.type] });
	}
	for (const rc of rollCalls) {
		offer(rc.billId, { type: 'rollcall', score: decayed(30, etDay(rc.date), now), date: etDay(rc.date), line: rollCallLine(rc.chamber, rc.question, rc.billId), tag: 'Roll-call vote' });
	}

	const items: PendingItem[] = [];
	for (const b of bills) {
		const tier = tierOf(b.stage, b.billType, reported.has(b.id), overrideFailed.has(b.id));
		if (tier) items.push({ billId: b.id, tier, policyArea: b.policyArea, sponsorBioguideId: b.sponsorBioguideId, latestActionDate: b.latestActionDate, week: week.get(b.id) ?? null });
	}
	return items.sort(nationalCompare);
}

function nationalCompare(a: PendingItem, b: PendingItem): number {
	return (
		TIER_RANK[b.tier] - TIER_RANK[a.tier] ||
		(b.week?.score ?? -Infinity) - (a.week?.score ?? -Infinity) ||
		(b.latestActionDate?.getTime() ?? 0) - (a.latestActionDate?.getTime() ?? 0) ||
		a.billId.localeCompare(b.billId)
	);
}

type Build = { gen: string; at: number; generatedAt: string; now: Date; items: Promise<PendingItem[]> };
const pendingBuilds = new Map<string, Build>(); // gen -> build; recent ones kept so open cursors keep paging
let currentPendingGen: string | null = null;
const KEEP_BUILDS = 4;

function remember(b: Build) {
	pendingBuilds.set(b.gen, b);
	b.items.catch(() => pendingBuilds.delete(b.gen)); // never keep a failure
	while (pendingBuilds.size > KEEP_BUILDS) pendingBuilds.delete(pendingBuilds.keys().next().value!);
}

/** The pending order for a cursor's generation if still held, else the current one (rebuilt every 15 min). */
export function pendingBuild(opts: { gen?: string; asOf?: Date }): Build {
	if (opts.gen) {
		const held = pendingBuilds.get(opts.gen);
		if (held) return held;
	}
	if (opts.asOf) {
		// Dev only (asOf): one build per date per 15 min, kept alongside the live ones.
		const key = `asOf:${isoDay(opts.asOf)}`;
		const recent = [...pendingBuilds.values()].reverse().find((b) => b.gen.startsWith(key) && Date.now() - b.at < CACHE_MS);
		if (recent) return recent;
		const b: Build = { gen: `${key}@${Date.now()}`, at: Date.now(), generatedAt: opts.asOf.toISOString(), now: opts.asOf, items: buildPending(opts.asOf) };
		remember(b);
		return b;
	}
	const cur = currentPendingGen ? pendingBuilds.get(currentPendingGen) : undefined;
	if (cur && Date.now() - cur.at < CACHE_MS) return cur;
	const now = new Date();
	const b: Build = { gen: String(now.getTime()), at: now.getTime(), generatedAt: now.toISOString(), now, items: buildPending(now) };
	currentPendingGen = b.gen;
	remember(b);
	return b;
}

// Cursor: opaque to clients. gen pins the national order; votedAt pins which of the
// reader's votes and follows count for ordering, so voting or following mid-scroll
// can't reshuffle later pages. (Changing topics mid-scroll can: the client should
// restart from page 1 after saving topics.)
type Cursor = { g: string; o: number; v: number };
export const encodeCursor = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString('base64url');
export function decodeCursor(s: string): Cursor | null {
	try {
		const c = JSON.parse(Buffer.from(s, 'base64url').toString());
		return typeof c?.g === 'string' && Number.isInteger(c.o) && c.o >= 0 && Number.isFinite(c.v) ? c : null;
	} catch {
		return null;
	}
}

export type PendingEntry = {
	billId: string;
	title: string;
	headline: string | null;
	tier: Tier;
	followed: boolean;
	type: EntryType | 'pending';
	line: string;
	whyYou: string | null;
	tags: string[];
	action: 'vote' | 'message';
	myVote: 'Yes' | 'No' | null;
	eventDate: string | null; // date the line refers to
};

/**
 * One page of the reader's ordering. Within a tier (never across): bills they
 * follow, then bills in topics they follow, then ones they haven't voted on, then
 * ones their reps sponsored or voted on, then this week's movers, then latest
 * action. Each personal key only splits a tier into stable buckets, so the reorder
 * is one O(n) pass over the cached national order — no per-reader cache.
 */
export async function pendingPage(
	build: Build,
	reader: LogReader | null,
	opts: { offset: number; limit: number; votedAt: number }
): Promise<{ entries: PendingEntry[]; nextOffset: number | null }> {
	const items = await build.items;
	let ordered = items;
	if (reader) {
		const repIds = reader.reps.map((r) => r.id);
		const pinned = new Date(opts.votedAt);
		const [votedRows, repVoteRows, followRows, topicRows] = await Promise.all([
			prisma.vote.findMany({ where: { userId: reader.userId, date: { lte: pinned } }, select: { billId: true } }),
			repIds.length
				? prisma.rollCallVote.findMany({ where: { bioguideId: { in: repIds }, rollCall: { date: { lte: build.now } } }, select: { rollCall: { select: { billId: true } } }, distinct: ['rollCallId'] })
				: Promise.resolve([]),
			prisma.billFollow.findMany({ where: { userId: reader.userId, createdAt: { lte: pinned } }, select: { billId: true } }),
			prisma.userTopic.findMany({ where: { userId: reader.userId }, select: { policyArea: true } }),
		]);
		const voted = new Set(votedRows.map((v) => v.billId));
		const follows = new Set(followRows.map((f) => f.billId));
		const topics = new Set(topicRows.map((t) => t.policyArea));
		const repBills = new Set(repVoteRows.map((r) => r.rollCall.billId));
		const reps = new Set(repIds);
		const bucket = (i: PendingItem) =>
			(follows.has(i.billId) ? 0 : i.policyArea && topics.has(i.policyArea) ? 4 : 8) +
			(voted.has(i.billId) ? 2 : 0) +
			(reps.has(i.sponsorBioguideId ?? '') || repBills.has(i.billId) ? 0 : 1);
		// Stable: within a tier, sort by bucket and keep national order inside a bucket.
		const keyed = items.map((i, n) => ({ i, n, b: bucket(i) }));
		keyed.sort((x, y) => TIER_RANK[y.i.tier] - TIER_RANK[x.i.tier] || x.b - y.b || x.n - y.n);
		ordered = keyed.map((k) => k.i);
	}
	const slice = ordered.slice(opts.offset, opts.offset + opts.limit);
	const nextOffset = opts.offset + opts.limit < ordered.length ? opts.offset + opts.limit : null;
	return { entries: await hydrate(slice, reader, build.now), nextOffset };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shortDate = (d: Date, now: Date) =>
	`${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}${d.getUTCFullYear() !== now.getUTCFullYear() ? `, ${d.getUTCFullYear()}` : ''}`;

type ActionRow = { text?: string; type?: string; actionDate?: string; committees?: { name?: string }[] };

/** First committee the bill was referred to, as "House Ways and Means Committee". */
function referredCommittee(actions: ActionRow[], originChamber: string | null): string | null {
	const intro = [...actions].reverse().find((a) => a.committees?.length && /referred to/i.test(a.text ?? ''));
	const name = intro?.committees?.[0]?.name;
	if (!name) return null;
	const chamber = /senate/i.test(intro?.text ?? '') ? 'Senate' : /house/i.test(intro?.text ?? '') ? 'House' : originChamber;
	return chamber && !name.startsWith(chamber) ? `${chamber} ${name}` : name;
}

async function hydrate(slice: PendingItem[], reader: LogReader | null, now: Date): Promise<PendingEntry[]> {
	if (!slice.length) return [];
	const ids = slice.map((i) => i.billId);
	const [bills, events, myVotes, myFollows, myTopics] = await Promise.all([
		prisma.bill.findMany({
			where: { id: { in: ids } },
			select: { id: true, title: true, aiSummary: true, introducedDate: true, originChamber: true, latestActionDate: true, actions: true },
		}),
		prisma.billEvent.findMany({ where: { billId: { in: ids }, date: { lte: now } }, select: { billId: true, type: true, date: true, detail: true }, orderBy: { date: 'desc' } }),
		reader ? prisma.vote.findMany({ where: { userId: reader.userId, billId: { in: ids } }, select: { billId: true, vote: true } }) : Promise.resolve([]),
		reader ? prisma.billFollow.findMany({ where: { userId: reader.userId, billId: { in: ids } }, select: { billId: true } }) : Promise.resolve([]),
		reader ? prisma.userTopic.findMany({ where: { userId: reader.userId }, select: { policyArea: true } }) : Promise.resolve([]),
	]);
	const followed = new Set(myFollows.map((f) => f.billId));
	const topicSet = new Set(myTopics.map((t) => t.policyArea));
	const info = new Map(bills.map((b) => [b.id, b]));
	const latestEvent = new Map<string, (typeof events)[number]>(); // billId|type -> newest
	for (const e of events) if (!latestEvent.has(`${e.billId}|${e.type}`)) latestEvent.set(`${e.billId}|${e.type}`, e);
	const mine = new Map(myVotes.map((v) => [v.billId, v.vote]));
	const signals = reader
		? await repSignals(reader, slice.map((i) => ({ billId: i.billId, sponsorBioguideId: i.sponsorBioguideId })), now, null)
		: new Map<string, Map<string, RepSignal>>();

	return slice.flatMap((i) => {
		const b = info.get(i.billId);
		if (!b) return [];
		const X = billLabel(i.billId);
		const ev = (t: BillEventType) => latestEvent.get(`${i.billId}|${t}`);
		let line: string;
		let date: Date | null;
		if (i.week) {
			line = i.week.line;
			date = i.week.date;
		} else if (i.tier === 'toPresident') {
			date = ev('toPresident')?.date ?? b.latestActionDate;
			line = date ? `${X} is on the President's desk. Congress sent it on ${shortDate(date, now)}.` : `${X} is on the President's desk.`;
		} else if (i.tier === 'vetoed') {
			date = ev('vetoed')?.date ?? b.latestActionDate;
			const over = (Array.isArray(b.actions) ? (b.actions as ActionRow[]) : []).map((a) => OVERRIDDEN_IN.exec(a.text ?? '')?.[1]).find(Boolean);
			const done = over ? (over.toLowerCase() === 'house' ? 'House' : 'Senate') : null;
			line = done
				? `${X} was vetoed. The ${done} voted to override it; the ${done === 'House' ? 'Senate' : 'House'} needs a two-thirds vote too.`
				: `${X} was vetoed${date ? ` on ${shortDate(date, now)}` : ''}. Congress can override it with a two-thirds vote in each chamber.`;
		} else if (i.tier === 'passedBoth') {
			date = ev('passedBoth')?.date ?? b.latestActionDate;
			line = date ? `${X} passed both chambers on ${shortDate(date, now)}. Next it goes to the President.` : `${X} has passed both chambers. Next it goes to the President.`;
		} else if (i.tier === 'passedOneChamber') {
			const h = ev('passedHouse');
			const s = ev('passedSenate');
			const passed = h && (!s || h.date > s.date) ? 'House' : s ? 'Senate' : null;
			const other = passed === 'House' ? 'Senate' : passed === 'Senate' ? 'House' : null;
			date = (passed === 'House' ? h?.date : s?.date) ?? b.latestActionDate;
			line = passed && date ? `${X} is waiting on a ${other} vote. It passed the ${passed} on ${shortDate(date, now)}.` : `${X} passed one chamber and is waiting on the other.`;
		} else if (i.tier === 'reported') {
			const r = ev('reported');
			date = r?.date ?? b.latestActionDate;
			const chamber = /Senator/.test((r?.detail as EventDetail)?.text ?? '') ? 'Senate' : 'House';
			line = date ? `${X} cleared a ${chamber} committee on ${shortDate(date, now)} and is waiting for a floor vote.` : `${X} cleared committee and is waiting for a floor vote.`;
		} else {
			date = b.introducedDate;
			const committee = referredCommittee(Array.isArray(b.actions) ? (b.actions as ActionRow[]) : [], b.originChamber);
			line = `${X} was introduced${date ? ` ${shortDate(date, now)}` : ''}${committee ? ` and is in the ${committee}` : ''}.`;
		}

		const perRep = signals.get(i.billId);
		const vote = mine.get(i.billId);
		const myVote = vote === 'yes' || vote === 'Yes' || vote === 'Yea' ? 'Yes' : vote === 'no' || vote === 'No' || vote === 'Nay' ? 'No' : null;
		const tags = [TIER_TAG[i.tier]];
		if (i.week?.type === 'rollcall') tags.push(i.week.tag); // a milestone this week just restates the tier
		if (perRep) tags.unshift('Your rep');
		if (followed.has(i.billId)) tags.unshift('You follow this');
		else if (i.policyArea && topicSet.has(i.policyArea)) tags.unshift(`You follow ${i.policyArea}`);
		if (vote) tags.unshift(myVote ? `You voted ${myVote}` : 'You voted');
		return [
			{
				billId: i.billId,
				title: b.title,
				headline: (b.aiSummary as { headline?: string } | null)?.headline ?? null,
				tier: i.tier,
				followed: followed.has(i.billId),
				type: perRep ? 'yourRep' : i.week ? i.week.type : 'pending',
				line,
				whyYou: reader && perRep ? whyYouText(reader, perRep) : null,
				tags,
				action: vote ? 'message' : 'vote',
				myVote,
				eventDate: date ? isoDay(date) : null,
			},
		];
	});
}

// ---------- per-reader layer ----------

const voteWord = (v: string) => (v === 'Yea' ? 'Yes' : v === 'Nay' ? 'No' : v === 'Present' ? 'Present' : null);

type RepSignal = { sponsored: boolean; vote?: { vote: string; short: string } };

/** since=null: any roll call up to now; otherwise only this window. */
async function repSignals(reader: LogReader, candidates: { billId: string; sponsorBioguideId: string | null }[], now: Date, since: Date | null = new Date(now.getTime() - WINDOW_DAYS * DAY)) {
	const repIds = reader.reps.map((r) => r.id);
	const billIds = candidates.map((c) => c.billId);
	const votes = repIds.length
		? await prisma.rollCallVote.findMany({
				where: { bioguideId: { in: repIds }, rollCall: { billId: { in: billIds }, date: since ? { gte: since, lte: now } : { lte: now } } },
				select: { bioguideId: true, vote: true, rollCall: { select: { billId: true, date: true, question: true } } },
		  })
		: [];
	// Per bill+rep: the passage vote if there was one in the window, else the latest.
	const best = new Map<string, { vote: string; kind: VoteKind; date: Date }>();
	for (const v of votes) {
		const key = `${v.rollCall.billId}|${v.bioguideId}`;
		const kind = rollCallKind(v.rollCall.question, v.rollCall.billId);
		const prev = best.get(key);
		const better = !prev || (kind.passage && !prev.kind.passage) || (kind.passage === prev.kind.passage && v.rollCall.date > prev.date);
		if (better) best.set(key, { vote: v.vote, kind, date: v.rollCall.date });
	}
	const signals = new Map<string, Map<string, RepSignal>>(); // billId -> repId -> signal
	for (const c of candidates) {
		for (const rep of reader.reps) {
			const sponsored = c.sponsorBioguideId === rep.id;
			const b = best.get(`${c.billId}|${rep.id}`);
			if (!sponsored && !b) continue;
			if (!signals.has(c.billId)) signals.set(c.billId, new Map());
			signals.get(c.billId)!.set(rep.id, { sponsored, vote: b ? { vote: b.vote, short: b.kind.short } : undefined });
		}
	}
	return signals;
}

function whyYouText(reader: LogReader, perRep: Map<string, RepSignal>): string {
	const order = [...reader.reps].sort((a, b) => (a.chamber === 'House' ? 0 : 1) - (b.chamber === 'House' ? 0 : 1));
	const parts: string[] = [];
	for (const rep of order) {
		const s = perRep.get(rep.id);
		if (!s) continue;
		const role = rep.chamber === 'Senate' ? 'senator' : 'representative';
		const name = [rep.firstName, rep.lastName].filter(Boolean).join(' ') || rep.name;
		const acts: string[] = [];
		if (s.sponsored) acts.push('sponsored this bill');
		if (s.vote) {
			const w = voteWord(s.vote.vote);
			acts.push(w ? `voted ${w}${s.vote.short ? ` ${s.vote.short}` : ''}` : `didn't vote${s.vote.short ? ` ${s.vote.short}` : ''}`);
		}
		parts.push(`Your ${role}, ${name}, ${acts.join(' and ')}.`);
	}
	return parts.join(' ');
}

// ---------- Trending: outside attention (most viewed + GDELT reports + news), see trending.ts ----------

/**
 * Nothing quoted on the site, ever (no headlines, report text or quotes). GDELT report PDFs are never linked
 * (they count in signals.reports only). Two kinds:
 *  - news: an outlet's article, as a link.
 *  - broadcast: the TV broadcast a GDELT report cites for the bill, as plain text (no video link). Only when the
 *    report's cited sentence carries exactly one broadcast link (see pdfLinks.ts).
 */
export type TrendingCoverage =
	| {
			kind: 'news';
			outlet: string; // "Politico", "Roll Call"…
			url: string; // the article
			date: string; // YYYY-MM-DD
	  }
	| {
			kind: 'broadcast';
			outlet: string; // "CNN", "C-SPAN"…
			show: string; // "The Lead with Jake Tapper"
			date: string; // YYYY-MM-DD, air date in ET
	  };

export type TrendingEntry = {
	billId: string; // the group's most advanced bill
	title: string;
	headline: string | null; // our AI summary headline
	rank: number; // position in this list (1-based)
	tier: Tier | null; // null: not pending (became law, failed, older Congress…)
	followed: boolean;
	type: 'mostViewed'; // kept for the deployed frontend; the list now combines all sources
	line: string;
	whyYou: string | null;
	tags: string[];
	action: 'vote' | 'message' | 'read';
	myVote: 'Yes' | 'No' | null;
	eventDate: string; // most recent mention (YYYY-MM-DD)
	signals: Signals;
	coverage: TrendingCoverage[];
	companions: string[]; // other bills in the group (House/Senate companions, other NDAA vehicles)
	score: number;
};

export type TrendingSource = { name: string; url: string; lastSuccessOn: string | null; stale: boolean };

export type TrendingPage = {
	sources: TrendingSource[];
	/** Deprecated: the congress.gov source alone, for the frontend deployed before `sources`. Remove next release. */
	source: { name: string; url: string; observedOn: string | null };
	entries: TrendingEntry[];
};

/** Display order inside a companion group: became law, then by tier, then latest action. */
const advancement = (stage: string | null, tier: Tier | null) => (stage === 'Became Law' ? 10 : tier ? TIER_RANK[tier] : 0);

/** Union of current-Congress bills sharing a companion key with any of `ids`. Map: billId → group key. */
export async function companionGroups(ids: string[]): Promise<Map<string, string>> {
	const own = await prisma.billTitle.findMany({
		where: { billId: { in: ids }, titleType: 'short', bill: { congress: CURRENT_CONGRESS } },
		select: { billId: true, title: true },
	});
	const keys = [...new Set(own.map((t) => companionKey(t.title)))];
	const ndaa = keys.filter((k) => k.startsWith('national defense authorization act for fiscal year'));
	const others = keys.length
		? await prisma.billTitle.findMany({
				where: {
					titleType: 'short',
					bill: { congress: CURRENT_CONGRESS },
					OR: [
						...[...new Set(own.map((t) => t.title))].map((title) => ({ title: { equals: title, mode: 'insensitive' as const } })),
						...ndaa.map((k) => ({ title: { endsWith: k.replace('national defense authorization act for fiscal year', 'National Defense Authorization Act for Fiscal Year'), mode: 'insensitive' as const } })),
					],
				},
				select: { billId: true, title: true },
		  })
		: [];
	// Union-find. Same companion key is necessary but not sufficient: the bills must also be related by CRS
	// (any relationship type, cached in RelatedBills), except NDAA vehicles of the same fiscal year, which always
	// group. Same-name but unrelated bills, like the four "Stop Insider Trading Act" bills, stay apart because CRS
	// tagged them with other relations. CRS never tags some bills at all; when both bills were fetched and neither
	// has any relation, the shared name alone groups them (every such pair checked on 2026-12-10 was a real
	// House/Senate companion). Bills not fetched yet stay separate.
	const parent = new Map<string, string>();
	const find = (x: string): string => {
		while (parent.get(x) !== x) x = parent.get(x) ?? (parent.set(x, x), x);
		return x;
	};
	const union = (a: string, b: string) => parent.set(find(a), find(b));
	for (const id of ids) parent.set(id, id);
	const byKey = new Map<string, Set<string>>();
	for (const t of [...own, ...others]) {
		if (!parent.has(t.billId)) parent.set(t.billId, t.billId);
		const k = companionKey(t.title);
		byKey.set(k, (byKey.get(k) ?? new Set()).add(t.billId));
	}
	const multi = [...byKey].filter(([, s]) => s.size > 1);
	const relRows = await prisma.relatedBills.findMany({ where: { billId: { in: [...new Set(multi.flatMap(([, s]) => [...s]))] } }, select: { billId: true, related: true } });
	const rel = new Map(relRows.map((r) => [r.billId, new Set(r.related)]));
	const untagged = (id: string) => rel.get(id)?.size === 0;
	const related = (a: string, b: string) => !!(rel.get(a)?.has(b) || rel.get(b)?.has(a)) || (untagged(a) && untagged(b));
	for (const [k, set] of multi) {
		const list = [...set];
		const ndaaKey = k.startsWith('national defense authorization act for fiscal year');
		for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) if (ndaaKey || related(list[i], list[j])) union(list[i], list[j]);
	}
	return new Map([...parent.keys()].map((id) => [id, find(id)]));
}

async function trendingSources(now: Date): Promise<TrendingSource[]> {
	const [statuses, latest] = await Promise.all([
		prisma.sourceStatus.findMany(),
		// Fallback for sources with no status row yet (most-viewed snapshots taken before SourceStatus existed).
		prisma.attentionItem.groupBy({ by: ['source', 'outlet'], _max: { observedOn: true } }),
	]);
	const status = new Map(statuses.map((s) => [s.name, s.lastSuccessAt]));
	const pick = (names: string[], fallback: (Date | null | undefined)[]) => {
		const times = [...names.map((n) => status.get(n)), ...fallback].filter((d): d is Date => !!d).map((d) => d.getTime());
		const last = times.length ? new Date(Math.max(...times)) : null;
		return { lastSuccessOn: last ? isoDay(last) : null, stale: !last || now.getTime() - last.getTime() >= STALE_AFTER_MS };
	};
	const latestOf = (source: string, outlet?: string) => latest.filter((l) => l.source === source && (outlet === undefined || l.outlet === outlet)).map((l) => l._max.observedOn);
	return [
		{ name: 'Congress.gov', url: MOST_VIEWED_PAGE_URL, ...pick([MOST_VIEWED_SOURCE], latestOf(MOST_VIEWED_SOURCE)) },
		{ name: 'GDELT Project', url: GDELT_HOME_URL, ...pick(Object.keys(GDELT_CHANNELS).map((c) => `${GDELT_SOURCE}:${c}`), []) },
		...OUTLETS.filter((o) => o.enabled).map((o) => ({ name: o.name, url: o.homeUrl, ...pick([`${NEWS_SOURCE}:${o.key}`], []) })),
	];
}

type TrendingItem = {
	bill: { id: string; title: string; aiSummary: unknown; stage: string | null; policyArea: string | null; sponsorBioguideId: string | null };
	tier: Tier | null;
	companions: string[];
	g: Pick<ScoredGroup, 'signals' | 'score' | 'lastMention'>;
	coverage: TrendingCoverage[];
};
type TrendingNational = { sources: TrendingSource[]; legacy: TrendingPage['source']; items: TrendingItem[] };

// The list is the same for everyone: build it once per 10 minutes (per asOf day in dev) and personalize per reader.
const TRENDING_CACHE_MS = 10 * 60_000;
const trendingCache = new Map<string, { at: number; value: Promise<TrendingNational> }>();

function trendingNational(asOf?: Date): Promise<TrendingNational> {
	const key = asOf ? isoDay(asOf) : 'live';
	const hit = trendingCache.get(key);
	if (hit && Date.now() - hit.at < TRENDING_CACHE_MS) return hit.value;
	const value = buildTrendingNational(asOf ?? new Date());
	trendingCache.set(key, { at: Date.now(), value });
	value.catch(() => trendingCache.delete(key)); // never cache a failure
	return value;
}

async function buildTrendingNational(now: Date): Promise<TrendingNational> {
	const sources = await trendingSources(now);
	const legacy = { name: 'Congress.gov', url: MOST_VIEWED_PAGE_URL, observedOn: null as string | null };
	const srcs = [SRC.mostViewed, SRC.report, SRC.news];

	// Anchor the window on the newest data we have, so a full outage still shows the last good list.
	const newest = await prisma.attentionItem.findFirst({
		where: { source: { in: srcs }, billId: { not: null }, observedOn: { lte: now } },
		orderBy: { observedOn: 'desc' },
		select: { observedOn: true },
	});
	if (!newest) return { sources, legacy, items: [] };
	const from = new Date(newest.observedOn.getTime() - (TRENDING.windowDays - 1) * DAY);
	const rows = (await prisma.attentionItem.findMany({
		where: { source: { in: srcs }, billId: { not: null }, observedOn: { gte: from, lte: newest.observedOn } },
		select: { source: true, billId: true, rank: true, url: true, outlet: true, via: true, strong: true, observedOn: true, publishedAt: true },
	})) as SignalRow[];
	const mvDay = rows.filter((r) => r.source === SRC.mostViewed).reduce<Date | null>((d, r) => (!d || r.observedOn > d ? r.observedOn : d), null);
	legacy.observedOn = mvDay ? isoDay(mvDay) : null;

	const groupOf = await companionGroups([...new Set(rows.map((r) => r.billId))]);
	const top = scoreGroups(rows, (id) => groupOf.get(id) ?? id, mvDay).slice(0, TRENDING.limit);
	if (!top.length) return { sources, legacy, items: [] };

	// Every member of each group (companions with no signal of their own included), to pick the display bill.
	const members = new Map<string, string[]>();
	for (const [id, g] of groupOf) members.set(g, [...(members.get(g) ?? []), id]);
	const groupIds = (g: ScoredGroup) => [...new Set([...g.billIds, ...(members.get(g.key) ?? [])])];
	const ids = [...new Set(top.flatMap(groupIds))];

	const [bills, reportedRows, deadVetoes] = await Promise.all([
		prisma.bill.findMany({
			where: { id: { in: ids } },
			select: { id: true, title: true, aiSummary: true, congress: true, billType: true, stage: true, policyArea: true, sponsorBioguideId: true, lastActionDate: true },
		}),
		prisma.billEvent.findMany({ where: { billId: { in: ids }, type: 'reported', date: { lte: now } }, select: { billId: true }, distinct: ['billId'] }),
		failedOverrideIds(),
	]);
	const info = new Map(bills.map((b) => [b.id, b]));
	const reported = new Set(reportedRows.map((r) => r.billId));
	const overrideFailed = new Set(deadVetoes);
	const tierFor = (b: (typeof bills)[number]) => (b.congress !== CURRENT_CONGRESS ? null : tierOf(b.stage, b.billType, reported.has(b.id), overrideFailed.has(b.id)));
	const outletName = new Map(OUTLETS.map((o) => [o.key, o.name]));

	// News links: only verified 'about' links and Politico's exact bill links (ArticleBillLink), behind the flag.
	const links = TRENDING.showVerifiedLinks
		? await prisma.articleBillLink.findMany({
				where: { verdict: 'about', chosenBillId: { in: ids }, OR: [{ publishedAt: { gte: from } }, { publishedAt: null, checkedAt: { gte: from } }] },
				select: { url: true, outlet: true, publishedAt: true, checkedAt: true, chosenBillId: true },
				distinct: ['url', 'chosenBillId'],
		  })
		: [];
	// On-air mentions: GDELT references cited to exactly one broadcast, same flag (hand-checked in links:review).
	const broadcasts = TRENDING.showVerifiedLinks
		? (
				await prisma.gdeltReportRef.findMany({
					where: { billId: { in: ids }, showMatch: 'one', showId: { not: null }, report: { reportDate: { gte: from } } },
					select: { billId: true, showId: true },
				})
		  ).flatMap((r) => {
				const s = parseShowId(r.showId!);
				return s ? [{ billId: r.billId!, ...s }] : [];
		  })
		: [];

	const items = top.flatMap((g): TrendingItem[] => {
		const ranked = groupIds(g)
			.map((id) => info.get(id))
			.filter((b): b is (typeof bills)[number] => !!b)
			.sort((a, b) => advancement(b.stage, tierFor(b)) - advancement(a.stage, tierFor(a)) || (b.lastActionDate?.getTime() ?? 0) - (a.lastActionDate?.getTime() ?? 0));
		if (!ranked.length) return [];
		// Built field by field so headlines, report text, quotes and evidence never leave the server.
		const members = new Set(ranked.map((b) => b.id));
		const dated: { at: Date; c: TrendingCoverage }[] = [
			// GDELT reports count toward the score (signals.reports) but their PDFs are never linked: coverage is
			// only links to the article itself. GDELT is credited once, in `sources`.
			...links
				.filter((l) => l.chosenBillId && members.has(l.chosenBillId))
				.map((l) => {
					const at = l.publishedAt ?? l.checkedAt;
					return { at, c: { kind: 'news' as const, outlet: outletName.get(l.outlet) ?? l.outlet, url: l.url, date: isoDay(at) } };
				}),
			...broadcasts
				.filter((s) => members.has(s.billId))
				.map((s) => ({ at: s.airedAt, c: { kind: 'broadcast' as const, outlet: s.outlet, show: s.show, date: s.date } })),
		];
		// One entry per article, and per broadcast (outlet + show + air date).
		const seen = new Set<string>();
		const key = (c: TrendingCoverage) => (c.kind === 'news' ? c.url : `${c.outlet}|${c.show}|${c.date}`);
		const coverage = dated
			.sort((x, y) => y.at.getTime() - x.at.getTime())
			.flatMap(({ c }) => (seen.has(key(c)) ? [] : (seen.add(key(c)), [c])))
			.slice(0, TRENDING.coverageMax);
		const b = ranked[0];
		return [{ bill: b, tier: tierFor(b), companions: ranked.slice(1).map((c) => c.id), g: { signals: g.signals, score: g.score, lastMention: g.lastMention }, coverage }];
	});
	return { sources, legacy, items };
}

export async function trendingPage(reader: LogReader | null, asOf?: Date): Promise<TrendingPage> {
	const now = asOf ?? new Date();
	const { sources, legacy, items } = await trendingNational(asOf);
	const shownIds = items.map((p) => p.bill.id);

	const [myVotes, myFollows, myTopics] = await Promise.all([
		reader && shownIds.length ? prisma.vote.findMany({ where: { userId: reader.userId, billId: { in: shownIds } }, select: { billId: true, vote: true } }) : Promise.resolve([]),
		reader && shownIds.length ? prisma.billFollow.findMany({ where: { userId: reader.userId, billId: { in: shownIds } }, select: { billId: true } }) : Promise.resolve([]),
		reader ? prisma.userTopic.findMany({ where: { userId: reader.userId }, select: { policyArea: true } }) : Promise.resolve([]),
	]);
	const followed = new Set(myFollows.map((f) => f.billId));
	const topicSet = new Set(myTopics.map((t) => t.policyArea));
	const mine = new Map(myVotes.map((v) => [v.billId, v.vote]));
	const repSig = reader && items.length ? await repSignals(reader, items.map((p) => ({ billId: p.bill.id, sponsorBioguideId: p.bill.sponsorBioguideId })), now, null) : new Map<string, Map<string, RepSignal>>();

	const entries = items.map(({ g, bill: b, tier, companions, coverage }, n): TrendingEntry => {
		const perRep = repSig.get(b.id);
		const vote = mine.get(b.id);
		const myVote = vote === 'yes' || vote === 'Yes' || vote === 'Yea' ? 'Yes' : vote === 'no' || vote === 'No' || vote === 'Nay' ? 'No' : null;
		const tags: string[] = [];
		if (tier) tags.push(TIER_TAG[tier]);
		else if (b.stage === 'Became Law') tags.push('Became law');
		if (perRep) tags.unshift('Your rep');
		if (followed.has(b.id)) tags.unshift('You follow this');
		else if (b.policyArea && topicSet.has(b.policyArea)) tags.unshift(`You follow ${b.policyArea}`);
		if (vote) tags.unshift(myVote ? `You voted ${myVote}` : 'You voted');
		return {
			billId: b.id,
			title: b.title,
			headline: (b.aiSummary as { headline?: string } | null)?.headline ?? null,
			rank: n + 1,
			tier,
			followed: followed.has(b.id),
			type: 'mostViewed',
			line: trendingLine(g.signals),
			whyYou: reader && perRep ? whyYouText(reader, perRep) : null,
			tags,
			action: !tier ? 'read' : vote ? 'message' : 'vote',
			myVote,
			eventDate: isoDay(g.lastMention),
			signals: g.signals,
			coverage,
			companions,
			score: g.score,
		};
	});
	return { sources, source: legacy, entries };
}
