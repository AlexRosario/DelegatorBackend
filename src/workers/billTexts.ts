import 'dotenv/config';
import prisma from '../../prisma/prisma';
import { getBillText } from '../services/billText';
import { CURRENT_CONGRESS } from '../services/congress';
import { refreshSearchDocs, staleSearchDocIds } from '../services/textSearch';
import { errSummary } from '../utils/safeError';

/**
 * Saves the current text version of current-Congress bills into BillText (govinfo, public domain), then rebuilds
 * the full-text search documents that are out of date (services/textSearch). Daily (08:00 chain): bills with a
 * recent action or created recently that lack their current text, at most 500. One-off for everything else:
 *
 *   npm run backfill:bill-text -- --dry-run   # how many, rough size; downloads nothing
 *   npm run backfill:bill-text                # every bill missing its current text (resumable), 2 a second
 *   npm run backfill:bill-text -- --docs-only # just rebuild stale search documents
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PACE_MS = 500;
const MEAN_BYTES = 10 * 1024; // Dec 2026 sample of the 119th: median ~6 KB, mean ~10 KB; NDAA/omnibus 2–6 MB

type Opts = { all?: boolean; dryRun?: boolean; docsOnly?: boolean; recentDays?: number; limit?: number; congress?: number };

async function missingText(opts: Opts) {
	const congress = opts.congress ?? CURRENT_CONGRESS;
	const since = new Date(Date.now() - (opts.recentDays ?? 14) * 864e5);
	return prisma.$queryRawUnsafe<{ id: string; textVersionUrl: string }[]>(
		`SELECT b.id, b."textVersionUrl" FROM "Bill" b
		 WHERE b.congress = $1 AND b."textVersionUrl" IS NOT NULL
		   AND ($2::boolean OR b."latestActionDate" >= $3 OR b."createdAt" >= $3)
		   AND NOT EXISTS (SELECT 1 FROM "BillText" t WHERE t."billId" = b.id
		     AND t.version = substring(lower(b."textVersionUrl") from 'bills-\\d+[a-z]+\\d+([a-z]+)\\.htm$'))
		 ORDER BY b."latestActionDate" DESC NULLS LAST, b.id
		 LIMIT $4`,
		congress,
		Boolean(opts.all),
		since,
		opts.limit ?? (opts.all ? 1_000_000 : 500)
	);
}

export async function syncBillTexts(opts: Opts = {}) {
	const congress = opts.congress ?? CURRENT_CONGRESS;
	if (opts.dryRun) {
		const todo = await missingText({ ...opts, all: true });
		const saved = await prisma.billText.aggregate({ _count: { _all: true }, _sum: { bytes: true } });
		return {
			message:
				`dry run: ${todo.length} bills in the ${congress}th lack their current text; ~${Math.round((todo.length * MEAN_BYTES) / 1048576)} MB ` +
				`plus a few large bills at 2–6 MB each (Postgres compresses text ~3x on disk); ~${Math.ceil((todo.length * PACE_MS) / 3_600_000)} h at 2/second. ` +
				`Already saved: ${saved._count._all} texts, ${Math.round((saved._sum.bytes ?? 0) / 1048576)} MB.`,
		};
	}

	let saved = 0;
	let none = 0;
	let failed = 0;
	if (!opts.docsOnly) {
		const todo = await missingText(opts);
		for (const [i, b] of todo.entries()) {
			try {
				if (await getBillText(b)) saved++;
				else none++; // no usable text yet (e.g. "providing for consideration" resolutions)
			} catch (err) {
				failed++;
				console.warn(`[bill-text] ${b.id}: ${errSummary(err)}`);
			}
			if ((i + 1) % 250 === 0) console.log(`[bill-text] ${i + 1}/${todo.length}`);
			await sleep(PACE_MS);
		}
	}
	const docs = await refreshSearchDocs(await staleSearchDocIds(congress));
	return { saved, none, failed, docs, message: `bill text: ${saved} saved, ${none} without usable text, ${failed} failed; ${docs} search documents rebuilt` };
}

if (require.main === module) {
	const has = (f: string) => process.argv.includes(f);
	syncBillTexts({ all: true, dryRun: has('--dry-run'), docsOnly: has('--docs-only') })
		.then((r) => console.log('Bill text:', r.message))
		.catch((err) => {
			console.error('Bill text failed', errSummary(err));
			process.exitCode = 1;
		})
		.finally(() => prisma.$disconnect());
}
