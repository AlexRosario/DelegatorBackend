import { callJson, DAILY_BUDGET_USD, TRENDING_MODEL as MODEL, trendingSpentToday } from './claudeJson';
import prisma from '../../prisma/prisma';
import { loadMatchIndex, MatchIndex, resolveRef, verifyQuote } from './billMatch';
import { pdfLinkedWords, showForQuote } from './pdfLinks';
import { CURRENT_CONGRESS } from './congress';
import { etToday, MOST_VIEWED_SOURCE } from './mostViewed';
import { pdfToText } from './pdfText';
import { markSource, warnStaleSources } from './sourceStatus';
import { proposeAliases } from './aliases';
import { errBrief } from '../utils/safeError';

/**
 * GDELT's daily AI-written reports (https://www.gdeltproject.org/): "Today's Trends On Capitol Hill" (C-SPAN)
 * and "Today's Media Trends" for the US national channels. Each report → Haiku extracts legislation
 * references with verbatim quotes → we drop any quote not in the report text → resolve to bills in code
 * (number, title, approved alias) → a shortlist pass for the rest. Matched bills become AttentionItem rows.
 *
 * Nothing quoted on the site, ever: report text and quotes are stored for verification, alias review and
 * debugging only. We link to the PDF and credit GDELT (their terms require a citation and link).
 */
export const GDELT_SOURCE = 'gdeltReport';
export const GDELT_HOME_URL = 'https://www.gdeltproject.org/';
/** Channel code → coverage label. Labeled as GDELT's AI analysis, not the broadcast itself. */
export const GDELT_CHANNELS: Record<string, string> = {
	TODAYSTRENDSONCAPITOLHILL: 'GDELT TV analysis: C-SPAN',
	CNN: 'GDELT TV analysis: CNN',
	FOXNEWS: 'GDELT TV analysis: Fox News',
	MSNOW: 'GDELT TV analysis: MS NOW',
};

const SHORTLIST_SIZE = 300;
const FETCH_TIMEOUT_MS = 30_000;

const ymd = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, '');
export const reportUrl = (day: Date, channel: string) => `https://data.gdeltproject.org/gdeltv5/iatv/todaysmediatrends/${ymd(day)}.${channel}.pdf`;
/** Yesterday in Eastern time — the day the morning's reports cover. */
export const etYesterday = (now = new Date()) => new Date(etToday(now).getTime() - 86_400_000);

// ---------- Claude calls (prompts as tested 2026-12-09) ----------

const EXTRACT_SYSTEM = `You extract references to U.S. legislation from a machine-generated daily news report. Extract only; give no opinions, judgments, summaries or predictions.

billRefs: every place the report refers to a specific piece of proposed or pending legislation — a bill, resolution, appropriations or funding package, or a named act under consideration. Include:
- kind "number": a bill number appears (e.g. "H.R. 9489", "S. 2296", "HR 185").
- kind "officialName": a formal act name (e.g. "Connected Vehicles Security Act", "National Defense Authorization Act").
- kind "everydayName": a common nickname or abbreviation (e.g. "NDAA", "farm bill", "the CR", "mega bill").
- kind "description": legislation described without a name (e.g. "a bill to ban congressional stock trading").
If one mention has both a number and a name, make one entry with kind "number" and text covering both as written.
Do not include laws mentioned only as long-established background (e.g. "the Civil Rights Act of 1964"), executive orders, court cases, or regulations.
Do not infer legislation the report does not refer to. One entry per distinct mention; repeat an entry if the same bill is mentioned in separate sentences.

text: the reference exactly as written in the report.
quote: the full sentence from the report that contains the reference, copied character for character (same spelling, punctuation, capitalization and spacing; do not fix typos, do not shorten, do not join sentences). If the sentence is very long, it is still copied whole.

themes: the report's main themes, 3 to 8 of them. name: a short neutral label (3 to 8 words). quote: one sentence from the report that states the theme, copied character for character.`;

const EXTRACT_SCHEMA = {
	type: 'object',
	properties: {
		billRefs: {
			type: 'array',
			items: {
				type: 'object',
				properties: {
					text: { type: 'string' },
					quote: { type: 'string' },
					kind: { type: 'string', enum: ['number', 'officialName', 'everydayName', 'description'] },
				},
				required: ['text', 'quote', 'kind'],
				additionalProperties: false,
			},
		},
		themes: {
			type: 'array',
			items: { type: 'object', properties: { name: { type: 'string' }, quote: { type: 'string' } }, required: ['name', 'quote'], additionalProperties: false },
		},
	},
	required: ['billRefs', 'themes'],
	additionalProperties: false,
};

const SHORTLIST_SYSTEM = `You link references to legislation in a news report to bills in a list. Extract and match only; no opinions.
For each numbered reference, pick the one bill from the list that the reference clearly refers to, using the reference text and its sentence. Answer "none" when no listed bill clearly fits, when several fit equally, or when the reference is to state legislation, an existing law, a regulation, or something that is not a bill. Do not guess from topic similarity alone.`;

const SHORTLIST_SCHEMA = {
	type: 'object',
	properties: {
		picks: {
			type: 'array',
			items: { type: 'object', properties: { ref: { type: 'integer' }, billId: { type: 'string' } }, required: ['ref', 'billId'], additionalProperties: false },
		},
	},
	required: ['picks'],
	additionalProperties: false,
};

type ExtractOut = { billRefs: { text: string; quote: string; kind: string }[]; themes: { name: string; quote: string }[] };

/** ~300 most recently active current-Congress bills plus the latest most-viewed list, as "id: title" lines. */
async function buildShortlist(): Promise<{ lines: string; ids: Set<string> }> {
	const [recent, mv] = await Promise.all([
		prisma.bill.findMany({ where: { congress: CURRENT_CONGRESS }, orderBy: { lastActionDate: { sort: 'desc', nulls: 'last' } }, take: SHORTLIST_SIZE, select: { id: true } }),
		prisma.attentionItem.findMany({ where: { source: MOST_VIEWED_SOURCE, billId: { not: null } }, orderBy: { observedOn: 'desc' }, take: 10, select: { billId: true } }),
	]);
	const ids = [...new Set([...recent.map((b) => b.id), ...mv.map((r) => r.billId!)])];
	const bills = await prisma.bill.findMany({ where: { id: { in: ids } }, select: { id: true, title: true, titles: { select: { title: true, titleType: true } } } });
	const disp = (b: (typeof bills)[number]) => {
		const s = b.titles.find((t) => t.titleType === 'popular') ?? b.titles.find((t) => t.titleType === 'short');
		return s && s.title !== b.title ? `${s.title} — ${b.title.slice(0, 140)}` : b.title.slice(0, 180);
	};
	return { lines: bills.map((b) => `${b.id}: ${disp(b)}`).join('\n'), ids: new Set(bills.map((b) => b.id)) };
}

// ---------- one report ----------

class NotPosted extends Error {}

async function processReport(day: Date, channel: string, idx: MatchIndex, shortlist: () => Promise<{ lines: string; ids: Set<string> }>) {
	const url = reportUrl(day, channel);
	const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (DelegatorBackend)' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
	if (res.status === 404 || res.status === 403) throw new NotPosted(`HTTP ${res.status} (not posted yet?)`);
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	const pdf = new Uint8Array(await res.arrayBuffer());
	const text = await pdfToText(pdf.slice());
	if (text.length < 500) throw new Error(`PDF text too short (${text.length} chars)`);

	const ex = await callJson<ExtractOut>(EXTRACT_SYSTEM, `<report name="${ymd(day)}.${channel}">\n${text}\n</report>`, EXTRACT_SCHEMA, 32_000);
	let usage = ex.usage;

	// Drop any reference whose quote isn't in the report, then resolve in code.
	const refs = ex.data.billRefs
		.filter((r) => verifyQuote(r.quote, text) !== 'fail')
		.map((r) => ({ ...r, ...resolveRef(idx, r.text), suggestedBillId: null as string | null }));
	const dropped = ex.data.billRefs.length - refs.length;
	const themes = ex.data.themes.filter((t) => verifyQuote(t.quote, text) !== 'fail');

	const open = refs.filter((r) => !r.billId);
	if (open.length) {
		const sl = await shortlist();
		const list = open.map((r, n) => `${n + 1}. reference: "${r.text}"\n   sentence: "${r.quote}"`).join('\n');
		const pk = await callJson<{ picks: { ref: number; billId: string }[] }>(
			SHORTLIST_SYSTEM,
			`<bills>\n${sl.lines}\n</bills>\n\n<references>\n${list}\n</references>\n\nReturn one pick per reference (ref = its number; billId = an id from the list, or "none").`,
			SHORTLIST_SCHEMA,
			16_000,
		);
		usage = { input: usage.input + pk.usage.input, output: usage.output + pk.usage.output, cost: usage.cost + pk.usage.cost };
		for (const p of pk.data.picks) {
			const r = open[p.ref - 1];
			if (!r || p.billId === 'none') continue;
			if (sl.ids.has(p.billId)) Object.assign(r, { billId: p.billId, via: 'shortlist' });
			else if (idx.bills.has(p.billId)) r.suggestedBillId = p.billId;
		}
	}

	// The broadcast each matched reference was cited to (shown as channel + show + date, never linked).
	const words = await pdfLinkedWords(pdf).catch((err) => (console.warn(`[gdelt] ${channel} link positions unreadable: ${errBrief(err)}`), null));
	const shows = new Map(refs.map((r) => [r, r.billId && words ? showForQuote(words, r.quote) : { showId: null, match: null }]));

	const matched = new Map<string, string>(); // billId → via of its first mention
	for (const r of refs) if (r.billId && !matched.has(r.billId)) matched.set(r.billId, r.via);

	await prisma.$transaction([
		prisma.gdeltReport.create({
			data: {
				reportDate: day,
				channel,
				url,
				text,
				model: MODEL,
				inputTokens: usage.input,
				outputTokens: usage.output,
				costUsd: usage.cost,
				refs: {
					create: refs.map((r) => ({
						text: r.text,
						kind: r.kind,
						quote: r.quote,
						billId: r.billId,
						via: r.via,
						suggestedBillId: r.suggestedBillId,
						showId: shows.get(r)?.showId ?? null,
						showMatch: shows.get(r)?.match ?? null,
					})),
				},
				themes: { create: themes.map((t) => ({ name: t.name, quote: t.quote })) },
			},
		}),
		prisma.attentionItem.createMany({
			data: [...matched].map(([billId, via]) => ({ source: GDELT_SOURCE, billId, url, outlet: channel, via, observedOn: day, headline: null })),
			skipDuplicates: true,
		}),
	]);
	return `${channel}: refs=${ex.data.billRefs.length} dropped=${dropped} bills=${matched.size} $${usage.cost.toFixed(4)}`;
}

// ---------- run ----------

/**
 * Fetch and process every channel's report for `day` (default: yesterday ET) not already stored.
 * Idempotent: a stored report is never re-sent to Claude. Never throws; returns a summary line.
 */
export async function runGdeltReports(opts: { day?: Date; now?: Date } = {}): Promise<string> {
	const now = opts.now ?? new Date();
	const day = opts.day ?? etYesterday(now);
	const done = new Set((await prisma.gdeltReport.findMany({ where: { reportDate: day }, select: { channel: true } })).map((r) => r.channel));
	const todo = Object.keys(GDELT_CHANNELS).filter((c) => !done.has(c));
	const lines: string[] = [];
	if (todo.length) {
		const spent = await trendingSpentToday(now);
		if (spent >= DAILY_BUDGET_USD) return `day=${ymd(day)} skipped: daily Claude budget reached ($${spent.toFixed(2)})`;
		const idx = await loadMatchIndex(prisma);
		let sl: Promise<{ lines: string; ids: Set<string> }> | null = null;
		const shortlist = () => (sl ??= buildShortlist());
		for (const channel of todo) {
			try {
				lines.push(await processReport(day, channel, idx, shortlist));
				await markSource(`${GDELT_SOURCE}:${channel}`, true);
			} catch (err) {
				const msg = errBrief(err);
				lines.push(`${channel}: ${err instanceof NotPosted ? 'not posted' : 'FAILED'} (${msg})`);
				await markSource(`${GDELT_SOURCE}:${channel}`, false, msg);
			}
		}
		try {
			const proposed = await proposeAliases(now);
			if (proposed) lines.push(`aliases proposed=${proposed}`);
		} catch (err) {
			lines.push(`alias proposals failed (${errBrief(err)})`);
		}
	}
	await warnStaleSources(`${GDELT_SOURCE}:`, now);
	return `day=${ymd(day)} already=${done.size} ${lines.join('; ')}`.trim();
}

/** All four of yesterday's reports stored? (cron uses this to stop retrying) */
export async function gdeltDayComplete(now = new Date()): Promise<boolean> {
	return (await prisma.gdeltReport.count({ where: { reportDate: etYesterday(now) } })) >= Object.keys(GDELT_CHANNELS).length;
}
