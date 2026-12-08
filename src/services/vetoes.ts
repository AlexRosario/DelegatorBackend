import prisma from '../../prisma/prisma';

/**
 * Vetoed bills whose override already failed. An override needs two-thirds in BOTH
 * chambers, so one failed override vote ends the bill. Shared by What's Moving
 * (Pertinent) and GET /bills?pending=true so "pending" means the same thing in both.
 */
export const OVERRIDE_FAILED = /failed of passage in (house|senate) over veto|objections of the president to the contrary notwithstanding,? failed/i;

type ActionText = { text?: string };
export const overrideFailed = (actions: unknown) =>
	(Array.isArray(actions) ? (actions as ActionText[]) : []).some((a) => OVERRIDE_FAILED.test(a.text ?? ''));

const CACHE_MS = 15 * 60_000;
let cache: { at: number; ids: Promise<string[]> } | null = null;

/** Ids of every vetoed bill (any Congress) with a failed override. Few rows; cached 15 min. */
export function failedOverrideIds(): Promise<string[]> {
	if (cache && Date.now() - cache.at < CACHE_MS) return cache.ids;
	const ids = prisma.bill
		.findMany({ where: { stage: 'Vetoed' }, select: { id: true, actions: true } })
		.then((rows) => rows.filter((r) => overrideFailed(r.actions)).map((r) => r.id));
	cache = { at: Date.now(), ids };
	ids.catch(() => (cache = null)); // never cache a failure
	return ids;
}
