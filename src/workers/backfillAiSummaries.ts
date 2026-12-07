import 'dotenv/config';
import prisma from '../../prisma/prisma';
import { runIngestion } from '../ingestion/runIngestion';
import { AiSummaryError, generateAiSummary, parseTextVersionUrl } from '../services/aiSummary';
import { errSummary } from '../utils/safeError';

/**
 * Fills Bill.aiSummary for bills that have text but no summary, or whose summary
 * was built from an older text version (e.g. ih → rh). Bills with no CRS summary
 * go first, since the card has nothing else to show for them. Each bill is written
 * as it completes, so an interrupted run just resumes on the next invocation.
 *
 * Spends money (Claude Haiku 5.5) — NOT on the cron. Run by hand:
 *   npm run ai:backfill -- --dry-run
 *   npm run ai:backfill -- --limit 50
 *   npm run ai:backfill -- --max-dollars 10 --concurrency 4 [--congress 119]
 */

type Opts = { dryRun: boolean; limit: number; maxDollars: number; concurrency: number; congress: number };

function parseArgs(argv: string[]): Opts {
	const get = (name: string) => {
		const i = argv.indexOf(`--${name}`);
		return i >= 0 ? argv[i + 1] : undefined;
	};
	return {
		dryRun: argv.includes('--dry-run'),
		limit: Number(get('limit') ?? Infinity),
		maxDollars: Number(get('max-dollars') ?? 10),
		concurrency: Math.max(1, Number(get('concurrency') ?? 4)),
		congress: Number(get('congress') ?? 119),
	};
}

// From the 2026-12-03 comparison: typical bills cost $0.0003–0.0009 on Haiku 5.5;
// rough per-bill planning figure incl. occasional retries and the long tail.
const EST_COST_PER_BILL = 0.001;

export async function runAiSummaryBackfill(opts: Opts) {
	const rows = await prisma.bill.findMany({
		where: { congress: opts.congress, textVersionUrl: { not: null } },
		select: { id: true, textVersionUrl: true, summary: true, aiSummaryTextVersion: true },
	});
	const todo = rows
		.filter((b) => {
			const version = parseTextVersionUrl(b.textVersionUrl)?.version;
			return version && b.aiSummaryTextVersion !== version; // missing or stale
		})
		.sort((a, b) => Number(Boolean(a.summary)) - Number(Boolean(b.summary)) || a.id.localeCompare(b.id))
		.slice(0, opts.limit);

	const noCrs = todo.filter((b) => !b.summary).length;
	const stale = todo.filter((b) => b.aiSummaryTextVersion).length;
	const plan = `${todo.length} to summarize (${noCrs} without a CRS summary, ${stale} stale) of ${rows.length} bills with text`;
	if (opts.dryRun) {
		return { message: `dry run: ${plan}; est. ~$${(todo.length * EST_COST_PER_BILL).toFixed(2)}` };
	}
	console.log(`[ai-backfill] ${plan}; budget $${opts.maxDollars}`);

	let spend = 0;
	let done = 0;
	let next = 0;
	let stoppedForBudget = false;
	const failed: Record<string, string> = {};

	async function worker() {
		while (next < todo.length) {
			if (spend >= opts.maxDollars) {
				stoppedForBudget = true;
				return;
			}
			const bill = todo[next++];
			try {
				const { summary, cost } = await generateAiSummary(bill);
				spend += cost;
				await prisma.bill.update({
					where: { id: bill.id },
					data: { aiSummary: summary, aiSummaryTextVersion: summary.textVersion },
				});
				done++;
				if (done % 25 === 0) console.log(`[ai-backfill] ${done}/${todo.length} · $${spend.toFixed(4)}`);
			} catch (err) {
				spend += (err as { cost?: number }).cost ?? 0;
				failed[bill.id] = err instanceof AiSummaryError ? `${err.status} ${err.message}` : (err as Error).message;
				console.warn(`[ai-backfill] ${bill.id} failed: ${failed[bill.id]}`);
			}
		}
	}
	await Promise.all(Array.from({ length: opts.concurrency }, worker));

	const failedCount = Object.keys(failed).length;
	return {
		message: `summarized ${done}/${todo.length}, failed ${failedCount}, spent $${spend.toFixed(4)}${stoppedForBudget ? ' (stopped at budget)' : ''}`,
		done,
		failed,
		spend,
	};
}

// CLI entry: `npm run ai:backfill -- [flags]` (or ai:backfill:dev).
if (require.main === module) {
	const opts = parseArgs(process.argv.slice(2));
	const job = () => runAiSummaryBackfill(opts);
	(opts.dryRun ? job() : runIngestion('ai-summary-backfill', job))
		.then((r) => {
			console.log('AI summary backfill:', r.message);
			process.exit(0);
		})
		.catch((err) => {
			console.error('AI summary backfill failed', errSummary(err));
			process.exit(1);
		});
}
