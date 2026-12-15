import 'dotenv/config';
import prisma from '../../prisma/prisma';
import { resolveState } from '../services/seatHistory';
import { getRollCallXml, isAllowedRollCallUrl, parseRollCallXml } from '../services/rollCallXml';
import { errSummary } from '../utils/safeError';
import { finalRollCallWhere, memberVotesFromRollCalls } from '../services/memberVotes';

/**
 * Fills RollCallVote (how each member voted) for recent roll calls that have no
 * votes yet, from the official XML (DB-cached, fetched upstream once per URL).
 * Feeds "your representative voted Yes" on the What's Moving log. Runs in the
 * daily cron after the bill ingest — never on a request path.
 *
 * House XML carries bioguide ids. Senate XML carries LIS ids + last name + state,
 * so senators are matched to the current roster by (last name, state).
 */

type RecordedVote = { url?: string; chamber?: string; rollNumber?: number | string };

const fold = (s: string) =>
	s
		.normalize('NFD')
		.replace(/[̀-ͯ]/g, '')
		.toLowerCase()
		.replace(/[^a-z]/g, '');

/**
 * `allFinal` (the one-off backfill): every bill's final roll calls regardless of date, instead of every roll
 * call from the last `days`. Either way, MemberVote is then written for the final roll calls touched.
 */
export async function syncRollCallVotes(opts: { days?: number; now?: Date; allFinal?: boolean } = {}) {
	const days = opts.days ?? 14;
	const since = new Date((opts.now ?? new Date()).getTime() - days * 864e5);

	const rollCalls = await prisma.rollCall.findMany({
		where: opts.allFinal ? { ...finalRollCallWhere, votes: { none: {} } } : { date: { gte: since }, votes: { none: {} } },
		select: { id: true, billId: true, chamber: true, rollNumber: true, bill: { select: { actions: true } } },
	});
	const members = await prisma.member.findMany({
		select: { id: true, lastName: true, state: true, chamber: true, currentMember: true, chamberTerms: true },
	});
	const memberIds = new Set(members.map((m) => m.id));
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

	let written = 0;
	let unmatched = 0;
	let failed = 0;
	for (const rc of rollCalls) {
		const url = (Array.isArray(rc.bill.actions) ? (rc.bill.actions as { recordedVotes?: RecordedVote[] }[]) : [])
			.flatMap((a) => a.recordedVotes ?? [])
			.find((v) => v.chamber === rc.chamber && Number(v.rollNumber) === rc.rollNumber)?.url;
		if (!url || !isAllowedRollCallUrl(url)) {
			failed++;
			continue;
		}
		if (opts.allFinal) await new Promise((r) => setTimeout(r, 300)); // backfill: be gentle with clerk.house.gov/senate.gov
		try {
			const res = await getRollCallXml(url);
			const parsed = res.ok ? parseRollCallXml(res.xml) : null;
			if (!parsed) {
				failed++; // not posted yet / not a yes-no vote: retried on the next run
				continue;
			}
			const rows = parsed.votes.flatMap((v) => {
				const bioguideId = v.bioguideId ?? senatorFor(v.lastName ?? '', v.state, parseInt(rc.billId, 10));
				if (!bioguideId || !memberIds.has(bioguideId)) {
					unmatched++;
					return [];
				}
				return [{ rollCallId: rc.id, bioguideId, party: v.party, vote: v.vote }];
			});
			const { count } = await prisma.rollCallVote.createMany({ data: rows, skipDuplicates: true });
			written += count;
		} catch (err) {
			failed++;
			console.warn(`[rollcall-votes] ${rc.billId} ${rc.chamber} #${rc.rollNumber}: ${errSummary(err)}`);
		}
	}
	// Alignment's per-bill positions, from the final roll calls just filled (and any filled earlier).
	const mv = await memberVotesFromRollCalls(opts.allFinal ? {} : { since });
	return {
		rollCalls: rollCalls.length,
		written,
		unmatched,
		failed,
		memberVotes: mv.written,
		message: `roll calls=${rollCalls.length} votes written=${written} unmatched members=${unmatched} failed=${failed}; ${mv.message}`,
	};
}

// CLI: `npm run rollcall:votes` (or ts-node src/workers/syncRollCallVotes.ts [--days 14]).
if (require.main === module) {
	const i = process.argv.indexOf('--days');
	syncRollCallVotes({ days: i >= 0 ? Number(process.argv[i + 1]) : undefined, allFinal: process.argv.includes('--all-final') })
		.then((r) => {
			console.log('Roll-call vote sync:', r.message);
			process.exit(0);
		})
		.catch((err) => {
			console.error('Roll-call vote sync failed', errSummary(err));
			process.exit(1);
		});
}
