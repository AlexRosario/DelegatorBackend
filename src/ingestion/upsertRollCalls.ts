/**
 * Extract recorded votes from a bill's action history into RollCall rows.
 *
 * Roll calls have always ridden along inside the actions JSON blob; promoting
 * them to rows makes "bills with roll calls" a where-clause instead of a
 * client-side scan, and gives alignment features a joinable voting event.
 */

import { sessionOf } from '../services/congress';

type RecordedVoteJson = {
	chamber?: string;
	rollNumber?: number | string;
	date?: string;
	url?: string;
	sessionNumber?: number | string;
};

type ActionJson = {
	text?: string;
	type?: string;
	actionDate?: string;
	recordedVotes?: RecordedVoteJson[];
};

export type ExtractedRollCall = {
	chamber: string;
	session: number; // roll numbers restart each session, so (chamber, session, rollNumber) is one vote
	rollNumber: number;
	url: string | null;
	date: Date;
	question: string;
	result: string;
};

/** Dedupe on (chamber, session, rollNumber): the same roll call can appear on several actions. */
export function extractRollCalls(actions: ActionJson[] | null | undefined, congress: number): ExtractedRollCall[] {
	const byKey = new Map<string, ExtractedRollCall>();
	for (const action of actions ?? []) {
		for (const rv of action.recordedVotes ?? []) {
			const rollNumber = Number(rv.rollNumber);
			const chamber = rv.chamber === 'House' || rv.chamber === 'Senate' ? rv.chamber : null;
			if (!chamber || !Number.isFinite(rollNumber)) continue;

			const date = rv.date ? new Date(rv.date) : action.actionDate ? new Date(action.actionDate) : null;
			if (!date || Number.isNaN(date.getTime())) continue;

			const session = Number(rv.sessionNumber) === 1 || Number(rv.sessionNumber) === 2 ? Number(rv.sessionNumber) : sessionOf(congress, date);
			byKey.set(`${chamber}-${session}-${rollNumber}`, {
				chamber,
				session,
				rollNumber,
				url: rv.url ?? null,
				date,
				// congress.gov's recordedVotes carry no question/result of their own —
				// the owning action's text is the closest description we have.
				question: action.text ?? '',
				result: action.type ?? '',
			});
		}
	}
	return [...byKey.values()];
}

/** Idempotent write — keyed on the (billId, chamber, session, rollNumber) unique. */
export async function upsertRollCalls(prisma: any, billId: string, actions: ActionJson[] | null | undefined) {
	const rollCalls = extractRollCalls(actions, parseInt(billId, 10));
	for (const rc of rollCalls) {
		await prisma.rollCall.upsert({
			where: {
				billId_chamber_session_rollNumber: { billId, chamber: rc.chamber, session: rc.session, rollNumber: rc.rollNumber },
			},
			create: { billId, ...rc },
			// An index row congress.gov now lists is taken over (its question becomes the action text).
			update: { date: rc.date, question: rc.question, result: rc.result, source: 'actions', ...(rc.url ? { url: rc.url } : {}) },
		});
	}
	return rollCalls.length;
}
