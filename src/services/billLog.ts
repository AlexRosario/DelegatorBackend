import { Prisma, type BillEventType } from '@prisma/client';
import prisma from '../../prisma/prisma';
import { billLabel, billTypeOf } from './billLabel';
import { MIN_GROUP_SIZE } from './privacy';
import { parseTally } from '../ingestion/billEvents';
import { CURRENT_CONGRESS } from './congress';
import { failedOverrideIds } from './vetoes';

/**
 * "What's Moving" log (GET /log). Two tabs:
 *  - pertinent: bill milestones (BillEvent) and roll calls from the last 7 days
 *  - trending:  Delegator activity (verified users, privacy-gated) + roll-call and
 *               latest-action recency
 * The national candidate pool (top 100, no personal data) is cached for 15 min;
 * per-reader parts (your rep, what you can do next) are layered on copies.
 */

export type LogTab = 'pertinent' | 'trending';
export type EntryType = 'advanced' | 'rollcall' | 'yourRep' | 'mentioned' | 'active' | 'update';
type ReasonType = Exclude<EntryType, 'yourRep' | 'mentioned'>;

type Reason = { type: ReasonType; score: number; date: Date; line: string; tag: string };

type Candidate = {
	billId: string;
	title: string;
	headline: string | null;
	finished: boolean;
	sponsorBioguideId: string | null;
	reasons: Reason[]; // best first
	score: number;
};

export type LogEntry = {
	billId: string;
	title: string;
	headline: string | null;
	type: EntryType;
	line: string;
	whyYou: string | null;
	tags: string[];
	action: 'vote' | 'message' | 'read';
	eventDate: string; // YYYY-MM-DD
	score: number;
};

export type LogReader = {
	userId: number;
	reps: { id: string; name: string; firstName: string | null; lastName: string | null; chamber: string | null }[];
};

const DAY = 864e5;
const WINDOW_DAYS = 7;
const POOL_SIZE = 100;
const PAGE_SIZE = 20;
const CACHE_MS = 15 * 60_000;
const YOUR_REP_BONUS = 25;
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

function updateLine(billId: string, latestActionText: string): string {
	const text = latestActionText.replace(/\s*\((CR|consideration)[^)]*\)/g, '').replace(/\s+/g, ' ').trim();
	const short = text.length > 140 ? `${text.slice(0, 137).replace(/\s+\S*$/, '')}…` : text;
	return `${billLabel(billId)}: ${short}`;
}

// ---------- national candidate pool ----------

type BillInfo = {
	id: string;
	title: string;
	aiSummary: Prisma.JsonValue;
	stage: string | null;
	sponsorBioguideId: string | null;
	latestActionText: string | null;
	latestActionDate: Date | null;
};

// Same filter as the bill feed: "Reserved for the Speaker" placeholders have no content.
const NOT_RESERVED: Prisma.BillWhereInput = { NOT: { title: { startsWith: 'Reserved for the', mode: 'insensitive' } } };

const BILL_SELECT = {
	id: true,
	title: true,
	aiSummary: true,
	stage: true,
	sponsorBioguideId: true,
	latestActionText: true,
	latestActionDate: true,
} as const;

function assemble(reasonsByBill: Map<string, Reason[]>, bills: BillInfo[], eventTypesByBill: Map<string, Set<string>>): Candidate[] {
	const info = new Map(bills.map((b) => [b.id, b]));
	const out: Candidate[] = [];
	for (const [billId, reasons] of reasonsByBill) {
		const b = info.get(billId);
		if (!b) continue;
		reasons.sort((x, y) => y.score - x.score || y.date.getTime() - x.date.getTime());
		const types = eventTypesByBill.get(billId);
		out.push({
			billId,
			title: b.title,
			headline: (b.aiSummary as { headline?: string } | null)?.headline ?? null,
			finished: FINISHED_STAGES.has(b.stage ?? '') || Boolean(types?.has('signed') || types?.has('vetoed')),
			sponsorBioguideId: b.sponsorBioguideId,
			reasons,
			score: reasons[0].score,
		});
	}
	return out.sort((a, b) => b.score - a.score || a.billId.localeCompare(b.billId)).slice(0, POOL_SIZE);
}

const push = (m: Map<string, Reason[]>, billId: string, r: Reason) => {
	if (!m.has(billId)) m.set(billId, []);
	m.get(billId)!.push(r);
};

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

export async function buildPertinent(now: Date): Promise<Candidate[]> {
	const { events, rollCalls, eventTypesByBill } = await recentEventsAndRollCalls(now);
	const reasons = new Map<string, Reason[]>();
	for (const e of events) {
		push(reasons, e.billId, {
			type: 'advanced',
			score: decayed(eventPoints(e.type, e.billId), e.date, now),
			date: e.date,
			line: eventLine(e.type, e.billId, e.detail as EventDetail),
			tag: EVENT_TAG[e.type],
		});
	}
	for (const rc of rollCalls) {
		push(reasons, rc.billId, {
			type: 'rollcall',
			score: decayed(30, etDay(rc.date), now),
			date: etDay(rc.date),
			line: rollCallLine(rc.chamber, rc.question, rc.billId),
			tag: 'Roll-call vote',
		});
	}
	const bills = await prisma.bill.findMany({ where: { id: { in: [...reasons.keys()] }, ...NOT_RESERVED }, select: BILL_SELECT });
	return assemble(reasons, bills, eventTypesByBill);
}

export async function buildTrending(now: Date): Promise<Candidate[]> {
	const since = new Date(now.getTime() - WINDOW_DAYS * DAY);
	const { events, rollCalls, eventTypesByBill } = await recentEventsAndRollCalls(now);
	const reasons = new Map<string, Reason[]>();

	// Delegator activity: distinct email-verified users who voted, commented or
	// messaged a rep about the bill this week. Groups under MIN_GROUP_SIZE are
	// dropped BEFORE scoring, so rank order can't leak small counts either.
	const active = await prisma.$queryRaw<{ billId: string; n: number }[]>`
		SELECT x."billId", COUNT(DISTINCT x."userId")::int AS n
		FROM (
			SELECT "billId", "userId" FROM "Vote" WHERE "date" >= ${since} AND "date" <= ${now}
			UNION ALL SELECT "billId", "userId" FROM "BillComment" WHERE "createdAt" >= ${since} AND "createdAt" <= ${now}
			UNION ALL SELECT "billId", "userId" FROM "ContactMessage" WHERE "billId" IS NOT NULL AND "createdAt" >= ${since} AND "createdAt" <= ${now}
		) x
		JOIN "User" u ON u.id = x."userId" AND u."emailVerified" = true
		GROUP BY x."billId"
		HAVING COUNT(DISTINCT x."userId") >= ${MIN_GROUP_SIZE}`;
	for (const a of active) {
		push(reasons, a.billId, {
			type: 'active',
			score: 2 * a.n,
			date: now,
			line: `${a.n} Delegator members weighed in on ${billLabel(a.billId)} this week.`,
			tag: 'Active on Delegator',
		});
	}

	// Roll-call recency: the latest roll call per bill.
	const latestRc = new Map<string, (typeof rollCalls)[number]>();
	for (const rc of rollCalls) {
		const prev = latestRc.get(rc.billId);
		if (!prev || rc.date > prev.date) latestRc.set(rc.billId, rc);
	}
	for (const rc of latestRc.values()) {
		push(reasons, rc.billId, {
			type: 'rollcall',
			score: decayed(30, etDay(rc.date), now),
			date: etDay(rc.date),
			line: rollCallLine(rc.chamber, rc.question, rc.billId),
			tag: 'Roll-call vote',
		});
	}

	// Latest-action recency (milestone wording when the latest action is one).
	const recent = await prisma.bill.findMany({
		where: { latestActionDate: { gte: since, lte: now }, ...NOT_RESERVED },
		select: { id: true, latestActionText: true, latestActionDate: true },
	});
	// Highest-value milestone per bill and day.
	const eventOn = new Map<string, (typeof events)[number]>();
	for (const e of events) {
		const key = `${e.billId}|${isoDay(e.date)}`;
		const prev = eventOn.get(key);
		if (!prev || eventPoints(e.type, e.billId) > eventPoints(prev.type, prev.billId)) eventOn.set(key, e);
	}
	for (const b of recent) {
		const date = b.latestActionDate!;
		const ev = eventOn.get(`${b.id}|${isoDay(date)}`);
		push(reasons, b.id, ev
			? { type: 'advanced', score: decayed(15, date, now), date, line: eventLine(ev.type, b.id, ev.detail as EventDetail), tag: EVENT_TAG[ev.type] }
			: { type: 'update', score: decayed(15, date, now), date, line: updateLine(b.id, b.latestActionText ?? ''), tag: 'New action' });
	}

	const bills = await prisma.bill.findMany({ where: { id: { in: [...reasons.keys()] }, ...NOT_RESERVED }, select: BILL_SELECT });
	return assemble(reasons, bills, eventTypesByBill);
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

const cache = new Map<LogTab, { at: number; generatedAt: string; pool: Promise<Candidate[]> }>();

/** National pool for a tab, cached 15 min; concurrent misses share one build. */
export function nationalPool(tab: LogTab): { generatedAt: string; pool: Promise<Candidate[]> } {
	const hit = cache.get(tab);
	if (hit && Date.now() - hit.at < CACHE_MS) return hit;
	const now = new Date();
	const entry = { at: now.getTime(), generatedAt: now.toISOString(), pool: tab === 'pertinent' ? buildPertinent(now) : buildTrending(now) };
	entry.pool.catch(() => cache.delete(tab)); // never cache a failure
	cache.set(tab, entry);
	return entry;
}

// ---------- per-reader layer ----------

const voteWord = (v: string) => (v === 'Yea' ? 'Yes' : v === 'Nay' ? 'No' : v === 'Present' ? 'Present' : null);

type RepSignal = { sponsored: boolean; vote?: { vote: string; short: string } };

/** since=null: any roll call up to now (v2 Pertinent); otherwise only this window (v1 / Trending). */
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

/** Top 20 for this reader (or a signed-out visitor). Never mutates the cached pool. */
export async function personalize(pool: Candidate[], reader: LogReader | null, now = new Date()): Promise<LogEntry[]> {
	const signals = reader ? await repSignals(reader, pool, now) : new Map<string, Map<string, RepSignal>>();
	const voted = reader
		? new Set(
				(await prisma.vote.findMany({ where: { userId: reader.userId, billId: { in: pool.map((c) => c.billId) } }, select: { billId: true } })).map(
					(v) => v.billId
				)
		  )
		: new Set<string>();

	const entries: LogEntry[] = pool.map((c) => {
		const top = c.reasons[0];
		const perRep = signals.get(c.billId);
		const tags = [...new Set(c.reasons.slice(1).map((r) => r.tag))].filter((t) => t !== top.tag);
		if (perRep) tags.unshift('Your rep');
		const action: LogEntry['action'] = c.finished ? 'read' : reader && voted.has(c.billId) ? 'message' : 'vote';
		return {
			billId: c.billId,
			title: c.title,
			headline: c.headline,
			type: perRep ? 'yourRep' : top.type,
			line: top.line,
			whyYou: reader && perRep ? whyYouText(reader, perRep) : null,
			tags,
			action,
			eventDate: isoDay(top.date),
			score: c.score + (perRep ? YOUR_REP_BONUS : 0),
		};
	});
	return entries.sort((a, b) => b.score - a.score || a.billId.localeCompare(b.billId)).slice(0, PAGE_SIZE);
}
