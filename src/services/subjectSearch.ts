import prisma from '../../prisma/prisma';

/**
 * Whole-word subject search ("artificial intelligence", "AI") for GET /bills?subject= and the dashboard
 * cards. Unlike ?q= (a title substring, where "AI" hits "against" and "Ukraine"), this matches whole words,
 * case-insensitive, across the title, short/popular titles, the CRS summary, the AI summary's text fields
 * and legislative subjects. Uses Postgres \m...\M word boundaries; a full scan is ~70–270 ms for 20k bills,
 * so results are cached for 10 minutes per subject.
 */

export const SUBJECT_MIN = 2;
export const SUBJECT_MAX = 60;

/** Trim, collapse spaces, lowercase: the card's stored query and the cache key. null when out of bounds. */
export function normalizeSubject(raw: string): string | null {
	const s = raw.trim().replace(/\s+/g, ' ').toLowerCase();
	return s.length >= SUBJECT_MIN && s.length <= SUBJECT_MAX ? s : null;
}

/** Words joined by any whitespace, each regex-escaped, bounded as whole words. A word boundary only makes
 *  sense next to a letter or digit, so "c++" gets \m at the start but none at the end (or it never matches). */
function subjectPattern(subject: string): string {
	const words = subject.split(' ').map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
	const start = /^\w/.test(subject) ? '\\m' : '';
	const end = /\w$/.test(subject) ? '\\M' : '';
	return `${start}${words.join('\\s+')}${end}`;
}

const CACHE_MS = 10 * 60_000;
const CACHE_MAX = 300;
const cache = new Map<string, { at: number; ids: Promise<string[]> }>();

/** Ids of bills matching `subject` (already normalized), optionally in one Congress. */
export function subjectBillIds(subject: string, congress?: number): Promise<string[]> {
	const key = `${congress ?? 0}|${subject}`;
	const hit = cache.get(key);
	if (hit && Date.now() - hit.at < CACHE_MS) return hit.ids;

	// The AI summary is matched on its text fields only, so JSON keys ("model", "headline") never match.
	const ids = prisma
		.$queryRawUnsafe<{ id: string }[]>(
			`SELECT b.id FROM "Bill" b
			 WHERE ($2::int = 0 OR b.congress = $2::int)
			   AND (b.title ~* $1
			     OR b.summary ~* $1
			     OR concat_ws(' ', b."aiSummary"->>'headline', b."aiSummary"->>'whatItDoes',
			                       b."aiSummary"->>'whoItAffects', b."aiSummary"->>'keyChanges') ~* $1
			     OR b.subjects::text ~* $1
			     OR EXISTS (SELECT 1 FROM "BillTitle" t WHERE t."billId" = b.id AND t.title ~* $1))`,
			subjectPattern(subject),
			congress ?? 0
		)
		.then((rows) => rows.map((r) => r.id));
	if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!); // oldest first
	cache.set(key, { at: Date.now(), ids });
	ids.catch(() => cache.delete(key)); // never cache a failure
	return ids;
}
