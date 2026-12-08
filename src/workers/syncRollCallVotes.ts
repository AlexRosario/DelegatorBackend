import 'dotenv/config';
import prisma from '../../prisma/prisma';
import { resolveState } from '../services/seatHistory';
import { getRollCallXml, isAllowedRollCallUrl, parseRollCallXml } from '../services/rollCallXml';
import { errSummary } from '../utils/safeError';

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

export async function syncRollCallVotes(opts: { days?: number; now?: Date } = {}) {
	const days = opts.days ?? 14;
	const since = new Date((opts.now ?? new Date()).getTime() - days * 864e5);

	const rollCalls = await prisma.rollCall.findMany({
		where: { date: { gte: since }, votes: { none: {} } },
		select: { id: true, billId: true, chamber: true, rollNumber: true, bill: { select: { actions: true } } },
	});
	if (!rollCalls.length) return { rollCalls: 0, written: 0, unmatched: 0, failed: 0, message: 'no roll calls need votes' };

	const members = await prisma.member.findMany({ select: { id: true, lastName: true, state: true, chamber: true, currentMember: true } });
	const memberIds = new Set(members.map((m) => m.id));
	const senators = new Map<string, string>(); // "lastname|ST" -> bioguideId
	for (const m of members) {
		if (m.chamber !== 'Senate' || !m.currentMember || !m.lastName) continue;
		const code = resolveState(m.state)?.code;
		if (code) senators.set(`${fold(m.lastName)}|${code}`, m.id);
	}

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
		try {
			const res = await getRollCallXml(url);
			const parsed = res.ok ? parseRollCallXml(res.xml) : null;
			if (!parsed) {
				failed++; // not posted yet / not a yes-no vote: retried on the next run
				continue;
			}
			const rows = parsed.votes.flatMap((v) => {
				const bioguideId = v.bioguideId ?? senators.get(`${fold(v.lastName ?? '')}|${v.state}`);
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
	return {
		rollCalls: rollCalls.length,
		written,
		unmatched,
		failed,
		message: `roll calls=${rollCalls.length} votes written=${written} unmatched members=${unmatched} failed=${failed}`,
	};
}

// CLI: `npm run rollcall:votes` (or ts-node src/workers/syncRollCallVotes.ts [--days 14]).
if (require.main === module) {
	const i = process.argv.indexOf('--days');
	syncRollCallVotes({ days: i >= 0 ? Number(process.argv[i + 1]) : undefined })
		.then((r) => {
			console.log('Roll-call vote sync:', r.message);
			process.exit(0);
		})
		.catch((err) => {
			console.error('Roll-call vote sync failed', errSummary(err));
			process.exit(1);
		});
}
