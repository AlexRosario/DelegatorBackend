import type { Prisma, PrismaClient } from '@prisma/client';

/**
 * Short and popular titles from congress.gov /titles ("SAVE Act", "One Big
 * Beautiful Bill Act"), for matching outside mentions (news) to bills.
 * Skipped: official/display titles (long "To amend…" text) and "for portions of
 * this bill" short titles, which name provisions folded into a bigger bill (the
 * NDAA lists ~30) and would match news about those provisions to the wrong bill.
 */
type TitleJson = { title?: string; titleType?: string };
export type BillTitleRow = { title: string; titleType: 'short' | 'popular' };

export function extractTitles(raw: unknown): BillTitleRow[] {
	const byTitle = new Map<string, BillTitleRow['titleType']>();
	for (const t of Array.isArray(raw) ? (raw as TitleJson[]) : []) {
		const title = t.title?.replace(/\s+/g, ' ').trim();
		const type = t.titleType ?? '';
		if (!title || /for portions of this bill/i.test(type)) continue;
		const kind = /^Popular Title/i.test(type) ? 'popular' : /Short Title/i.test(type) ? 'short' : null;
		if (!kind) continue;
		if (byTitle.get(title) !== 'popular') byTitle.set(title, kind); // popular wins over short
	}
	return [...byTitle].map(([title, titleType]) => ({ title, titleType }));
}

/**
 * Additive: titles accumulate as a bill moves (a popular title is often added
 * months after introduction). Returns how many titles the bill now has from this payload.
 */
export async function upsertBillTitles(db: PrismaClient | Prisma.TransactionClient, billId: string, raw: unknown): Promise<number> {
	const rows = extractTitles(raw);
	if (!rows.length) return 0;
	await db.billTitle.createMany({ data: rows.map((r) => ({ billId, ...r })), skipDuplicates: true });
	const popular = rows.filter((r) => r.titleType === 'popular').map((r) => r.title);
	if (popular.length) await db.billTitle.updateMany({ where: { billId, title: { in: popular }, titleType: { not: 'popular' } }, data: { titleType: 'popular' } });
	return rows.length;
}
