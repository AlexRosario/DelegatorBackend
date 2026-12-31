import prisma from '../../prisma/prisma';

/**
 * MemberVote from roll calls: for each bill and chamber, the chamber's FINAL roll call (its last word on the
 * measure) decides each member's position. congress.gov action text marks those: passage or failed passage
 * (veto overrides included) and resolving differences with the other chamber. Cloture, motions to proceed,
 * recommit and the like are procedure, not a position on the bill, so they never count.
 */
// congress.gov writes passage two ways: "Passed/agreed to in House: …" and, since late 2026 (also rewriting
// older roll calls), "Passed House: …" / "Passed Senate over veto: …". Both count. "Failed of passage" covers
// "Failed of passage/not agreed to in …" and "Failed of passage in House over veto".
const FINAL_PREFIXES = ['Passed/agreed to in', 'Passed House', 'Passed Senate', 'Failed of passage', 'Resolving differences'];
export const isFinalRollCall = (question: string) => FINAL_PREFIXES.some((p) => question.startsWith(p));
export const finalRollCallWhere = { OR: FINAL_PREFIXES.map((p) => ({ question: { startsWith: p } })) };

/**
 * Write MemberVote for bills with a final roll call (with member votes stored) dated on or after `since`
 * (every bill when omitted). Server rows replace frontend-posted ones; a bill already written from the same
 * roll call is skipped, so re-runs are cheap.
 */
export async function memberVotesFromRollCalls(opts: { since?: Date } = {}) {
	const recent = await prisma.rollCall.findMany({
		where: { ...finalRollCallWhere, votes: { some: {} }, ...(opts.since ? { date: { gte: opts.since } } : {}) },
		select: { billId: true },
		distinct: ['billId'],
	});
	if (!recent.length) return { bills: 0, written: 0, message: 'no final roll calls with votes' };

	// All final roll calls of those bills, so an older one never wins over a newer one outside the window.
	const all = await prisma.rollCall.findMany({
		where: { ...finalRollCallWhere, votes: { some: {} }, billId: { in: recent.map((r) => r.billId) } },
		select: { id: true, billId: true, chamber: true, date: true, rollNumber: true },
	});
	const latest = new Map<string, (typeof all)[number]>();
	for (const rc of all) {
		const key = `${rc.billId}|${rc.chamber}`;
		const cur = latest.get(key);
		if (!cur || rc.date > cur.date || (+rc.date === +cur.date && rc.rollNumber > cur.rollNumber)) latest.set(key, rc);
	}

	// A member who switched chambers mid-Congress can vote on one bill in both. MemberVote holds one row per
	// member and bill, so their LATEST final vote wins; otherwise each chamber's write would replace the other's.
	const ordered = [...latest.values()].sort((a, b) => +a.date - +b.date || a.rollNumber - b.rollNumber);
	const votesByRc = new Map<number, { bioguideId: string; vote: string }[]>();
	const winner = new Map<string, number>(); // "billId|bioguideId" -> rollCallId of their latest final vote
	for (const rc of ordered) {
		const votes = await prisma.rollCallVote.findMany({ where: { rollCallId: rc.id }, select: { bioguideId: true, vote: true } });
		votesByRc.set(rc.id, votes);
		for (const v of votes) winner.set(`${rc.billId}|${v.bioguideId}`, rc.id);
	}

	let written = 0;
	let bills = 0;
	for (const rc of ordered) {
		const votes = votesByRc.get(rc.id)!.filter((v) => winner.get(`${rc.billId}|${v.bioguideId}`) === rc.id);
		const done = await prisma.memberVote.count({ where: { billId: rc.billId, rollCallId: rc.id } });
		if (!votes.length || done === votes.length) continue;
		const ids = votes.map((v) => v.bioguideId);
		await prisma.$transaction([
			prisma.memberVote.deleteMany({ where: { billId: rc.billId, bioguideId: { in: ids } } }),
			prisma.memberVote.createMany({
				data: votes.map((v) => ({ billId: rc.billId, bioguideId: v.bioguideId, vote: v.vote, date: rc.date, rollCallId: rc.id })),
			}),
		]);
		written += votes.length;
		bills++;
	}
	return { bills, written, message: `member votes: ${written} written for ${bills} bill-chamber roll calls` };
}
