import prisma from '../../prisma/prisma';
import { errSummary } from '../utils/safeError';

/**
 * Senate roll-call XML identifies senators only by LIS id ("S350"), last name and state. The public-domain
 * congress-legislators data (github.com/unitedstates/congress-legislators) maps LIS ids to bioguide ids for
 * current and past senators, so nobody's votes depend on a name match: not a senator who switched chambers,
 * left mid-term, or was appointed before the roster caught up.
 *
 * Looked up only when a vote names an LIS id no Member carries: the current file first (~1.5 MB), the
 * historical one (~13 MB) only for ids still unknown. Nothing is hand-maintained.
 */
const BASE = 'https://unitedstates.github.io/congress-legislators';

type Legislator = { id?: { bioguide?: string; lis?: string } };

async function pairs(file: 'legislators-current' | 'legislators-historical'): Promise<Map<string, string>> {
	const res = await fetch(`${BASE}/${file}.json`, { headers: { 'User-Agent': 'Mozilla/5.0 (DelegatorBackend)' } });
	if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`);
	const map = new Map<string, string>(); // lis -> bioguide
	for (const p of (await res.json()) as Legislator[]) if (p.id?.lis && p.id.bioguide) map.set(p.id.lis, p.id.bioguide);
	return map;
}

/** lis -> bioguide for the given unknown LIS ids (those the data doesn't know are left out). */
export async function lookupLisIds(unknown: string[]): Promise<Map<string, string>> {
	const found = new Map<string, string>();
	if (!unknown.length) return found;
	for (const file of ['legislators-current', 'legislators-historical'] as const) {
		const todo = unknown.filter((l) => !found.has(l));
		if (!todo.length) break;
		try {
			const map = await pairs(file);
			for (const l of todo) if (map.has(l)) found.set(l, map.get(l)!);
		} catch (err) {
			console.warn(`[lis-ids] ${file} failed: ${errSummary(err)}`);
		}
	}
	return found;
}

/** Store lisId on each Member that exists (moving an id off any other row first, since it's unique). */
export async function assignLisIds(map: Map<string, string>) {
	let assigned = 0;
	for (const [lisId, bioguideId] of map) {
		const r = await prisma.$transaction([
			prisma.member.updateMany({ where: { lisId, NOT: { id: bioguideId } }, data: { lisId: null } }),
			prisma.member.updateMany({ where: { id: bioguideId }, data: { lisId } }),
		]);
		assigned += r[1].count;
	}
	return assigned;
}
