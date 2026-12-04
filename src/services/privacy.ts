/**
 * Minimum group size for public aggregates. Any count about app users that is
 * shown publicly (per member, per bill…) must come from at least MIN_GROUP_SIZE
 * people, or it is suppressed entirely: with 1–9 people even the bare total
 * narrows down who they are, and a small yes/no split can reveal a known
 * person's vote. Every public total about users goes through `gate`.
 */
export const MIN_GROUP_SIZE = 10;

/**
 * Returns `{ ...key, ...counts }` when `size >= MIN_GROUP_SIZE`, otherwise
 * `{ ...key, suppressed: true }` with no counts at all (not even the size).
 */
export function gate<K extends Record<string, string>, C extends Record<string, number>>(
	key: K,
	size: number,
	counts: C
): (K & C) | (K & { suppressed: true }) {
	return size >= MIN_GROUP_SIZE ? { ...key, ...counts } : { ...key, suppressed: true as const };
}
