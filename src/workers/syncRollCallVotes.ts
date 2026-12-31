import 'dotenv/config';
import prisma from '../../prisma/prisma';
import { resolveState } from '../services/seatHistory';
import { getRollCallXml, isAllowedRollCallUrl, parseRollCallXml } from '../services/rollCallXml';
import { errSummary } from '../utils/safeError';
import { finalRollCallWhere, memberVotesFromRollCalls } from '../services/memberVotes';
import { fillDepartedMembers } from '../ingestion/departedMembers';
import { assignLisIds, lookupLisIds } from '../ingestion/lisIds';
import { syncRollCallIndex } from './syncRollCallIndex';

/**
 * Fills RollCallVote (how each member voted) for recent roll calls that have no
 * votes yet, from the official XML (DB-cached, fetched upstream once per URL).
 * Feeds "your representative voted Yes" on the What's Moving log. Runs in the
 * daily cron after the bill ingest — never on a request path.
 *
 * House XML carries bioguide ids. Senate XML carries LIS ids + last name + state,
 * so senators are matched by LIS id (Member.lisId, from congress-legislators), falling back to (last name,
 * state): current senators, then departed ones by service years.
 */

type RecordedVote = { url?: string; chamber?: string; rollNumber?: number | string };

const fold = (s: string) =>
	s
		.normalize('NFD')
		.replace(/[̀-ͯ]/g, '')
		.toLowerCase()
		.replace(/[^a-z]/g, '');

type SyncOpts = {
	days?: number; // fill roll calls from the last `days` that have no votes yet (default 14)
	recheckDays?: number; // re-check roll calls from the last `recheckDays` that have fewer votes stored than the XML (default 30)
	now?: Date;
	allFinal?: boolean; // one-off: every final roll call with no votes, any date
	all?: boolean; // one-off: every roll call with no votes, any date
	recheckAll?: boolean; // one-off: re-check every roll call with votes, any date
};

/**
 * Fills RollCallVote and keeps it complete. A roll call with no votes is fetched (`days`, or any date with
 * `all` / `allFinal`); one whose stored rows are fewer than its XML's votes is re-parsed (`recheckDays`, or any
 * date with `recheckAll`), since its XML is cached and a senator unmatched earlier may match now. Before
 * matching, departed and sponsor-only members get their names and service years from congress.gov
 * (ingestion/departedMembers). Whoever still can't be placed is logged by name, state and LIS id.
 * MemberVote is then written for the final roll calls touched.
 */
export async function syncRollCallVotes(opts: SyncOpts = {}) {
	const now = opts.now ?? new Date();
	const daysAgo = (d: number) => new Date(now.getTime() - d * 864e5);
	const since = daysAgo(opts.days ?? 14);
	const recheckSince = daysAgo(opts.recheckDays ?? 30);
	const oneOff = Boolean(opts.allFinal || opts.all || opts.recheckAll);

	// Roll calls congress.gov doesn't attach to bill actions, from the chambers' own vote lists (amendments,
	// procedural votes). Created here so this same run fills their votes. Independent: a failure only logs.
	const index = await syncRollCallIndex().catch((err) => {
		console.warn('[rollcall-votes] vote-list sync failed:', errSummary(err));
		return null;
	});

	const select = { id: true, billId: true, chamber: true, rollNumber: true, date: true, url: true, bill: { select: { actions: true } }, _count: { select: { votes: true } } } as const;
	const empty = await prisma.rollCall.findMany({
		where: opts.all ? { votes: { none: {} } } : opts.allFinal ? { ...finalRollCallWhere, votes: { none: {} } } : { date: { gte: since }, votes: { none: {} } },
		select,
	});
	const stored = await prisma.rollCall.findMany({
		where: { votes: { some: {} }, ...(opts.recheckAll ? {} : { date: { gte: recheckSince } }) },
		select,
	});

	// Phase 1: get and parse each roll call's XML. Stored roll calls are re-parsed from the cache only, never fetched.
	type Parsed = { rc: (typeof empty)[number]; votes: NonNullable<ReturnType<typeof parseRollCallXml>>['votes'] };
	const parsed: Parsed[] = [];
	let failed = 0;
	for (const rc of [...empty, ...stored]) {
		const url =
			rc.url ?? // index rows (syncRollCallIndex)
			(Array.isArray(rc.bill.actions) ? (rc.bill.actions as { recordedVotes?: RecordedVote[] }[]) : [])
				.flatMap((a) => a.recordedVotes ?? [])
				.find((v) => v.chamber === rc.chamber && Number(v.rollNumber) === rc.rollNumber)?.url;
		if (!url || !isAllowedRollCallUrl(url)) {
			if (!rc._count.votes) failed++;
			continue;
		}
		try {
			let xml: string | null = null;
			if (rc._count.votes) xml = (await prisma.rollCallXmlCache.findUnique({ where: { url }, select: { xml: true } }))?.xml ?? null;
			else {
				if (oneOff) await new Promise((r) => setTimeout(r, 300)); // backfill: be gentle with clerk.house.gov/senate.gov
				const res = await getRollCallXml(url);
				xml = res.ok ? res.xml : null;
			}
			const p = xml ? parseRollCallXml(xml) : null;
			if (!p) {
				if (!rc._count.votes) failed++; // not posted yet / not a yes-no vote: retried on the next run
				continue;
			}
			if (p.votes.length > rc._count.votes) parsed.push({ rc, votes: p.votes });
		} catch (err) {
			failed++;
			console.warn(`[rollcall-votes] ${rc.billId} ${rc.chamber} #${rc.rollNumber}: ${errSummary(err)}`);
		}
	}

	// Phase 2: members. House XML names bioguide ids we may not have; departed senators need names and terms.
	const knownIds = new Set((await prisma.member.findMany({ select: { id: true } })).map((m) => m.id));
	const missingHouse = [...new Set(parsed.flatMap((p) => p.votes.map((v) => v.bioguideId).filter((id): id is string => !!id && !knownIds.has(id))))];
	// Senators by LIS id: ids no Member carries yet are looked up in congress-legislators (ingestion/lisIds).
	const lisSeen = [...new Set(parsed.flatMap((p) => p.votes.map((v) => v.lisId).filter((l): l is string => !!l)))];
	const carried = new Set((await prisma.member.findMany({ where: { lisId: { in: lisSeen } }, select: { lisId: true } })).map((m) => m.lisId));
	const unknownLis = lisSeen.filter((l) => !carried.has(l));
	const lisFound = await lookupLisIds(unknownLis);
	const missingSenators = [...lisFound.values()].filter((id) => !knownIds.has(id));
	const filledMembers = parsed.length ? await fillDepartedMembers([...missingHouse, ...missingSenators]) : new Set<string>();
	await assignLisIds(lisFound);
	for (const l of unknownLis) if (!lisFound.has(l)) console.warn(`[rollcall-votes] LIS id ${l} maps to no bioguide id in congress-legislators`);

	const members = await prisma.member.findMany({
		select: { id: true, lastName: true, state: true, chamber: true, currentMember: true, chamberTerms: true, lisId: true },
	});
	const memberIds = new Set(members.map((m) => m.id));
	const byLis = new Map(members.filter((m) => m.lisId).map((m) => [m.lisId!, m.id]));
	const senators = new Map<string, string>(); // "lastname|ST" -> bioguideId, current senators
	// Departed senators, matched only for Congresses their own service record (chamberTerms) covers, so a
	// namesake from decades ago never takes a vote. "lastname|ST" -> [{ id, from, to }] (Congress numbers).
	const formerSenators = new Map<string, { id: string; from: number; to: number }[]>();
	for (const m of members) {
		const code = m.lastName ? resolveState(m.state)?.code : undefined;
		if (!code) continue;
		const key = `${fold(m.lastName!)}|${code}`;
		if (m.chamber === 'Senate' && m.currentMember) senators.set(key, m.id);
		else if (Array.isArray(m.chamberTerms)) {
			for (const t of m.chamberTerms as { chamber?: string; startCongress?: number; endCongress?: number }[]) {
				if (t.chamber !== 'Senate' || typeof t.startCongress !== 'number' || typeof t.endCongress !== 'number') continue;
				formerSenators.set(key, [...(formerSenators.get(key) ?? []), { id: m.id, from: t.startCongress, to: t.endCongress }]);
			}
		}
	}
	const senatorFor = (lastName: string, state: string, congress: number) => {
		const key = `${fold(lastName)}|${state}`;
		const former = (formerSenators.get(key) ?? []).filter((s) => congress >= s.from && congress <= s.to);
		// A current senator wins; otherwise the one former senator who served then (none, or two namesakes: unmatched).
		return senators.get(key) ?? (former.length === 1 ? former[0].id : undefined);
	};

	// Phase 3: write. skipDuplicates keeps rows already stored, so a re-check only adds the missing ones.
	let written = 0;
	let unmatched = 0;
	let rechecked = 0;
	const stillUnmatched = new Map<string, number>(); // "Senate: Mullin (OK, LIS S419)" -> votes
	for (const { rc, votes } of parsed) {
		if (rc._count.votes) rechecked++;
		const rows = votes.flatMap((v) => {
			// House XML carries bioguide ids; Senate: LIS id first, then name and state.
			const bioguideId = v.bioguideId ?? (v.lisId && byLis.get(v.lisId)) ?? senatorFor(v.lastName ?? '', v.state, parseInt(rc.billId, 10));
			if (!bioguideId || !memberIds.has(bioguideId)) {
				unmatched++;
				const who = v.bioguideId ? `House: ${v.bioguideId} (no Member row)` : `Senate: ${v.lastName} (${v.state}, LIS ${v.lisId ?? '?'})`;
				stillUnmatched.set(who, (stillUnmatched.get(who) ?? 0) + 1);
				return [];
			}
			return [{ rollCallId: rc.id, bioguideId, party: v.party, vote: v.vote }];
		});
		const { count } = await prisma.rollCallVote.createMany({ data: rows, skipDuplicates: true });
		written += count;
	}
	for (const [who, n] of stillUnmatched) console.warn(`[rollcall-votes] unmatched ${who}: ${n} votes`);

	// Alignment's per-bill positions, from the final roll calls just filled (and any filled earlier).
	const mv = await memberVotesFromRollCalls(oneOff ? {} : { since: recheckSince < since ? recheckSince : since });
	return {
		rollCalls: empty.length,
		rechecked,
		written,
		unmatched,
		failed,
		membersFilled: filledMembers.size,
		indexCreated: index?.created ?? 0,
		memberVotes: mv.written,
		message:
			`roll calls=${empty.length} rechecked=${rechecked} votes written=${written} unmatched=${unmatched} failed=${failed} ` +
			`members filled=${filledMembers.size}; ${mv.message}; ${index?.message ?? 'vote lists failed'}`,
	};
}

// CLI: `npm run rollcall:votes` (or ts-node src/workers/syncRollCallVotes.ts [--days 14] [--all | --all-final] [--recheck-all]).
if (require.main === module) {
	const i = process.argv.indexOf('--days');
	const has = (f: string) => process.argv.includes(f);
	syncRollCallVotes({ days: i >= 0 ? Number(process.argv[i + 1]) : undefined, allFinal: has('--all-final'), all: has('--all'), recheckAll: has('--recheck-all') })
		.then((r) => {
			console.log('Roll-call vote sync:', r.message);
			process.exit(0);
		})
		.catch((err) => {
			console.error('Roll-call vote sync failed', errSummary(err));
			process.exit(1);
		});
}
