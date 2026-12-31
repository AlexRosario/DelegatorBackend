import { Prisma } from '@prisma/client';
import { normalizeBill } from './normalizeBill';
import { makeBillId } from './makeBillId';
import { parseTextVersionUrl } from '../services/billText';

type CombinedBill = Parameters<typeof normalizeBill>[0];

// Caller (ingestBill) guarantees the sponsor Member exists before this runs, so
// the sponsorBioguideId foreign key resolves cleanly.
export async function upsertBill(prisma: any, combined: CombinedBill) {
	const normalized = normalizeBill(combined);
	const billId = makeBillId(normalized.congress, normalized.billType, normalized.billNumber);

	// An AI summary written for an older text version is erased, not regenerated: the bill goes back to
	// "no summary", so the first reader who asks (POST /translate) or the backfill pays for one new one.
	// Compared with the version the summary was built from, so only a real text change clears it (new
	// actions or cosponsors never do), and summaries that were already stale clear on the bill's next ingest.
	const existing = await prisma.bill.findUnique({ where: { id: billId }, select: { aiSummaryTextVersion: true, textVersionUrl: true } });
	const newVersion = parseTextVersionUrl(normalized.textVersionUrl)?.version;
	const stale = Boolean(existing?.aiSummaryTextVersion && newVersion && newVersion !== existing.aiSummaryTextVersion);
	// A new text version of a bill we already had: queue "what changed" (the daily job writes it, capped), and
	// erase the previous comparison, which described the version before this one.
	const oldVersion = parseTextVersionUrl(existing?.textVersionUrl)?.version;
	const versionChanged = Boolean(oldVersion && newVersion && oldVersion !== newVersion);

	return prisma.bill.upsert({
		where: { id: billId },
		create: { id: billId, ...normalized },
		update: {
			...normalized,
			...(stale ? { aiSummary: Prisma.DbNull, aiSummaryTextVersion: null } : {}),
			...(versionChanged ? { aiChanges: Prisma.DbNull, aiChangesToVersion: null, aiChangesQueuedAt: new Date() } : {}),
		},
	});
}
