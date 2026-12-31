import prisma from '../../prisma/prisma';
import { errSummary } from '../utils/safeError';

/**
 * Full-text bill search (GET /bills?text=), over one weighted document per bill in BillSearch:
 *   A: title, short/popular titles, legislative subjects, policy area
 *   B: CRS summary (HTML stripped) and the AI summary's text fields
 *   D: the current text version (first 300k characters; see BillSearch)
 * English stemming, websearch syntax ("quoted phrases", -exclusions, or). Ranked with ts_rank_cd, so a title or
 * subject hit outranks a passing mention deep in the text. Unlike ?subject= (whole words, unstemmed, for the
 * dashboard cards), "veterans" here also finds "veteran". Queries aren't logged.
 */

export const TEXT_MIN = 2;
export const TEXT_MAX = 200;
const TEXT_CHARS = 300_000; // per bill, into the D part
const HEADLINE_CHARS = 100_000; // ts_headline is slow on big texts; snippets come from the first 100k

/** The current version code from textVersionUrl, in SQL (same rule as parseTextVersionUrl). */
const CURRENT_VERSION_SQL = `substring(lower(b."textVersionUrl") from 'bills-\\d+[a-z]+\\d+([a-z]+)\\.htm$')`;

const docSql = (where: string) => `
	INSERT INTO "BillSearch" ("billId", doc, "hasText", "refreshedAt")
	SELECT b.id,
		setweight(to_tsvector('english', concat_ws(' ', b.title,
			(SELECT string_agg(t.title, ' ') FROM "BillTitle" t WHERE t."billId" = b.id),
			(SELECT string_agg(s, ' ') FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(b.subjects) = 'array' THEN b.subjects ELSE '[]' END) s),
			b."policyArea")), 'A') ||
		setweight(to_tsvector('english', concat_ws(' ', regexp_replace(coalesce(b.summary, ''), '<[^>]+>', ' ', 'g'),
			b."aiSummary"->>'headline', b."aiSummary"->>'whatItDoes', b."aiSummary"->>'whoItAffects', b."aiSummary"->>'keyChanges')), 'B') ||
		setweight(to_tsvector('english', left(coalesce(bt.text, ''), ${TEXT_CHARS})), 'D'),
		bt.text IS NOT NULL,
		now()
	FROM "Bill" b
	LEFT JOIN "BillText" bt ON bt."billId" = b.id AND bt.version = ${CURRENT_VERSION_SQL}
	WHERE ${where}
	ON CONFLICT ("billId") DO UPDATE SET doc = EXCLUDED.doc, "hasText" = EXCLUDED."hasText", "refreshedAt" = EXCLUDED."refreshedAt"`;

/** Rebuild the search documents of these bills, 200 at a time (a bill that fails alone is logged and skipped). */
export async function refreshSearchDocs(billIds: string[]) {
	let done = 0;
	for (let i = 0; i < billIds.length; i += 200) {
		const batch = billIds.slice(i, i + 200);
		try {
			done += await prisma.$executeRawUnsafe(docSql(`b.id = ANY($1::text[])`), batch);
		} catch {
			for (const id of batch) {
				try {
					done += await prisma.$executeRawUnsafe(docSql(`b.id = $1`), id);
				} catch (err) {
					console.warn(`[text-search] ${id}: ${errSummary(err)}`);
				}
			}
		}
	}
	return done;
}

/** Bills whose document is missing or older than the bill row or its current text. */
export async function staleSearchDocIds(congress?: number): Promise<string[]> {
	const rows = await prisma.$queryRawUnsafe<{ id: string }[]>(
		`SELECT b.id FROM "Bill" b
		 LEFT JOIN "BillSearch" s ON s."billId" = b.id
		 LEFT JOIN "BillText" bt ON bt."billId" = b.id AND bt.version = ${CURRENT_VERSION_SQL}
		 WHERE ($1::int = 0 OR b.congress = $1::int)
		   AND (s."billId" IS NULL OR s."refreshedAt" < b."updatedAt" OR (bt."fetchedAt" IS NOT NULL AND s."refreshedAt" < bt."fetchedAt"))`,
		congress ?? 0
	);
	return rows.map((r) => r.id);
}

export function normalizeText(raw: string): string | null {
	const s = raw.trim().replace(/\s+/g, ' ');
	return s.length >= TEXT_MIN && s.length <= TEXT_MAX ? s : null;
}

const CACHE_MS = 10 * 60_000;
const CACHE_MAX = 300;
const cache = new Map<string, { at: number; hits: Promise<Map<string, number>> }>();

/** billId → rank for every bill matching `text` (optionally one Congress), best first. Cached 10 minutes. */
export function textSearchRanks(text: string, congress?: number): Promise<Map<string, number>> {
	const key = `${congress ?? 0}|${text.toLowerCase()}`;
	const hit = cache.get(key);
	if (hit && Date.now() - hit.at < CACHE_MS) return hit.hits;
	const hits = prisma
		.$queryRawUnsafe<{ id: string; rank: number }[]>(
			`SELECT s."billId" AS id, ts_rank_cd(s.doc, q)::float8 AS rank
			 FROM "BillSearch" s JOIN "Bill" b ON b.id = s."billId", websearch_to_tsquery('english', $1) q
			 WHERE s.doc @@ q AND ($2::int = 0 OR b.congress = $2::int)
			 ORDER BY rank DESC, s."billId"`,
			text,
			congress ?? 0
		)
		.then((rows) => new Map(rows.map((r) => [r.id, r.rank])));
	if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
	cache.set(key, { at: Date.now(), hits });
	hits.catch(() => cache.delete(key));
	return hits;
}

export type TextMatch = { snippet: string; marks: [number, number][] }; // marks: [start, length] in snippet

const START = '\u0001';
const STOP = '\u0002';

/** A ~200-character snippet of the bill text around the match, for bills whose hit is in the text (D part). */
export async function textMatches(text: string, billIds: string[]): Promise<Map<string, TextMatch>> {
	if (!billIds.length) return new Map();
	const rows = await prisma.$queryRawUnsafe<{ id: string; h: string }[]>(
		`SELECT b.id, ts_headline('english', left(bt.text, ${HEADLINE_CHARS}), q, $3) AS h
		 FROM "Bill" b
		 JOIN "BillSearch" s ON s."billId" = b.id
		 JOIN "BillText" bt ON bt."billId" = b.id AND bt.version = ${CURRENT_VERSION_SQL},
		 websearch_to_tsquery('english', $1) q
		 WHERE b.id = ANY($2::text[]) AND ts_filter(s.doc, '{d}') @@ q`,
		text,
		billIds,
		`StartSel=${START}, StopSel=${STOP}, MaxWords=35, MinWords=20, MaxFragments=1`
	);
	const out = new Map<string, TextMatch>();
	for (const r of rows) {
		let snippet = '';
		const marks: [number, number][] = [];
		let open = -1;
		for (const ch of r.h.replace(/\s+/g, ' ').trim()) {
			if (ch === START) open = snippet.length;
			else if (ch === STOP) {
				if (open >= 0) marks.push([open, snippet.length - open]);
				open = -1;
			} else snippet += ch;
		}
		if (marks.length) out.set(r.id, { snippet, marks });
	}
	return out;
}
