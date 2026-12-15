import 'dotenv/config'; // must load before importing the congress.gov client
import prisma from '../../prisma/prisma';
import { syncBillCosponsors } from '../ingestion/billCosponsors';
import { CURRENT_CONGRESS } from '../services/congress';
import { errSummary } from '../utils/safeError';

/**
 * Fill BillCosponsor for bills whose stored cosponsor count doesn't match their rows (never fetched, or a
 * change the daily ingest didn't see). The ingest keeps bills it touches current; this covers the rest.
 * One congress.gov call per 250 cosponsors, paced (default 1/s, under the 5,000/hour key limit with room for
 * the 08:00 ingest). The current Congress has ~16k bills with cosponsors, about 4.5 hours. Idempotent and
 * resumable: a re-run skips bills already filled, so it can just be started again.
 *
 *   npm run backfill:cosponsors
 *   npm run backfill:cosponsors -- --voted-only        (only bills at least one user voted on: quick)
 *   npm run backfill:cosponsors -- --congress 118 --per-second 1.2 --limit 100
 */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const arg = (name: string) => {
	const i = process.argv.indexOf(name);
	return i >= 0 ? process.argv[i + 1] : undefined;
};

type Row = { id: string; billType: string; billNumber: string };

/** Bills with cosponsors whose active (not withdrawn) rows don't add up to the stored count. */
function candidates(congress: number, after: string, votedOnly: boolean, take: number) {
	return prisma.$queryRaw<Row[]>`
		SELECT b.id, b."billType", b."billNumber" FROM "Bill" b
		WHERE b.congress = ${congress} AND COALESCE(b."cosponsorCount", 0) > 0 AND b.id > ${after}
		  AND (SELECT count(*) FROM "BillCosponsor" c WHERE c."billId" = b.id AND c."withdrawnDate" IS NULL) <> b."cosponsorCount"
		  AND (${!votedOnly} OR EXISTS (SELECT 1 FROM "Vote" v WHERE v."billId" = b.id))
		ORDER BY b.id LIMIT ${take}`;
}

async function main() {
	const congress = Number(arg('--congress') ?? CURRENT_CONGRESS);
	const perSecond = Number(arg('--per-second') ?? 1);
	const limit = arg('--limit') ? Number(arg('--limit')) : Infinity;
	const votedOnly = process.argv.includes('--voted-only');
	if (!Number.isInteger(congress) || !(perSecond > 0)) throw new Error('bad --congress or --per-second');
	console.log(`[cosponsors] congress ${congress}${votedOnly ? ', voted-on bills only' : ''}, ${perSecond}/s`);

	let after = '';
	let done = 0;
	let rows = 0;
	let failed = 0;
	while (done + failed < limit) {
		const batch = await candidates(congress, after, votedOnly, 500);
		if (!batch.length) break;
		for (const b of batch) {
			if (done + failed >= limit) break;
			after = b.id;
			try {
				rows += await syncBillCosponsors(b.id, { congress: String(congress), billType: b.billType.toLowerCase(), billNumber: b.billNumber });
				done++;
			} catch (err) {
				failed++;
				console.warn(`[cosponsors] ${b.id} failed: ${errSummary(err)}`);
			}
			if ((done + failed) % 250 === 0) console.log(`[cosponsors] ${done + failed} bills (last ${b.id})`);
			await sleep(1000 / perSecond);
		}
	}
	console.log(`[cosponsors] done: ${done} bills filled (${rows} cosponsor rows), ${failed} failed`);
}

main()
	.catch((err) => {
		console.error('[cosponsors] failed', errSummary(err));
		process.exitCode = 1;
	})
	.finally(() => prisma.$disconnect());
