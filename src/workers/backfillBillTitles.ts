import 'dotenv/config'; // must load before importing the congress.gov client
import prisma from '../../prisma/prisma';
import { getBillTitles } from '../services/congressGovClient';
import { upsertBillTitles } from '../ingestion/billTitles';
import { CURRENT_CONGRESS } from '../services/congress';
import { errSummary } from '../utils/safeError';

/**
 * One-time fill of BillTitle (short + popular titles) for bills already in the
 * DB. The daily ingest keeps it current afterwards. One congress.gov call per
 * bill, paced (default 1/s ≈ 3,600/hour, under the 5,000/hour key limit with
 * room for the 08:00 ingest): ~20k bills ≈ 6 hours. Idempotent; resumable.
 *
 *   npm run backfill:titles
 *   npm run backfill:titles -- --congress 118
 *   npm run backfill:titles -- --start-after 119-hr-5000   (resume: id printed in progress lines)
 *   npm run backfill:titles -- --missing-only               (skip bills that already have titles)
 *   npm run backfill:titles -- --per-second 1.2 --limit 100
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PAGE = 500;

export async function backfillBillTitles(opts: { congress: number; startAfter?: string; missingOnly: boolean; perSecond: number; limit?: number }) {
	const gapMs = 1000 / opts.perSecond;
	let cursor = opts.startAfter;
	let done = 0;
	let withTitles = 0;
	let failed = 0;
	const total = await prisma.bill.count({ where: { congress: opts.congress, ...(cursor ? { id: { gt: cursor } } : {}) } });
	console.log(`[titles] congress=${opts.congress} bills=${total}${cursor ? ` after ${cursor}` : ''} pace=${opts.perSecond}/s (~${Math.ceil(total / opts.perSecond / 60)} min)`);

	for (;;) {
		const bills = await prisma.bill.findMany({
			where: { congress: opts.congress, ...(cursor ? { id: { gt: cursor } } : {}), ...(opts.missingOnly ? { titles: { none: {} } } : {}) },
			select: { id: true, billType: true, billNumber: true },
			orderBy: { id: 'asc' },
			take: PAGE,
		});
		if (!bills.length) break;
		for (const b of bills) {
			if (opts.limit !== undefined && done >= opts.limit) return summary();
			const started = Date.now();
			try {
				const raw = await getBillTitles({ congress: String(opts.congress), billType: b.billType.toLowerCase(), billNumber: b.billNumber });
				if ((await upsertBillTitles(prisma, b.id, raw)) > 0) withTitles++;
			} catch (err) {
				failed++;
				console.warn(`[titles] ${b.id} failed: ${errSummary(err)}`);
			}
			done++;
			cursor = b.id;
			if (done % 100 === 0) console.log(`[titles] ${done}/${total} done, ${withTitles} with titles, ${failed} failed; resume with --start-after ${cursor}`);
			const wait = gapMs - (Date.now() - started);
			if (wait > 0) await sleep(wait);
		}
	}
	return summary();

	function summary() {
		return { done, withTitles, failed, lastId: cursor ?? null, message: `${done} bills checked, ${withTitles} with short/popular titles, ${failed} failed, last=${cursor ?? 'none'}` };
	}
}

if (require.main === module) {
	const argv = process.argv.slice(2);
	const arg = (name: string) => {
		const i = argv.indexOf(name);
		return i >= 0 ? argv[i + 1] : undefined;
	};
	const opts = {
		congress: Number(arg('--congress') ?? CURRENT_CONGRESS),
		startAfter: arg('--start-after'),
		missingOnly: argv.includes('--missing-only'),
		perSecond: Number(arg('--per-second') ?? 1),
		limit: arg('--limit') === undefined ? undefined : Number(arg('--limit')),
	};
	if (!Number.isInteger(opts.congress) || !(opts.perSecond > 0 && opts.perSecond <= 1.3) || (opts.limit !== undefined && !(opts.limit > 0))) {
		console.error('usage: --congress N  --per-second 0<x<=1.3  --limit N>0  --start-after <billId>  --missing-only');
		process.exit(1);
	}
	backfillBillTitles(opts)
		.then((r) => {
			console.log('Bill titles backfill:', r.message);
			process.exit(0);
		})
		.catch((err) => {
			console.error('Bill titles backfill failed', errSummary(err));
			process.exit(1);
		});
}
