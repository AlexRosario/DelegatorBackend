import 'dotenv/config';
import prisma from '../../prisma/prisma';
import { pdfLinkedWords, showForQuote } from '../services/pdfLinks';
import { errSummary } from '../utils/safeError';

/**
 * One-time: fill GdeltReportRef.showId/showMatch for reports stored before broadcasts were recorded. Re-downloads
 * each report PDF from GDELT (no Claude calls) and checks only matched references. New reports get this when
 * they're processed. Only the last N days of reports (default 7, Trending's window), by report date, so it
 * doesn't re-download the archive. Idempotent: skips refs already checked unless --all.
 *
 *   npm run backfill:gdelt:shows
 *   npm run backfill:gdelt:shows -- --days 14
 *   npm run backfill:gdelt:shows -- --all
 */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
	const args = process.argv.slice(2);
	const all = args.includes('--all');
	const days = args.includes('--days') ? Number(args[args.indexOf('--days') + 1]) : 7;
	if (!Number.isInteger(days) || days < 1) throw new Error('--days must be a whole number of 1 or more');
	// Report dates are ET calendar days stored as UTC midnight; today ET minus `days`.
	const todayEt = new Date(`${new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })}T00:00:00Z`);
	const since = new Date(todayEt.getTime() - days * 86_400_000);
	console.log(`[shows] reports dated ${since.toISOString().slice(0, 10)} to ${todayEt.toISOString().slice(0, 10)} (last ${days} days)${all ? ', rechecking all refs' : ''}`);
	const reports = await prisma.gdeltReport.findMany({
		where: { reportDate: { gte: since }, refs: { some: { billId: { not: null }, ...(all ? {} : { showMatch: null }) } } },
		select: { id: true, url: true, channel: true, reportDate: true, refs: { where: { billId: { not: null } }, select: { id: true, quote: true } } },
		orderBy: { reportDate: 'asc' },
	});
	const tally: Record<string, number> = {};
	for (const r of reports) {
		try {
			const res = await fetch(r.url, { headers: { 'User-Agent': 'Mozilla/5.0 (DelegatorBackend)' }, signal: AbortSignal.timeout(60_000) });
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const words = await pdfLinkedWords(new Uint8Array(await res.arrayBuffer()));
			for (const ref of r.refs) {
				const m = showForQuote(words, ref.quote);
				tally[m.match] = (tally[m.match] ?? 0) + 1;
				await prisma.gdeltReportRef.update({ where: { id: ref.id }, data: { showId: m.showId, showMatch: m.match } });
			}
			console.log(`[shows] ${r.reportDate.toISOString().slice(0, 10)} ${r.channel}: ${r.refs.length} refs`);
		} catch (err) {
			console.warn(`[shows] ${r.reportDate.toISOString().slice(0, 10)} ${r.channel} failed: ${errSummary(err)}`);
		}
		await sleep(1_000);
	}
	console.log(`GDELT shows backfill: ${reports.length} reports;`, tally);
}

main()
	.catch((err) => {
		console.error('GDELT shows backfill failed', errSummary(err));
		process.exitCode = 1;
	})
	.finally(() => prisma.$disconnect());
