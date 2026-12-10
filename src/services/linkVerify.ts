import * as cheerio from 'cheerio';
import prisma from '../../prisma/prisma';
import { billNumbers, findPhrases, normText, Phrase, scanPhrase, verifyQuote } from './billMatch';
import { billLabel } from './billLabel';
import { callJson, DAILY_BUDGET_USD, trendingSpentToday } from './claudeJson';
import { CURRENT_CONGRESS } from './congress';
import { GDELT_SOURCE } from './gdeltReports';
import { companionGroups, trendingPage } from './billLog';
import { refreshTrendingRelations } from './relatedBills';
import { etToday } from './mostViewed';
import { NEWS_SOURCE, OUTLETS } from './newsFeeds';
import { parseRobots, robotsAllows, RobotsRules } from '../utils/robots';
import { errBrief } from '../utils/safeError';

/**
 * Verified news links for Trending. GDELT says which bills are being covered; our outlets' feeds supply
 * the links, and a link is shown only when we're certain the article is about the bill:
 *  (a) an exact identifier (bill number, short/popular title, approved alias) is in the article text, checked in code;
 *  (b) Haiku says 'about', picking the bill from the candidate set (companions/NDAA vehicles all passed);
 *  (c) its evidence sentence is in the article text.
 * Politico's exact bill links skip (b)–(c). Every checked pair is stored, negatives too, so it's never re-checked.
 * Article text and evidence are internal only: nothing quoted on the site.
 */
export const LINKS = {
	windowDays: 7,
	minWords: 150,
	maxPageFetchesPerDay: 100,
	maxArticleChars: 30_000,
	userAgent: 'Mozilla/5.0 (DelegatorBackend)',
};

const DAY = 86_400_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const words = (s: string) => (s.match(/\S+/g) ?? []).length;

// ---------- article text ----------

/** Main text of an article page: paragraphs inside <article>, else <main>, else the page. */
export function extractMainText(html: string): string {
	const $ = cheerio.load(html);
	$('script, style, noscript, nav, header, footer, aside, form, figure, iframe, [aria-hidden="true"]').remove();
	for (const scope of ['article', 'main', 'body']) {
		const paras = $(`${scope} p`)
			.toArray()
			.map((p) => $(p).text().replace(/\s+/g, ' ').trim())
			.filter((t) => t.length > 40);
		const text = paras.join('\n');
		if (words(text) >= LINKS.minWords) return text;
	}
	return '';
}

const robotsCache = new Map<string, Promise<RobotsRules | null>>();
function robotsFor(origin: string): Promise<RobotsRules | null> {
	let p = robotsCache.get(origin);
	if (!p) {
		p = fetch(`${origin}/robots.txt`, { headers: { 'User-Agent': LINKS.userAgent }, signal: AbortSignal.timeout(15_000) })
			.then(async (r) => (r.ok ? parseRobots(await r.text(), LINKS.userAgent) : r.status >= 400 && r.status < 500 ? parseRobots('', LINKS.userAgent) : null))
			.catch(() => null); // unreachable robots.txt → don't fetch
		robotsCache.set(origin, p);
	}
	return p;
}
const lastHit = new Map<string, number>();

/** Fetch an article page once (result cached on NewsArticle). Returns the status stored. */
async function fetchPage(url: string, outletKey: string): Promise<string> {
	const outlet = OUTLETS.find((o) => o.key === outletKey);
	let status: string;
	let pageText: string | null = null;
	if (!outlet || outlet.fetchPages === false) status = 'off';
	else {
		const u = new URL(url);
		const rules = await robotsFor(u.origin);
		if (!rules || !robotsAllows(rules, u.pathname + u.search)) status = 'robots';
		else {
			const gap = Math.max(outlet.delayMs, rules.crawlDelayMs ?? 0);
			const wait = (lastHit.get(u.host) ?? 0) + gap - Date.now();
			if (wait > 0) await sleep(wait);
			lastHit.set(u.host, Date.now());
			try {
				const res = await fetch(url, { headers: { 'User-Agent': LINKS.userAgent, Accept: 'text/html' }, signal: AbortSignal.timeout(20_000) });
				if (!res.ok) status = `http_${res.status}`;
				else {
					pageText = extractMainText(await res.text()) || null;
					status = pageText ? 'ok' : 'short';
				}
			} catch (err) {
				status = 'error';
				console.warn(`[links] page fetch failed for ${outletKey}: ${errBrief(err)}`);
			}
		}
	}
	await prisma.newsArticle.update({ where: { url }, data: { pageStatus: status, pageText, pageFetchedAt: new Date() } });
	return status;
}

// ---------- verdict ----------

const VERIFY_SYSTEM = `You decide whether a news article is substantially about one specific U.S. bill. Judge only from the article text; give no opinions.

verdict:
- "about": one of the candidate bills is the article's main subject or a major focus (a substantial part of the article is about it).
- "passing": a candidate bill is mentioned, but only briefly or as background; the article is mainly about something else.
- "unrelated": the article does not refer to any candidate bill (for example, the same words refer to something else).
- "cantTell": the article refers to one of these bills but you cannot tell which candidate, or the text is too thin to judge.

Versions of the same bill (House and Senate companions, or several vehicles of the same act) are listed together on one line as one candidate; do not try to tell them apart.

billId: the id that starts the candidate line the article refers to, exactly as listed, or "none" for unrelated.
evidence: one sentence copied character for character from the article that best supports your verdict (empty for unrelated).`;

const VERIFY_SCHEMA = {
	type: 'object',
	properties: {
		verdict: { type: 'string', enum: ['about', 'passing', 'unrelated', 'cantTell'] },
		billId: { type: 'string' },
		evidence: { type: 'string' },
	},
	required: ['verdict', 'billId', 'evidence'],
	additionalProperties: false,
};

type Verdict = { verdict: 'about' | 'passing' | 'unrelated' | 'cantTell'; billId: string; evidence: string };

// ---------- run ----------

type Hit = { ids: Set<string>; groups: Set<string>; identifier: boolean; label: string };

/**
 * Check every candidate (article, bill) pair not yet checked, for bills on the Trending list or surfaced
 * by GDELT in the last 7 days. Never throws; returns a summary line.
 */
export async function runLinkVerification(opts: { now?: Date; targetIds?: string[] } = {}): Promise<string> {
	const now = opts.now ?? new Date();
	const since = new Date(now.getTime() - LINKS.windowDays * DAY);
	const counts: Record<string, number> = {};
	const bump = (k: string, n = 1) => (counts[k] = (counts[k] ?? 0) + n);
	// CRS relations for grouping (cached; refreshed weekly). Grouping falls back to separate rows on failure.
	try {
		console.log('[links] related bills', await refreshTrendingRelations(now));
	} catch (err) {
		console.warn(`[links] related-bills refresh failed: ${errBrief(err)}`);
	}

	// 1. Politico's exact bill links: shown without a model check.
	const politico = await prisma.attentionItem.findMany({
		where: { source: NEWS_SOURCE, via: 'link', observedOn: { gte: since }, billId: { not: null } },
		select: { url: true, billId: true, outlet: true, publishedAt: true },
	});
	const pl = await prisma.articleBillLink.createMany({
		data: politico.map((p) => ({ url: p.url, billId: p.billId!, outlet: p.outlet ?? 'politico', publishedAt: p.publishedAt, method: 'politicoLink', verdict: 'about', chosenBillId: p.billId, candidates: [p.billId!] })),
		skipDuplicates: true,
	});
	bump('politicoLink', pl.count);

	// 2. Target bills: given, or every bill GDELT surfaced in the window ∪ the current Trending list (with companions).
	let targetIds = opts.targetIds;
	if (!targetIds) {
		const [gdelt, page] = await Promise.all([
			prisma.attentionItem.findMany({ where: { source: GDELT_SOURCE, observedOn: { gte: since }, billId: { not: null } }, select: { billId: true }, distinct: ['billId'] }),
			trendingPage(null),
		]);
		targetIds = [...gdelt.map((r) => r.billId!), ...page.entries.flatMap((e) => [e.billId, ...e.companions])];
	}
	const targets = new Set(targetIds);
	if (!targets.size) return 'no target bills';

	// 3. Search phrases: titles (mapped to every current-Congress bill sharing the exact title), approved aliases,
	//    and the reference texts GDELT used for each bill. Numbers are matched separately.
	const ownTitles = await prisma.billTitle.findMany({ where: { billId: { in: [...targets] } }, select: { title: true } });
	const sharing = await prisma.billTitle.findMany({
		where: { title: { in: [...new Set(ownTitles.map((t) => t.title))] }, bill: { congress: CURRENT_CONGRESS } },
		select: { billId: true, title: true },
	});
	const titleIds = new Map<string, Set<string>>();
	for (const t of sharing) titleIds.set(t.title, (titleIds.get(t.title) ?? new Set()).add(t.billId));
	const aliases = await prisma.billAlias.findMany({ where: { approved: true, billId: { in: [...targets] } }, select: { alias: true, billId: true } });
	const refs = await prisma.gdeltReportRef.findMany({
		where: { billId: { in: [...targets] }, report: { reportDate: { gte: since } } },
		select: { text: true, billId: true },
		distinct: ['text', 'billId'],
	});
	const phrases = new Map<string, Phrase[]>();
	const add = (p: Phrase | null) => {
		if (!p) return;
		const list = phrases.get(p.tokens[0]) ?? [];
		if (!list.some((q) => q.tokens.join(' ') === p.tokens.join(' ') && q.via === p.via)) list.push(p);
		phrases.set(p.tokens[0], list);
	};
	for (const [title, ids] of titleIds) add(scanPhrase(title, [...ids], 'title'));
	for (const a of aliases) add(scanPhrase(a.alias, [a.billId!], 'alias'));
	for (const r of refs) if (!billNumbers(r.text).length) add(scanPhrase(r.text.replace(/\([^)]*\)/g, ' '), [r.billId!], 'gdeltRef'));
	for (const list of phrases.values()) list.sort((x, y) => y.tokens.length - x.tokens.length);

	// Companion groups (identical short titles, NDAA vehicles by fiscal year), as on Trending: a group is one
	// candidate, because companions can't be told apart from an article and Trending shows them as one row.
	const phraseIds = [...phrases.values()].flat().flatMap((p) => p.ids);
	const groupOf = await companionGroups([...new Set([...targets, ...phraseIds])]);
	const grp = (id: string) => groupOf.get(id) ?? id;
	const membersOf = new Map<string, string[]>();
	for (const [id, g] of groupOf) membersOf.set(g, [...(membersOf.get(g) ?? []), id]);

	const hitsIn = (text: string): Hit[] => {
		const out: Hit[] = [];
		const hit = (ids: string[], identifier: boolean, label: string) => out.push({ ids: new Set(ids), groups: new Set(ids.map(grp)), identifier, label });
		for (const id of billNumbers(text)) hit([id], true, billLabel(id));
		for (const [p] of findPhrases(phrases, text)) hit(p.ids, p.via !== 'gdeltRef', p.tokens.join(' '));
		return out;
	};

	// 4. Walk the pool.
	const pool = await prisma.newsArticle.findMany({
		where: { OR: [{ publishedAt: { gte: since } }, { publishedAt: null, firstSeenAt: { gte: since } }] },
		orderBy: { publishedAt: 'desc' },
	});
	const done = new Set((await prisma.articleBillLink.findMany({ where: { url: { in: pool.map((a) => a.url) } }, select: { url: true, billId: true } })).map((l) => `${l.url}|${l.billId}`));
	let fetchesToday = await prisma.newsArticle.count({ where: { pageFetchedAt: { gte: etToday(now) } } });
	const billInfo = new Map<string, { title: string; headline: string | null }>();
	const infoFor = async (ids: string[]) => {
		const missing = ids.filter((id) => !billInfo.has(id));
		if (missing.length) {
			const rows = await prisma.bill.findMany({ where: { id: { in: missing } }, select: { id: true, title: true, aiSummary: true, titles: { select: { title: true, titleType: true } } } });
			for (const b of rows) {
				const short = b.titles.find((t) => t.titleType === 'popular') ?? b.titles.find((t) => t.titleType === 'short');
				billInfo.set(b.id, { title: short && short.title !== b.title ? `${short.title} (${b.title.slice(0, 200)})` : b.title.slice(0, 300), headline: (b.aiSummary as { headline?: string } | null)?.headline ?? null });
			}
		}
	};

	let budgetHit = false;
	for (const art of pool) {
		if (budgetHit) break;
		// Candidate sets: hits on the feed title + text, merged when they share a companion group, keeping sets with a target.
		const sets: Hit[] = [];
		for (const h of hitsIn(`${art.title}\n${art.feedText}`)) {
			const m = sets.find((s) => [...h.groups].some((g) => s.groups.has(g)));
			if (m) {
				h.ids.forEach((id) => m.ids.add(id));
				h.groups.forEach((g) => m.groups.add(g));
				m.identifier ||= h.identifier;
			} else sets.push({ ...h, ids: new Set(h.ids), groups: new Set(h.groups) });
		}
		for (const set of sets) {
			const ids = [...new Set([...set.ids, ...[...set.groups].flatMap((g) => membersOf.get(g) ?? [])])].sort();
			if (!ids.some((id) => targets.has(id))) continue;
			if (ids.every((id) => done.has(`${art.url}|${id}`))) continue;
			bump('candidates');
			const store = async (verdict: string, extra: { chosenBillId?: string | null; identifier?: string | null; evidence?: string | null; costUsd?: number } = {}) => {
				bump(verdict);
				await prisma.articleBillLink.createMany({
					data: ids.map((billId, i) => ({
						url: art.url,
						billId,
						outlet: art.outlet,
						publishedAt: art.publishedAt,
						method: 'verified',
						verdict,
						candidates: ids,
						chosenBillId: extra.chosenBillId ?? null,
						identifier: extra.identifier ?? null,
						evidence: extra.evidence ?? null,
						costUsd: i === 0 ? (extra.costUsd ?? 0) : 0,
					})),
					skipDuplicates: true,
				});
				ids.forEach((id) => done.add(`${art.url}|${id}`));
			};

			// Text: the feed's own text if long enough, else the article page (fetched once, robots permitting).
			let text = art.feedText;
			if (words(text) < LINKS.minWords) {
				let status = art.pageStatus;
				if (!status) {
					if (fetchesToday >= LINKS.maxPageFetchesPerDay) {
						bump('deferredFetchCap');
						continue;
					}
					fetchesToday++;
					status = await fetchPage(art.url, art.outlet);
					art.pageStatus = status;
					art.pageText = status === 'ok' ? (await prisma.newsArticle.findUnique({ where: { url: art.url }, select: { pageText: true } }))?.pageText ?? null : null;
					bump(`page_${status}`);
				}
				text = status === 'ok' && art.pageText ? art.pageText : '';
			}
			if (words(text) < LINKS.minWords) {
				await store('noText');
				continue;
			}
			const full = `${art.title}\n${text}`;

			// (a) exact identifier for this set in the text, checked in code (GDELT wording alone doesn't count).
			const ident = hitsIn(full).find((h) => h.identifier && [...h.groups].some((g) => set.groups.has(g)));
			if (!ident) {
				await store('noIdentifier');
				continue;
			}

			if ((await trendingSpentToday(now)) >= DAILY_BUDGET_USD) {
				budgetHit = true;
				bump('deferredBudget');
				break;
			}
			// (b) the model's verdict, choosing among every bill the identifier could mean (one line per companion group).
			const candidateIds = [...new Set([...ids, ...[...ident.groups].flatMap((g) => membersOf.get(g) ?? [g])])].sort();
			await infoFor(candidateIds);
			const entries = new Map<string, string[]>();
			for (const id of candidateIds) entries.set(grp(id), [...(entries.get(grp(id)) ?? []), id]);
			const entryKey = new Map<string, string>(); // any member id → the line's first id
			const candidates = [...entries.values()]
				.map((members) => {
					members.forEach((id) => entryKey.set(id, members[0]));
					const head = members.find((id) => billInfo.get(id)?.headline) ?? members[0];
					const versions = members.length > 1 ? ` | versions: ${members.map(billLabel).join(' / ')}` : '';
					return `${members[0]} | ${billLabel(members[0])} | ${billInfo.get(members[0])?.title ?? ''}${versions}${billInfo.get(head)?.headline ? ` | summary: ${billInfo.get(head)!.headline}` : ''}`;
				})
				.join('\n');
			const outletName = OUTLETS.find((o) => o.key === art.outlet)?.name ?? art.outlet;
			let res: { data: Verdict; usage: { cost: number } };
			try {
				res = await callJson<Verdict>(
					VERIFY_SYSTEM,
					`<candidates>\n${candidates}\n</candidates>\n\n<article outlet="${outletName}">\n${normText(full).slice(0, LINKS.maxArticleChars)}\n</article>`,
					VERIFY_SCHEMA,
					8_000,
				);
			} catch (err) {
				bump('modelErrors');
				console.warn(`[links] verification call failed: ${errBrief(err)}`);
				continue; // not stored: retried next run
			}
			const v = res.data;
			const picked = entryKey.get(v.billId) ?? null;
			// (c) the evidence must be in the article. A bad pick or bad evidence is never a link.
			const evidenceOk = !!v.evidence && verifyQuote(v.evidence, full) !== 'fail';
			let verdict: string = v.verdict;
			if (v.verdict === 'about' && !picked) verdict = 'badBill';
			else if (v.verdict === 'about' && !evidenceOk) verdict = 'badEvidence';
			await store(verdict, { chosenBillId: verdict === 'about' ? picked : null, identifier: ident.label, evidence: v.evidence || null, costUsd: res.usage.cost });
		}
	}
	return Object.entries(counts)
		.map(([k, n]) => `${k}=${n}`)
		.join(' ');
}
