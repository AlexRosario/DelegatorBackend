import 'dotenv/config';
import { Prisma } from '@prisma/client';
import prisma from '../../prisma/prisma';
import { AiChangesSkip, generateVersionChanges, VersionEntry } from '../services/aiChanges';
import { parseTextVersionUrl } from '../services/billText';
import { getBillTextVersions } from '../services/congressGovClient';
import { CURRENT_CONGRESS } from '../services/congress';
import { pendingWhere } from '../services/pending';
import { textVersionList } from '../ingestion/normalizeBill';
import { errSummary } from '../utils/safeError';

/**
 * Writes "what changed in this version" (Bill.aiChanges) for bills the ingest queued on a text-version change
 * (Bill.aiChangesQueuedAt). Runs in the 08:00 chain after the bill ingest. Spends money (Claude Haiku 5.5,
 * ~$0.001 a bill), so it stops at `maxDollars` per run ($1; it runs once a day) and leaves the rest queued.
 *
 * One-off backfill for bills still in Congress whose last change predates this job (dry run by default):
 *   npm run ai:version-changes -- --backfill             # how many, est. cost (reads congress.gov's version lists)
 *   npm run ai:version-changes -- --backfill --confirm   # queue them; the next run (or this one) writes them
 *   npm run ai:version-changes -- [--max-dollars 1]      # process the queue now
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const EST_COST = 0.001;
const MAX_TRIES = 3; // a bill that keeps failing (not skipping) is dropped from the queue after this many days

// Printings made when a bill moves between stages, not new drafts: comparing against one says nothing.
const REPRINT = /^(Received|Referred|Placed on Calendar|Held at Desk)/i;

/** The current version and the last real draft before it, from the stored list. null when there's nothing to compare. */
function pair(list: unknown, textVersionUrl: string | null): { from: VersionEntry; to: VersionEntry } | null {
	const versions = Array.isArray(list) ? (list as VersionEntry[]) : [];
	const current = parseTextVersionUrl(textVersionUrl)?.version;
	const i = versions.findIndex((v) => v.version === current);
	if (i <= 0 || REPRINT.test(versions[i].label)) return null;
	const from = versions.slice(0, i).reverse().find((v) => !REPRINT.test(v.label));
	return from ? { from, to: versions[i] } : null;
}

const failures = new Map<string, number>();

export async function runVersionChanges(opts: { maxDollars?: number } = {}) {
	const maxDollars = opts.maxDollars ?? 1;
	const queued = await prisma.bill.findMany({
		where: { aiChangesQueuedAt: { not: null } },
		select: { id: true, textVersionUrl: true, textVersionList: true },
		orderBy: { aiChangesQueuedAt: 'asc' },
	});
	let spend = 0;
	let written = 0;
	let skipped = 0;
	let failed = 0;
	for (const bill of queued) {
		if (spend >= maxDollars) break;
		const versions = pair(bill.textVersionList, bill.textVersionUrl);
		const clear = { aiChangesQueuedAt: null };
		if (!versions) {
			await prisma.bill.update({ where: { id: bill.id }, data: clear });
			skipped++;
			continue;
		}
		try {
			const { changes, cost } = await generateVersionChanges(bill.id, versions.from, versions.to);
			spend += cost;
			await prisma.bill.update({ where: { id: bill.id }, data: { ...clear, aiChanges: changes, aiChangesToVersion: changes.toVersion } });
			written++;
		} catch (err) {
			spend += (err as { cost?: number }).cost ?? 0;
			if (err instanceof AiChangesSkip) {
				console.log(`[version-changes] ${bill.id} skipped: ${err.message}`);
				await prisma.bill.update({ where: { id: bill.id }, data: clear });
				skipped++;
			} else {
				failed++;
				const n = (failures.get(bill.id) ?? 0) + 1;
				failures.set(bill.id, n);
				console.warn(`[version-changes] ${bill.id} failed (${n}/${MAX_TRIES}): ${errSummary(err)}`);
				if (n >= MAX_TRIES) await prisma.bill.update({ where: { id: bill.id }, data: clear });
			}
		}
	}
	const left = queued.length - written - skipped - failed;
	return {
		written,
		skipped,
		failed,
		spend,
		message: `version changes: ${written} written, ${skipped} skipped, ${failed} failed, ${left > 0 ? `${left} left for tomorrow, ` : ''}$${spend.toFixed(4)}`,
	};
}

/**
 * Queue bills still in Congress whose current text isn't the introduced version (so there is an earlier one to
 * compare) and that have no comparison yet. The dry run only counts (no requests). --confirm reads congress.gov's
 * version list for bills ingested before it was stored (1 request/second, saved), then queues them.
 */
async function backfill(confirm: boolean) {
	const where: Prisma.BillWhereInput = {
		AND: [
			{ congress: CURRENT_CONGRESS, textVersionUrl: { not: null }, aiChanges: { equals: Prisma.DbNull } },
			{ NOT: { textVersionUrl: { endsWith: 'ih.htm' } } },
			{ NOT: { textVersionUrl: { endsWith: 'is.htm' } } },
			await pendingWhere(),
		],
	};
	const total = await prisma.bill.count({ where });
	const withoutList = await prisma.bill.count({ where: { AND: [where, { textVersionList: { equals: Prisma.DbNull } }] } });
	const est = `at most ~$${(total * EST_COST).toFixed(2)} over ~${Math.max(1, Math.ceil(total * EST_COST))} day(s) at $1/day; reprints and over-cap bills cost nothing`;
	if (!confirm) {
		return `dry run: ${total} bills to queue (${est}); --confirm first reads ${withoutList} version lists from congress.gov (~${Math.ceil(withoutList / 60)} min). Re-run with --confirm.`;
	}
	const bills = await prisma.bill.findMany({ where, select: { id: true, congress: true, billType: true, billNumber: true, textVersionUrl: true, textVersionList: true } });
	let queued = 0;
	for (const b of bills) {
		let list = b.textVersionList;
		if (!Array.isArray(list)) {
			try {
				const textVersions = await getBillTextVersions({ congress: String(b.congress), billType: b.billType, billNumber: b.billNumber });
				list = textVersionList(textVersions) as unknown as Prisma.JsonArray;
				await prisma.bill.update({ where: { id: b.id }, data: { textVersionList: list } });
			} catch (err) {
				console.warn(`[version-changes] ${b.id}: ${errSummary(err)}`);
				continue;
			} finally {
				await sleep(1000);
			}
		}
		if (!pair(list, b.textVersionUrl)) continue;
		await prisma.bill.update({ where: { id: b.id }, data: { aiChangesQueuedAt: new Date() } });
		queued++;
	}
	return `queued ${queued} of ${total} (${est})`;
}

if (require.main === module) {
	const argv = process.argv.slice(2);
	const i = argv.indexOf('--max-dollars');
	const job = argv.includes('--backfill')
		? backfill(argv.includes('--confirm')).then((m) => ({ message: m }))
		: runVersionChanges({ maxDollars: i >= 0 ? Number(argv[i + 1]) : undefined });
	job
		.then((r) => console.log('Version changes:', r.message))
		.catch((err) => {
			console.error('Version changes failed', errSummary(err));
			process.exitCode = 1;
		})
		.finally(() => prisma.$disconnect());
}
