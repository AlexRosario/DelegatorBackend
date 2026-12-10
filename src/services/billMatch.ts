import type { PrismaClient } from '@prisma/client';
import { makeBillId } from '../ingestion/makeBillId';
import { CURRENT_CONGRESS } from './congress';

/**
 * Matching outside text (GDELT report references, news articles) to bills in code: bill numbers,
 * short/popular titles, and approved aliases. Shared by gdeltReports.ts and newsFeeds.ts.
 * Build one index per job run (loadMatchIndex); it holds every current-Congress title.
 */

// ---------- normalizers ----------

/** For quote verification: unify quote marks/dashes and whitespace, keep everything else exact. */
export const normText = (s: string) =>
	s
		.replace(/[‘’‛′]/g, "'")
		.replace(/[“”‟″]/g, '"')
		.replace(/[–—−]/g, '-')
		.replace(/ /g, ' ')
		.replace(/\s+/g, ' ')
		.trim();

/** Is the quote in the document? 'exact' (after normText), 'case' (only case-insensitively), or 'fail'. */
export function verifyQuote(quote: string, doc: string): 'exact' | 'case' | 'fail' {
	const q = normText(quote);
	if (!q) return 'fail';
	const d = normText(doc);
	if (d.includes(q)) return 'exact';
	if (d.toLowerCase().includes(q.toLowerCase())) return 'case';
	return 'fail';
}

/** Lowercase words only: "Epstein Files Transparency Act 2.0" → "epstein files transparency act 2 0". BillAlias.aliasKey uses this. */
export const wordKey = (s: string) =>
	normText(s)
		.toLowerCase()
		.replace(/&/g, ' and ')
		.replace(/[^a-z0-9]+/g, ' ')
		.trim();

/** Report-reference title key: also drops parentheticals, a leading "the", and years ("of 2026", "for fiscal year 2027"). */
export const titleKey = (s: string) =>
	normText(s)
		.toLowerCase()
		.replace(/&/g, ' and ')
		.replace(/\([^)]*\)/g, ' ')
		.replace(/^the /, '')
		.replace(/\b(of|for fiscal year|fy)\s*\d{4}\b/g, ' ')
		.replace(/,?\s*\d{4}\.?$/, ' ')
		.replace(/[^a-z0-9 ]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();

const deplural = (k: string) =>
	k
		.split(' ')
		.map((w) => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w))
		.join(' ');

// ---------- bill numbers ----------

const NUM_TYPES: [RegExp, string][] = [
	[/^HJRES$/, 'hjres'],
	[/^SJRES$/, 'sjres'],
	[/^HCONRES$/, 'hconres'],
	[/^SCONRES$/, 'sconres'],
	[/^HRES$/, 'hres'],
	[/^SRES$/, 'sres'],
	[/^HR$/, 'hr'],
	[/^S$/, 's'],
];
// "H.R. 185", "HR 9489", "S.3885", "H.J. Res 210", "S. Con. Res. 5". A bare "S" must not follow a letter or dot ("U.S. 2026").
const NUM_RE = /(?<![A-Za-z.])(H\.?\s?J\.?\s?Res|S\.?\s?J\.?\s?Res|H\.?\s?Con\.?\s?Res|S\.?\s?Con\.?\s?Res|H\.?\s?Res|S\.?\s?Res|H\.?\s?R|S)\.?\s?(\d{1,5})\b/gi;

/** Bill ids for every bill number in the text (current Congress assumed). */
export function billNumbers(text: string, congress = CURRENT_CONGRESS): string[] {
	const out: string[] = [];
	for (const m of text.matchAll(NUM_RE)) {
		// A bare "s 12" in lowercase prose is not a bill.
		if (m[1].length === 1 && m[1] !== 'S') continue;
		const key = m[1].toUpperCase().replace(/[\s.]/g, '');
		const type = NUM_TYPES.find(([re]) => re.test(key))?.[1];
		if (type) out.push(makeBillId(congress, type, m[2]));
	}
	return out;
}

// ---------- index ----------

type BillLite = { id: string; stage: string | null; lastActionDate: Date | null };
export type Phrase = { tokens: string[]; ids: string[]; via: 'title' | 'alias' | 'gdeltRef'; requireCase?: RegExp };

export type MatchIndex = {
	bills: Map<string, BillLite>;
	refTitles: Map<string, string[]>; // titleKey → bill ids (all title types)
	refTitlesD: Map<string, string[]>; // depluralized
	aliases: { key: string; tokens: string[]; billId: string }[]; // approved only
	phrases: Map<string, Phrase[]>; // first token → scan phrases (short/popular titles + aliases), longest first
};

// Two-word titles too generic to find in prose ("Care Act", "America Act") are skipped unless they carry
// an all-caps word ("ROTOR Act"), which must then appear in that case. Extend STOP for other offenders.
const STOP = new Set(['care act', 'america act', 'jobs act', 'safe act', 'secure act', 'freedom act', 'fair act', 'help act']);

/** A title/alias as a scan phrase, or null when it's too generic to find in prose (see STOP). */
export function scanPhrase(title: string, ids: string[], via: Phrase['via']): Phrase | null {
	// "SAFE Drugs Act of 2025" → "safe drugs act"; keep "for fiscal year 2027" (it distinguishes NDAAs).
	const key = wordKey(title.replace(/\s+of\s+\d{4}\s*$/i, ''));
	const tokens = key.split(' ').filter(Boolean);
	if (!tokens.length || STOP.has(key)) return null;
	// One word ("NDAA", "BAAJA") only as an all-caps acronym, matched in capitals ("Baja California" isn't BAJA).
	if (tokens.length === 1) {
		const word = title.trim().replace(/^the\s+/i, '');
		return /^[A-Z][A-Z0-9]{2,}$/.test(word) ? { tokens, ids, via, requireCase: new RegExp(`\\b${word}\\b`) } : null;
	}
	if (tokens.length === 2 && via !== 'alias') {
		const caps = title.match(/\b[A-Z][A-Z0-9]{2,}\b/);
		if (!caps || caps[0] === 'ACT') return null;
		return { tokens, ids, via, requireCase: new RegExp(`\\b${caps[0]}\\b`) };
	}
	return { tokens, ids, via };
}

export async function loadMatchIndex(
	db: PrismaClient,
	opts: { congress?: number; aliases?: { alias: string; aliasKey: string; billId: string }[] } = {},
): Promise<MatchIndex> {
	const congress = opts.congress ?? CURRENT_CONGRESS;
	const rows = await db.bill.findMany({
		where: { congress },
		select: { id: true, title: true, stage: true, lastActionDate: true, titles: { select: { title: true, titleType: true } } },
	});
	const bills = new Map(rows.map((b) => [b.id, { id: b.id, stage: b.stage, lastActionDate: b.lastActionDate }]));
	const refTitles = new Map<string, string[]>();
	const refTitlesD = new Map<string, string[]>();
	const scan = new Map<string, Set<string>>(); // short/popular title → ids
	const add = (m: Map<string, string[]>, k: string, id: string) => {
		if (!k) return;
		const a = m.get(k) ?? [];
		if (!a.includes(id)) a.push(id);
		m.set(k, a);
	};
	for (const b of rows) {
		for (const t of [b.title, ...b.titles.map((x) => x.title)]) {
			const k = titleKey(t);
			add(refTitles, k, b.id);
			add(refTitlesD, deplural(k), b.id);
		}
		for (const t of b.titles) {
			const s = scan.get(t.title) ?? new Set<string>();
			s.add(b.id);
			scan.set(t.title, s);
		}
	}

	const aliasRows =
		opts.aliases ??
		(await db.billAlias.findMany({ where: { approved: true, billId: { not: null } }, select: { alias: true, aliasKey: true, billId: true } })).map((a) => ({
			alias: a.alias,
			aliasKey: a.aliasKey,
			billId: a.billId!,
		}));
	const aliases = aliasRows.map((a) => ({ alias: a.alias, key: a.aliasKey, tokens: a.aliasKey.split(' ').filter(Boolean), billId: a.billId }));

	const phrases = new Map<string, Phrase[]>();
	const push = (p: Phrase | null) => {
		if (!p) return;
		const list = phrases.get(p.tokens[0]) ?? [];
		list.push(p);
		phrases.set(p.tokens[0], list);
	};
	for (const [title, ids] of scan) push(scanPhrase(title, [...ids], 'title'));
	for (const a of aliases) push(scanPhrase(a.alias, [a.billId], 'alias'));
	for (const list of phrases.values()) list.sort((x, y) => y.tokens.length - x.tokens.length);

	return { bills, refTitles, refTitlesD, aliases, phrases };
}

/** How far a pending bill got. */
const STAGE_RANK: Record<string, number> = {
	'To President': 5,
	'Passed Both Chambers': 4,
	Vetoed: 4,
	'Passed House': 3,
	'Passed Senate': 3,
	'In Committee': 1,
	Introduced: 1,
};
const byRecent = (a: BillLite, b: BillLite) => (b.lastActionDate?.getTime() ?? 0) - (a.lastActionDate?.getTime() ?? 0);

/**
 * Of several bills sharing a name, the one news is most likely about. If the most recently active is already
 * law, it (BAAJA, GENIUS Act). Otherwise the furthest-along pending bill, then the latest action: a fresh House
 * reintroduction ("Protect College Sports Act", H.R. 11170) shouldn't take the coverage of the Senate-passed
 * S. 4668 just because its last action is newer. Enacted bills don't outrank pending ones by stage, since their
 * names get reused (last year's NDAA, S. 1071, would take this year's coverage).
 */
function mostRecent(idx: MatchIndex, ids: string[]): string {
	const bills = ids.map((id) => idx.bills.get(id)).filter((b): b is BillLite => !!b).sort(byRecent);
	if (bills[0].stage === 'Became Law') return bills[0].id;
	const pending = bills.filter((b) => b.stage !== 'Became Law');
	return pending.sort((a, b) => (STAGE_RANK[b.stage ?? ''] ?? 0) - (STAGE_RANK[a.stage ?? ''] ?? 0) || byRecent(a, b))[0].id;
}

// ---------- report references ----------

export type Resolved = { billId: string | null; via: 'number' | 'title' | 'alias' | 'unresolved'; candidates: number };

/** A reference as written ("Grace for Military Survivors Act (HR 9489)", "NDAA") → bill: number, then title, then approved alias. */
export function resolveRef(idx: MatchIndex, text: string): Resolved {
	for (const id of billNumbers(text)) {
		if (idx.bills.has(id)) return { billId: id, via: 'number', candidates: 1 };
	}
	const variants = [text, ...[...text.matchAll(/\(([^)]+)\)/g)].map((m) => m[1])];
	for (const v of variants) {
		const k = titleKey(v);
		if (k.split(' ').length < 2) continue;
		const hit = idx.refTitles.get(k) ?? idx.refTitlesD.get(deplural(k));
		if (hit?.length) return { billId: mostRecent(idx, hit), via: 'title', candidates: hit.length };
	}
	// Approved alias appearing as whole words in the reference; the longest alias wins.
	const words = ` ${wordKey(text)} `;
	const alias = idx.aliases.filter((a) => a.key && words.includes(` ${a.key} `)).sort((a, b) => b.tokens.length - a.tokens.length)[0];
	if (alias && idx.bills.has(alias.billId)) return { billId: alias.billId, via: 'alias', candidates: 1 };
	return { billId: null, via: 'unresolved', candidates: 0 };
}

// ---------- news text ----------

/** strong: an exact link, a bill number, or the name in the headline (only these are shown as links). */
export type TextMatch = { billId: string; via: 'number' | 'link' | 'title' | 'alias'; strong: boolean };

/** Phrases (indexed by first token, longest first) found in the text, with counts. Longest match wins. */
export function findPhrases(phrases: Map<string, Phrase[]>, raw: string): Map<Phrase, number> {
	const tokens = wordKey(raw).split(' ').filter(Boolean);
	const counts = new Map<Phrase, number>();
	for (let i = 0; i < tokens.length; ) {
		const hit = (phrases.get(tokens[i]) ?? []).find(
			(p) => p.tokens.every((t, j) => tokens[i + j] === t) && (!p.requireCase || p.requireCase.test(raw)),
		);
		if (hit) {
			counts.set(hit, (counts.get(hit) ?? 0) + 1);
			i += hit.tokens.length; // longest match wins; no overlapping shorter match inside it
		} else i++;
	}
	return counts;
}

/**
 * Bills an article is about. Numbers and exact bill links count on one mention; a title or alias counts
 * only if it's in the headline or appears at least twice in the body (a body-only match is weak: it
 * scores but isn't listed as a link, since a link claims the article is about the bill).
 */
export function matchArticle(idx: MatchIndex, a: { headline: string; body: string; links?: string[] }): TextMatch[] {
	const out = new Map<string, TextMatch>();
	const put = (billId: string, via: TextMatch['via'], strong: boolean) => {
		if (idx.bills.has(billId) && !out.has(billId)) out.set(billId, { billId, via, strong });
	};
	for (const id of a.links ?? []) put(id, 'link', true);
	for (const id of billNumbers(`${a.headline}\n${a.body}`)) put(id, 'number', true);
	const inHead = findPhrases(idx.phrases, a.headline);
	const inBody = findPhrases(idx.phrases, a.body);
	for (const [p, n] of [...inHead, ...inBody]) {
		if (!inHead.has(p) && n < 2) continue;
		put(mostRecent(idx, p.ids), p.via === 'gdeltRef' ? 'title' : p.via, inHead.has(p));
	}
	return [...out.values()];
}
