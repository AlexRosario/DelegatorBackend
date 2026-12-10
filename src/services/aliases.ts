import prisma from '../../prisma/prisma';
import { wordKey } from './billMatch';

const WEEK_MS = 7 * 86_400_000;
/** An unresolved name must appear in at least this many distinct reports in a week to be proposed. */
const MIN_REPORTS = 2;

/**
 * Propose aliases from unresolved report references: an everyday or official-looking name that
 * matched no bill, seen in ≥2 distinct reports in the last 7 days, and not already in BillAlias
 * (approved or not, under any bill). Proposals are unapproved and never match until reviewed
 * (`npm run aliases:review`). billId is the AI's suggestion when it made one, else null.
 * Returns how many were inserted.
 */
export async function proposeAliases(now = new Date()): Promise<number> {
	const refs = await prisma.gdeltReportRef.findMany({
		where: {
			billId: null,
			kind: { in: ['everydayName', 'officialName'] },
			report: { reportDate: { gte: new Date(now.getTime() - WEEK_MS) } },
		},
		select: { text: true, reportId: true, suggestedBillId: true },
	});
	const groups = new Map<string, { alias: string; reports: Set<number>; suggestions: Map<string, number> }>();
	for (const r of refs) {
		const key = wordKey(r.text.replace(/^the\s+/i, ''));
		if (!key || key.length < 3) continue;
		const g = groups.get(key) ?? { alias: r.text.replace(/^the\s+/i, '').trim(), reports: new Set<number>(), suggestions: new Map<string, number>() };
		g.reports.add(r.reportId);
		if (r.suggestedBillId) g.suggestions.set(r.suggestedBillId, (g.suggestions.get(r.suggestedBillId) ?? 0) + 1);
		groups.set(key, g);
	}
	const candidates = [...groups].filter(([, g]) => g.reports.size >= MIN_REPORTS);
	if (!candidates.length) return 0;
	const known = new Set((await prisma.billAlias.findMany({ where: { aliasKey: { in: candidates.map(([k]) => k) } }, select: { aliasKey: true } })).map((a) => a.aliasKey));
	let added = 0;
	for (const [aliasKey, g] of candidates) {
		if (known.has(aliasKey)) continue;
		const billId = [...g.suggestions].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
		await prisma.billAlias.create({ data: { alias: g.alias, aliasKey, billId, approved: false, source: 'proposed' } });
		added++;
	}
	return added;
}
