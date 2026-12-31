import { Prisma } from '@prisma/client';
import prisma from '../../prisma/prisma';
import { getMember } from '../services/congressGovClient';
import { normalizeMember } from './normalizeMember';
import { errSummary } from '../utils/safeError';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Members the daily roster doesn't cover: people who left before it ran, and sponsor-only rows (name like
 * "Sen. Mullin, Markwayne [R-OK]", no last name, chamber or service record). The roll-call sync needs their
 * names and service years to match Senate votes, and a Member row to store any vote (RollCallVote has a FK).
 *
 * Fills, from congress.gov: every Member with no chamberTerms, plus `missingIds` (bioguide ids seen in House
 * XML with no Member row). Existing rows only get blanks filled; never currentMember, which the roster owns.
 * At most `max` lookups per run, 250 ms apart. Returns the ids it filled.
 */
export async function fillDepartedMembers(missingIds: string[] = [], max = 50): Promise<Set<string>> {
	const stubs = await prisma.member.findMany({
		where: { chamberTerms: { equals: Prisma.DbNull } },
		select: { id: true, firstName: true, lastName: true, chamber: true },
		take: max,
	});
	const byId = new Map(stubs.map((s) => [s.id, s]));
	const ids = [...new Set([...missingIds, ...stubs.map((s) => s.id)])].slice(0, max);
	const filled = new Set<string>();
	for (const id of ids) {
		try {
			const detail = (await getMember(id))?.member;
			if (!detail?.bioguideId) continue;
			const m = normalizeMember(detail);
			const stub = byId.get(id);
			const terms = m.chamberTerms.length ? m.chamberTerms : undefined;
			await prisma.member.upsert({
				where: { id },
				create: { ...m, chamberTerms: terms ?? Prisma.DbNull, currentMember: false, source: 'congressgov' },
				update: {
					...(stub && !stub.firstName && m.firstName ? { firstName: m.firstName } : {}),
					...(stub && !stub.lastName && m.lastName ? { lastName: m.lastName } : {}),
					...(stub && !stub.chamber && m.chamber ? { chamber: m.chamber } : {}),
					...(terms ? { chamberTerms: terms } : {}),
				},
			});
			filled.add(id);
		} catch (err) {
			console.warn(`[departed-members] ${id}: ${errSummary(err)}`);
		}
		await sleep(250);
	}
	return filled;
}
