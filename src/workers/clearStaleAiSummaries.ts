import 'dotenv/config';
import { Prisma } from '@prisma/client';
import prisma from '../../prisma/prisma';
import { parseTextVersionUrl } from '../services/billText';
import { errSummary } from '../utils/safeError';

/**
 * One-off: erase AI summaries built from an older text version than the bill's current one, so those bills
 * behave like new ones (the "Plain English" button, one paid generation on first request, or the backfill).
 * The ingest does the same from now on (ingestion/upsertBill). Prints counts only.
 *
 *   npm run ai:clear-stale               # dry run (default)
 *   npm run ai:clear-stale -- --confirm  # clear them
 */
async function main() {
	const confirm = process.argv.includes('--confirm');
	const rows = await prisma.bill.findMany({
		where: { aiSummaryTextVersion: { not: null }, textVersionUrl: { not: null } },
		select: { id: true, textVersionUrl: true, aiSummaryTextVersion: true },
	});
	const stale = rows.filter((b) => {
		const v = parseTextVersionUrl(b.textVersionUrl)?.version;
		return v && v !== b.aiSummaryTextVersion;
	});
	console.log(`[clear-stale] ${stale.length} stale of ${rows.length} bills with an AI summary`);
	if (!confirm) return console.log('[clear-stale] dry run: nothing changed. Re-run with --confirm.');
	let cleared = 0;
	for (const b of stale) {
		// Re-check the version in the WHERE so a summary regenerated meanwhile is never erased.
		const r = await prisma.bill.updateMany({
			where: { id: b.id, aiSummaryTextVersion: b.aiSummaryTextVersion },
			data: { aiSummary: Prisma.DbNull, aiSummaryTextVersion: null },
		});
		cleared += r.count;
	}
	console.log(`[clear-stale] cleared ${cleared}`);
}

main()
	.catch((err) => {
		console.error('[clear-stale] failed', errSummary(err));
		process.exitCode = 1;
	})
	.finally(() => prisma.$disconnect());
