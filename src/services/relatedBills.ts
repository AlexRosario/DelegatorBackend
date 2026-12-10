import prisma from '../../prisma/prisma';
import { makeBillId } from '../ingestion/makeBillId';
import { getBillRelated } from './congressGovClient';
import { CURRENT_CONGRESS } from './congress';
import { errBrief } from '../utils/safeError';

/**
 * CRS related-bill links (congress.gov /relatedbills), cached in RelatedBills for companion grouping.
 * Fetched only for Trending and link-check candidates: every bill with outside attention in the window
 * plus the current-Congress bills sharing one of their short titles. Rows older than a week are refreshed.
 */
const MAX_AGE_MS = 7 * 86_400_000;
const WINDOW_MS = 7 * 86_400_000;
/** One call per bill; ~100 on the first run, a handful a day after that. Cap so a bad day can't run long. */
const MAX_CALLS_PER_RUN = 400;

type Related = { congress?: number; type?: string; number?: string | number; relationshipDetails?: { type?: string }[] };

/** Fetch and cache related bills for `ids` whose cache row is missing or older than a week. Never throws. */
export async function refreshRelatedBills(ids: string[], now = new Date()): Promise<{ fetched: number; failed: number; skipped: number }> {
	const fresh = new Set(
		(await prisma.relatedBills.findMany({ where: { billId: { in: ids }, fetchedAt: { gte: new Date(now.getTime() - MAX_AGE_MS) } }, select: { billId: true } })).map((r) => r.billId),
	);
	const todo = ids.filter((id) => !fresh.has(id));
	let fetched = 0;
	let failed = 0;
	for (const id of todo.slice(0, MAX_CALLS_PER_RUN)) {
		const [congress, billType, billNumber] = id.split('-');
		try {
			const items = (await getBillRelated({ congress, billType, billNumber })) as Related[];
			const related: string[] = [];
			const identical: string[] = [];
			for (const it of items) {
				if (!it.congress || !it.type || !it.number) continue;
				const rid = makeBillId(Number(it.congress), it.type, String(it.number));
				related.push(rid);
				if ((it.relationshipDetails ?? []).some((d) => d.type === 'Identical bill')) identical.push(rid);
			}
			await prisma.relatedBills.upsert({
				where: { billId: id },
				create: { billId: id, related, identical, fetchedAt: now },
				update: { related, identical, fetchedAt: now },
			});
			fetched++;
		} catch (err) {
			failed++;
			console.warn(`[related] ${id} failed: ${errBrief(err)}`);
		}
	}
	return { fetched, failed, skipped: Math.max(0, todo.length - MAX_CALLS_PER_RUN) };
}

/** Bills Trending and the link check may need to group: attention in the window, plus same-short-title siblings. */
export async function relationCandidates(now = new Date()): Promise<string[]> {
	const since = new Date(now.getTime() - WINDOW_MS);
	const withSignals = (
		await prisma.attentionItem.findMany({ where: { observedOn: { gte: since }, billId: { not: null } }, select: { billId: true }, distinct: ['billId'] })
	).map((r) => r.billId!);
	const titles = await prisma.billTitle.findMany({ where: { billId: { in: withSignals }, titleType: 'short', bill: { congress: CURRENT_CONGRESS } }, select: { title: true } });
	const siblings = titles.length
		? await prisma.billTitle.findMany({
				where: { titleType: 'short', bill: { congress: CURRENT_CONGRESS }, title: { in: [...new Set(titles.map((t) => t.title))] } },
				select: { billId: true },
		  })
		: [];
	return [...new Set([...withSignals, ...siblings.map((s) => s.billId)])].filter((id) => id.startsWith(`${CURRENT_CONGRESS}-`));
}

/** Refresh relations for every current candidate. Called after each Trending job, before the link check. */
export async function refreshTrendingRelations(now = new Date()): Promise<string> {
	const ids = await relationCandidates(now);
	const r = await refreshRelatedBills(ids, now);
	return `candidates=${ids.length} fetched=${r.fetched} failed=${r.failed}${r.skipped ? ` deferred=${r.skipped}` : ''}`;
}
