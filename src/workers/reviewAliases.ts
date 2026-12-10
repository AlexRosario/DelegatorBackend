import 'dotenv/config';
import prisma from '../../prisma/prisma';
import { wordKey } from '../services/billMatch';

/**
 * Review bill aliases. Only approved aliases match report references and news text.
 *
 *   npm run aliases:review                       # list proposals (and approved, with --all)
 *   npm run aliases:review -- --all
 *   npm run aliases:review -- approve <id> [billId]   # approve, optionally setting/overriding the bill
 *   npm run aliases:review -- reject <id>              # delete a proposal
 *   npm run aliases:review -- add "<alias>" <billId>   # add an approved manual alias
 */
async function main() {
	const [cmd, a, b] = process.argv.slice(2);
	if (cmd === 'approve') {
		const id = Number(a);
		const row = await prisma.billAlias.findUnique({ where: { id } });
		if (!row) throw new Error(`no alias ${a}`);
		const billId = b ?? row.billId;
		if (!billId) throw new Error('this proposal has no bill; pass one: approve <id> <billId>');
		if (!(await prisma.bill.findUnique({ where: { id: billId }, select: { id: true } }))) throw new Error(`no bill ${billId}`);
		await prisma.billAlias.update({ where: { id }, data: { billId, approved: true } });
		console.log(`approved #${id} "${row.alias}" → ${billId}`);
	} else if (cmd === 'reject') {
		const row = await prisma.billAlias.delete({ where: { id: Number(a) } });
		console.log(`deleted #${row.id} "${row.alias}"`);
	} else if (cmd === 'add') {
		if (!a || !b) throw new Error('usage: add "<alias>" <billId>');
		if (!(await prisma.bill.findUnique({ where: { id: b }, select: { id: true } }))) throw new Error(`no bill ${b}`);
		const row = await prisma.billAlias.create({ data: { alias: a, aliasKey: wordKey(a), billId: b, approved: true, source: 'manual' } });
		console.log(`added #${row.id} "${a}" → ${b}`);
	} else if (!cmd || cmd === '--all') {
		const rows = await prisma.billAlias.findMany({
			where: cmd === '--all' ? {} : { approved: false },
			orderBy: [{ approved: 'asc' }, { createdAt: 'desc' }],
			include: { bill: { select: { title: true, titles: { where: { titleType: 'short' }, select: { title: true }, take: 1 } } } },
		});
		if (!rows.length) console.log(cmd === '--all' ? 'no aliases' : 'no proposals waiting');
		for (const r of rows) {
			const t = r.bill ? (r.bill.titles[0]?.title ?? r.bill.title).slice(0, 70) : '(no bill suggested)';
			// Where it was seen: count of report references in the last 30 days (no quotes printed).
			const seen = await prisma.gdeltReportRef.count({ where: { billId: null, report: { reportDate: { gte: new Date(Date.now() - 30 * 86_400_000) } }, text: { contains: r.alias, mode: 'insensitive' } } });
			console.log(`#${r.id} ${r.approved ? 'APPROVED' : 'proposed'} [${r.source}] "${r.alias}" → ${r.billId ?? '—'} ${t}${r.approved ? '' : ` · unresolved mentions (30d): ${seen}`}`);
		}
	} else {
		throw new Error(`unknown command ${cmd}`);
	}
}

main()
	.catch((err) => {
		console.error((err as Error).message);
		process.exitCode = 1;
	})
	.finally(() => prisma.$disconnect());
