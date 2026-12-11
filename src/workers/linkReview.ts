import 'dotenv/config';
import { writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import prisma from '../../prisma/prisma';
import { parseShowId } from '../services/pdfLinks';

/**
 * Dump every news-link check and every on-air (broadcast) match from the last N days (default 7) to a local CSV
 * for hand-labeling, before TRENDING_SHOW_VERIFIED_LINKS is turned on. Contains article evidence sentences and
 * report quotes: local only, never commit it. Broadcast rows: method=broadcast, url = what Trending would show.
 *
 *   npm run links:review                     # → $TMPDIR/link-review-<date>.csv
 *   npm run links:review -- --out ./x.csv --days 14
 */
const csv = (v: unknown) => {
	const s = v === null || v === undefined ? '' : Array.isArray(v) ? v.join(' ') : v instanceof Date ? v.toISOString().slice(0, 10) : String(v);
	return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

async function main() {
	const args = process.argv.slice(2);
	const opt = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
	const days = Number(opt('--days') ?? 7);
	const out = opt('--out') ?? join(tmpdir(), `link-review-${new Date().toISOString().slice(0, 10)}.csv`);
	const rows = await prisma.articleBillLink.findMany({ where: { checkedAt: { gte: new Date(Date.now() - days * 86_400_000) } }, orderBy: [{ url: 'asc' }, { billId: 'asc' }] });
	// One line per check (a candidate set is stored once per member bill: collapse to its first member).
	const seen = new Set<string>();
	const checks = rows.filter((r) => {
		const k = `${r.url}|${r.candidates.join(',')}|${r.method}`;
		return seen.has(k) ? false : (seen.add(k), true);
	});
	const titles = new Map(
		(await prisma.bill.findMany({ where: { id: { in: [...new Set(checks.flatMap((c) => [c.billId, c.chosenBillId ?? '']))] } }, select: { id: true, title: true } })).map((b) => [b.id, b.title]),
	);
	const header = ['your_label (about/not)', 'verdict', 'shown_as_link', 'chosen_bill', 'chosen_title', 'candidates', 'searched_bill', 'identifier', 'method', 'outlet', 'published', 'url', 'evidence'];
	const lines = checks.map((c) =>
		[
			'',
			c.verdict,
			c.verdict === 'about' ? 'yes' : 'no',
			c.chosenBillId,
			titles.get(c.chosenBillId ?? '')?.slice(0, 120),
			c.candidates,
			c.billId,
			c.identifier,
			c.method,
			c.outlet,
			c.publishedAt,
			c.url,
			c.evidence,
		]
			.map(csv)
			.join(','),
	);
	// On-air mentions: a GDELT reference with one broadcast link on its cited sentence is shown; several are dropped.
	const refs = await prisma.gdeltReportRef.findMany({
		where: { billId: { not: null }, showMatch: { in: ['one', 'multiple'] }, report: { reportDate: { gte: new Date(Date.now() - days * 86_400_000) } } },
		include: { report: { select: { reportDate: true, channel: true } }, bill: { select: { title: true } } },
		orderBy: [{ billId: 'asc' }, { id: 'asc' }],
	});
	const broadcastLines = refs.map((r) => {
		const s = r.showId ? parseShowId(r.showId) : null;
		const shown = r.showMatch === 'one' && !!s;
		return [
			'',
			r.showMatch === 'one' ? (s ? 'oneBroadcast' : 'unknownChannel') : 'ambiguous',
			shown ? 'yes (text)' : 'no',
			r.billId,
			r.bill?.title.slice(0, 120),
			'',
			r.billId,
			r.text,
			'broadcast',
			`GDELT ${r.report.channel}`,
			s?.date ?? r.report.reportDate,
			s ? `${s.outlet}, ${s.show} · ${s.date}` : r.showId ?? '',
			r.quote,
		]
			.map(csv)
			.join(',');
	});
	writeFileSync(out, [header.join(','), ...lines, ...broadcastLines].join('\n') + '\n');
	const by = checks.reduce<Record<string, number>>((m, c) => ((m[c.verdict] = (m[c.verdict] ?? 0) + 1), m), {});
	console.log(`wrote ${checks.length} checks and ${broadcastLines.length} broadcast rows to ${out}`, by);
}

main()
	.catch((err) => {
		console.error((err as Error).message);
		process.exitCode = 1;
	})
	.finally(() => prisma.$disconnect());
