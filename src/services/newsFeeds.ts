import * as cheerio from 'cheerio';
import prisma from '../../prisma/prisma';
import { loadMatchIndex, matchArticle, MatchIndex } from './billMatch';
import { CURRENT_CONGRESS } from './congress';
import { makeBillId } from '../ingestion/makeBillId';
import { markSource, warnStaleSources } from './sourceStatus';
import { errBrief } from '../utils/safeError';

/**
 * Free outlets' public RSS feeds → bills they cover (Trending). We store outlet, url, headline and date
 * per matched bill. Nothing quoted on the site: headlines are kept for review/debugging and never served;
 * Trending shows outlet + link, and only for strong matches. Restricted outlets (NPR, NYT, WaPo, WSJ, AP,
 * Reuters, Axios) are not here and must not be added without legal review.
 */
export const NEWS_SOURCE = 'newsFeed';

export type Outlet = {
	key: string;
	name: string;
	homeUrl: string;
	feeds: string[];
	/** robots.txt crawl-delay for the host, applied between this outlet's requests. */
	delayMs: number;
	enabled: boolean;
	/** May we fetch article pages for link verification when the feed has little text? (robots.txt still applies) */
	fetchPages?: boolean;
};

export const OUTLETS: Outlet[] = [
	{ key: 'politico', name: 'Politico', homeUrl: 'https://www.politico.com', feeds: ['https://rss.politico.com/congress.xml'], delayMs: 2_000, enabled: true },
	{
		key: 'thehill',
		name: 'The Hill',
		homeUrl: 'https://thehill.com',
		feeds: ['https://thehill.com/homenews/house/feed/', 'https://thehill.com/homenews/senate/feed/'],
		delayMs: 20_000, // robots.txt Crawl-Delay: 20
		enabled: true,
	},
	{
		key: 'pbs',
		name: 'PBS NewsHour',
		homeUrl: 'https://www.pbs.org/newshour',
		feeds: ['https://www.pbs.org/newshour/feeds/rss/politics'],
		delayMs: 2_000,
		// Off pending legal review: PBS's terms of use (§1) bar using its "Information" for commercial purposes.
		enabled: false,
	},
	{
		key: 'rollcall',
		name: 'Roll Call',
		homeUrl: 'https://rollcall.com',
		feeds: ['https://rollcall.com/feed/'],
		delayMs: 2_000,
		enabled: true,
		// No page fetches: its robots.txt blocks ClaudeBot/anthropic-ai, and verification sends page text to Claude.
		fetchPages: false,
	},
	{
		key: 'foxnews',
		name: 'Fox News',
		homeUrl: 'https://www.foxnews.com/politics',
		feeds: ['https://moxie.foxnews.com/google-publisher/politics.xml'],
		delayMs: 2_000,
		// Off pending legal review: Fox's RSS terms grant "free headlines for personal, non-commercial use"
		// and prohibit any other use (foxnews.com/story/foxnews-com-rss-feeds, read 2026-12-10).
		enabled: false,
	},
	{
		key: 'washingtonexaminer',
		name: 'Washington Examiner',
		homeUrl: 'https://www.washingtonexaminer.com',
		feeds: ['https://www.washingtonexaminer.com/tag/congress/feed/'],
		delayMs: 2_000,
		enabled: true,
	},
	{ key: 'msnow', name: 'MS NOW', homeUrl: 'https://www.ms.now', feeds: ['https://www.ms.now/feed'], delayMs: 10_000 /* Crawl-delay: 10 */, enabled: true },
	{ key: 'nationalreview', name: 'National Review', homeUrl: 'https://www.nationalreview.com', feeds: ['https://www.nationalreview.com/feed/'], delayMs: 2_000, enabled: true },
];

/** Articles older than this when fetched are ignored (Trending looks back 7 days). */
const MAX_AGE_MS = 8 * 86_400_000;
const FETCH_TIMEOUT_MS = 20_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type FeedItem = { url: string; headline: string; body: string; publishedAt: Date | null; links: string[] };

/** politicopro bill links ("legislation.politicopro.com/bill/US_119_S_4429") → bill ids: exact matches. */
export function politicoProBillIds(links: string[]): string[] {
	const out: string[] = [];
	for (const l of links) {
		const m = /legislation\.politicopro\.com\/bill\/US_(\d+)_([A-Z]+)_(\d+)/i.exec(l);
		if (m && Number(m[1]) === CURRENT_CONGRESS) out.push(makeBillId(Number(m[1]), m[2], m[3]));
	}
	return out;
}

/** RSS 2.0 or Atom → items (headline, link, date, plain-text body, links in the body). */
export function parseFeed(xml: string): FeedItem[] {
	const $ = cheerio.load(xml, { xmlMode: true });
	const nodes = $('item').length ? $('item') : $('entry');
	return nodes.toArray().flatMap((el) => {
		const n = $(el);
		const url = (n.children('link').first().text() || n.children('link').first().attr('href') || n.children('guid').first().text()).trim();
		const headline = cheerio.load(n.children('title').first().text()).root().text().replace(/\s+/g, ' ').trim();
		if (!url || !headline) return [];
		const html = n.children('content\\:encoded').first().text() || n.children('description').first().text() || n.children('summary').first().text() || n.children('content').first().text();
		const doc = cheerio.load(html);
		const links = doc('a').toArray().map((a) => doc(a).attr('href') ?? '');
		const body = doc.root().text().replace(/\s+/g, ' ').trim();
		const date = n.children('pubDate').first().text() || n.children('dc\\:date').first().text() || n.children('published').first().text() || n.children('updated').first().text();
		const publishedAt = date && !Number.isNaN(Date.parse(date)) ? new Date(date) : null;
		return [{ url, headline, body, publishedAt, links }];
	});
}

const etDay = (d: Date) => new Date(`${d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' })}T00:00:00Z`);

async function fetchFeed(url: string): Promise<FeedItem[]> {
	const res = await fetch(url, {
		headers: { 'User-Agent': 'Mozilla/5.0 (DelegatorBackend)', Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' },
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
	});
	if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
	const items = parseFeed(await res.text());
	if (!items.length) throw new Error(`no items in ${url}`);
	return items;
}

export function matchItems(idx: MatchIndex, outlet: Outlet, items: FeedItem[], now = new Date()) {
	return items.flatMap((it) => {
		const published = it.publishedAt ?? now;
		if (now.getTime() - published.getTime() > MAX_AGE_MS) return [];
		const links = outlet.key === 'politico' ? politicoProBillIds(it.links) : [];
		return matchArticle(idx, { headline: it.headline, body: it.body, links }).map((m) => ({
			source: NEWS_SOURCE,
			billId: m.billId,
			url: it.url,
			headline: it.headline.slice(0, 500),
			outlet: outlet.key,
			via: m.via,
			strong: m.strong,
			observedOn: etDay(published),
			publishedAt: it.publishedAt,
		}));
	});
}

/** Fetch every enabled outlet in sequence (crawl delays respected), match, store. Never throws. */
export async function runNewsFeeds(now = new Date()): Promise<string> {
	const idx = await loadMatchIndex(prisma);
	const lines: string[] = [];
	for (const outlet of OUTLETS.filter((o) => o.enabled)) {
		try {
			const items: FeedItem[] = [];
			for (const [i, url] of outlet.feeds.entries()) {
				if (i) await sleep(outlet.delayMs);
				items.push(...(await fetchFeed(url)));
			}
			const rows = matchItems(idx, outlet, items, now);
			const { count } = await prisma.attentionItem.createMany({ data: rows, skipDuplicates: true });
			// The 7-day article pool for link verification (stored, never served).
			await prisma.newsArticle.createMany({
				data: items
					.filter((it) => now.getTime() - (it.publishedAt ?? now).getTime() <= MAX_AGE_MS)
					.map((it) => ({ url: it.url, outlet: outlet.key, title: it.headline.slice(0, 1000), feedText: it.body.slice(0, 100_000), publishedAt: it.publishedAt })),
				skipDuplicates: true,
			});
			lines.push(`${outlet.key}: items=${items.length} matches=${rows.length} new=${count}`);
			await markSource(`${NEWS_SOURCE}:${outlet.key}`, true);
		} catch (err) {
			lines.push(`${outlet.key}: FAILED (${errBrief(err)})`);
			await markSource(`${NEWS_SOURCE}:${outlet.key}`, false, errBrief(err));
		}
		await sleep(1_000);
	}
	await prisma.newsArticle.deleteMany({ where: { firstSeenAt: { lt: new Date(now.getTime() - MAX_AGE_MS) } } });
	await warnStaleSources(`${NEWS_SOURCE}:`, now);
	return lines.join('; ');
}
