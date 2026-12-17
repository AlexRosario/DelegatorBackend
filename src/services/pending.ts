import { Prisma } from '@prisma/client';
import { failedOverrideIds } from './vetoes';

/**
 * pending=true ("still in play"): leaves out bills that are done.
 *  - Became Law, Failed.
 *  - Simple resolutions (hres/sres) once agreed to: they only need their own
 *    chamber, so agreeing to is final.
 *  - Concurrent resolutions (hconres/sconres) once agreed to by BOTH chambers (no
 *    President); agreed to in one chamber they still need the other, so they stay.
 * Vetoed and To President stay (an override or signature is still ahead), except
 * vetoes whose override already failed (same rule as What's Moving; services/vetoes).
 * stage null counts as pending. Shared by GET /bills and the dashboard cards.
 */
export async function pendingWhere(): Promise<Prisma.BillWhereInput> {
	const deadVetoes = await failedOverrideIds();
	return { AND: [STILL_IN_PLAY, ...(deadVetoes.length ? [{ id: { notIn: deadVetoes } }] : [])] };
}
const STILL_IN_PLAY: Prisma.BillWhereInput = {
	OR: [
		{ stage: null },
		{
			NOT: {
				OR: [
					{ stage: { in: ['Became Law', 'Failed'] } },
					{ billType: { in: ['hres', 'sres'] }, stage: { in: ['Passed House', 'Passed Senate', 'Passed Both Chambers'] } },
					{ billType: { in: ['hconres', 'sconres'] }, stage: 'Passed Both Chambers' },
				],
			},
		},
	],
};
