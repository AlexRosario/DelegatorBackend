import 'dotenv/config';
import { Prisma } from '@prisma/client';
import prisma from '../../prisma/prisma';
import { getMember } from '../services/congressGovClient';
import { chamberTerms } from '../ingestion/normalizeMember';
import { errSummary } from '../utils/safeError';

/**
 * One-time: fill Member.chamberTerms for members users see (current members and anyone in a user's rep
 * history) that don't have it yet. The daily roster ingest keeps current members up to date after this; it
 * never revisits departed members, which is why past reps need this. Writes only chamberTerms.
 *
 *   npm run backfill:member-terms
 */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
	const members = await prisma.member.findMany({
		where: { chamberTerms: { equals: Prisma.DbNull }, OR: [{ currentMember: true }, { repTerms: { some: {} } }, { users: { some: {} } }] },
		select: { id: true },
		orderBy: { id: 'asc' },
	});
	console.log(`[member-terms] ${members.length} members to fill`);
	let filled = 0;
	let failed = 0;
	for (const m of members) {
		try {
			const detail = (await getMember(m.id))?.member;
			const terms = chamberTerms(detail?.terms);
			if (!terms.length) throw new Error('no House/Senate terms');
			await prisma.member.update({ where: { id: m.id }, data: { chamberTerms: terms } });
			filled++;
		} catch (err) {
			failed++;
			console.warn(`[member-terms] ${m.id} failed: ${errSummary(err)}`);
		}
		if ((filled + failed) % 100 === 0) console.log(`[member-terms] ${filled + failed}/${members.length}`);
		await sleep(250);
	}
	console.log(`[member-terms] done: ${filled} filled, ${failed} failed`);
}

main()
	.catch((err) => {
		console.error('[member-terms] failed', errSummary(err));
		process.exitCode = 1;
	})
	.finally(() => prisma.$disconnect());
