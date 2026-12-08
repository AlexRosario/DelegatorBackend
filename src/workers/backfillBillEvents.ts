import 'dotenv/config';
import prisma from '../../prisma/prisma';
import { runIngestion } from '../ingestion/runIngestion';
import { extractBillEvents, upsertBillEvents } from '../ingestion/billEvents';
import { syncRollCallVotes } from './syncRollCallVotes';
import { errSummary } from '../utils/safeError';
import { congressStart } from '../services/congress';

/**
 * One-time fill of BillEvent from the stored action history, so the What's Moving
 * log isn't empty on launch (daily ingest keeps it current afterwards). Also fills
 * RollCallVote for roll calls in the same window. Idempotent; safe to re-run.
 *
 *   npm run events:backfill -- --dry-run      (counts only, writes nothing)
 *   npm run events:backfill -- [--days 30]
 *   npm run events:backfill -- --all          (the whole current Congress)
 */

export async function backfillBillEvents(opts: { days: number; dryRun: boolean; now?: Date }) {
	const since = new Date((opts.now ?? new Date()).getTime() - opts.days * 864e5);
	const bills = await prisma.bill.findMany({
		where: { lastActionDate: { gte: since } },
		select: { id: true, billType: true, actions: true },
	});

	let events = 0;
	const byType: Record<string, number> = {};
	for (const b of bills) {
		if (opts.dryRun) {
			for (const e of extractBillEvents(b.actions, b.billType).filter((e) => e.date >= since)) {
				events++;
				byType[e.type] = (byType[e.type] ?? 0) + 1;
			}
		} else {
			events += await upsertBillEvents(prisma, b.id, b.billType, b.actions, since);
		}
	}
	const types = Object.entries(byType)
		.map(([t, n]) => `${t}=${n}`)
		.join(' ');
	if (opts.dryRun) {
		return { events, message: `dry run: ${events} events from ${bills.length} bills with actions since ${since.toISOString().slice(0, 10)} (${types})` };
	}
	// Same window: v2 Pertinent shows how your rep voted on any of this Congress's roll calls.
	// One-time upstream fetch per roll call (XML is cached); the daily cron then keeps 14 days fresh.
	const votes = await syncRollCallVotes({ days: opts.days, now: opts.now });
	return { events, message: `inserted ${events} events from ${bills.length} bills; ${votes.message}` };
}

if (require.main === module) {
	const argv = process.argv.slice(2);
	const i = argv.indexOf('--days');
	const days = argv.includes('--all') ? Math.ceil((Date.now() - congressStart().getTime()) / 864e5) + 1 : i >= 0 ? Number(argv[i + 1]) : 30;
	const opts = { days, dryRun: argv.includes('--dry-run') };
	const job = () => backfillBillEvents(opts);
	(opts.dryRun ? job() : runIngestion('bill-events-backfill', job))
		.then((r) => {
			console.log('Bill events backfill:', r.message);
			process.exit(0);
		})
		.catch((err) => {
			console.error('Bill events backfill failed', errSummary(err));
			process.exit(1);
		});
}
