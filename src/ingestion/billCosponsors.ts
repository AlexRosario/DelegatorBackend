import prisma from '../../prisma/prisma';
import { getBillCosponsors } from '../services/congressGovClient';

type BillRef = { congress: string; billType: string; billNumber: string };

/** congress.gov's cosponsor total for a bill detail, counting withdrawn ones (our rows keep those too). */
export const cosponsorTotal = (bill: any): number =>
	Number(bill?.cosponsors?.countIncludingWithdrawnCosponsors ?? bill?.cosponsors?.count ?? 0) || 0;

const day = (s: unknown) => (typeof s === 'string' && /^\d{4}-\d{2}-\d{2}/.test(s) ? new Date(`${s.slice(0, 10)}T00:00:00Z`) : null);

/** Replace a bill's cosponsor rows with congress.gov's current list. Returns how many were stored. */
export async function syncBillCosponsors(billId: string, ref: BillRef): Promise<number> {
	const raw = await getBillCosponsors(ref);
	const rows = new Map<string, { billId: string; bioguideId: string; sponsorshipDate: Date; withdrawnDate: Date | null; isOriginal: boolean }>();
	for (const c of raw) {
		const sponsorshipDate = day(c.sponsorshipDate);
		if (!c.bioguideId || !sponsorshipDate) continue;
		rows.set(c.bioguideId, {
			billId,
			bioguideId: c.bioguideId,
			sponsorshipDate,
			withdrawnDate: day(c.sponsorshipWithdrawnDate),
			isOriginal: c.isOriginalCosponsor === true,
		});
	}
	await prisma.$transaction([
		prisma.billCosponsor.deleteMany({ where: { billId } }),
		prisma.billCosponsor.createMany({ data: [...rows.values()] }),
	]);
	return rows.size;
}

/** Sync only when congress.gov's total differs from what we hold (new bill, added or withdrawn cosponsor). */
export async function refreshBillCosponsors(billId: string, ref: BillRef, bill: any): Promise<boolean> {
	const have = await prisma.billCosponsor.count({ where: { billId } });
	if (have === cosponsorTotal(bill)) return false;
	await syncBillCosponsors(billId, ref);
	return true;
}
