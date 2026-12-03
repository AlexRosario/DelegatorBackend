import Anthropic from '@anthropic-ai/sdk';
import * as cheerio from 'cheerio';

/**
 * Structured AI bill summary — shared by POST /translate (on demand) and the
 * backfill worker. Model chosen from the Haiku 5.5 vs Sonnet 5.5 comparison
 * (2026-12-03): same accuracy on 20 bills incl. a 79k-token one, ~1/20 the cost.
 */
export const AI_SUMMARY_MODEL = 'claude-haiku-5-5';

/** Refuse inputs above this until section-wise summarizing exists (hr-4275 is ~111k). */
export const MAX_INPUT_TOKENS = 150_000;

// $/M tokens for cost tracking. Haiku 5.5 is priced higher for prompts above 100k tokens.
const PRICE = { inBase: 0.1, outBase: 0.5, inLong: 0.5, outLong: 2.5, longAbove: 100_000 };

export type AiSummary = {
	headline: string;
	whatItDoes: string;
	whoItAffects: string[];
	keyChanges: string[];
	model: string;
	generatedAt: string; // ISO
	textVersion: string; // govinfo version code: "ih", "rh", "enr"…
};

/** Error carrying an HTTP-ish status for /translate: 413 too long, 422 no text / refused. */
export class AiSummaryError extends Error {
	constructor(message: string, public status: 413 | 422 | 500) {
		super(message);
	}
}

let _anthropic: Anthropic | null = null;
// Lazy so a missing ANTHROPIC_API_KEY doesn't crash the server at boot.
function client() {
	if (!_anthropic) _anthropic = new Anthropic();
	return _anthropic;
}

const SYSTEM = `You write short, neutral summaries of U.S. congressional bills for a civic app's bill cards.

Write at about an 8th-grade reading level: short sentences, everyday words, and explain any legal term you must use.
Describe only what the bill text itself says. Give no opinions, predictions about passage or effects, or partisan framing, and don't characterize the bill as good or bad.
Phrase actions as "the bill would…" (for a resolution, "the resolution would…"). Start every keyChanges bullet with "Would".
If the text is mostly technical or conforming amendments (striking and inserting words, renumbering, cross-reference fixes), say so plainly rather than inflating it.
Do not invent numbers, dollar amounts, dates, or deadlines; include one only if it appears in the text.

Fields:
- headline: at most 15 words.
- whatItDoes: 2 to 4 sentences.
- whoItAffects: up to 4 short noun phrases naming the groups directly affected.
- keyChanges: 3 to 6 bullets, each at most 25 words.`;

const SCHEMA = {
	type: 'object',
	properties: {
		headline: { type: 'string' },
		whatItDoes: { type: 'string' },
		whoItAffects: { type: 'array', items: { type: 'string' } },
		keyChanges: { type: 'array', items: { type: 'string' } },
	},
	required: ['headline', 'whatItDoes', 'whoItAffects', 'keyChanges'],
	additionalProperties: false,
};

type Body = Pick<AiSummary, 'headline' | 'whatItDoes' | 'whoItAffects' | 'keyChanges'>;

// ---------- bill text ----------

/** "…/BILLS-119hr1234ih.htm" → { pkg: "BILLS-119hr1234ih", version: "ih" }. */
export function parseTextVersionUrl(url: string | null | undefined) {
	const m = url?.match(/(BILLS-\d+[a-z]+\d+([a-z]+))\.htm$/i);
	return m ? { pkg: m[1], version: m[2].toLowerCase() } : null;
}

const looksLikeBillText = (t: string) => /CONGRESS|SECTION 1\.|SEC\. |IN THE (HOUSE|SENATE)|RESOLUTION|A BILL/.test(t);

async function fetchPre(url: string): Promise<string | null> {
	try {
		const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (DelegatorBackend)' } });
		if (!res.ok) return null;
		const text = cheerio.load(await res.text())('pre').text().trim();
		return text && looksLikeBillText(text) ? text : null;
	} catch {
		return null;
	}
}

/** Full bill text: govinfo first (cleanest), then the stored congress.gov URL. */
export async function fetchBillText(textVersionUrl: string | null) {
	const parsed = parseTextVersionUrl(textVersionUrl);
	if (!textVersionUrl || !parsed) return null;
	const govinfo = `https://www.govinfo.gov/content/pkg/${parsed.pkg}/html/${parsed.pkg}.htm`;
	const text = (await fetchPre(govinfo)) ?? (await fetchPre(textVersionUrl));
	return text ? { text, version: parsed.version } : null;
}

// ---------- validation ----------

const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;
// Mask common abbreviations so "U.S." / "Sec." don't count as sentence ends.
const sentences = (s: string) =>
	(s.replace(/\b(U\.S\.C?|U\.S|Sec|No|Mr|Ms|Mrs|Dr|St|Jr|Inc|e\.g|i\.e|etc)\./g, '$1').match(/[.!?](\s|$)/g) || []).length;

/** Limit misses worth one retry. Best-effort: word counts can still run slightly over. */
export function violations(o: Body): string[] {
	const v: string[] = [];
	if (words(o.headline) > 15) v.push(`headline is ${words(o.headline)} words (max 15)`);
	const n = sentences(o.whatItDoes);
	if (n < 2 || n > 4) v.push(`whatItDoes is ${n} sentences (2-4)`);
	if (o.whoItAffects.length > 4) v.push(`whoItAffects has ${o.whoItAffects.length} items (max 4)`);
	if (o.keyChanges.length < 3 || o.keyChanges.length > 6) v.push(`keyChanges has ${o.keyChanges.length} bullets (3-6)`);
	o.keyChanges.forEach((k, i) => {
		if (words(k) > 25) v.push(`keyChanges[${i}] is ${words(k)} words (max 25)`);
	});
	return v;
}

// ---------- generation ----------

function costOf(usage: Anthropic.Usage, inputTokens: number) {
	const long = inputTokens > PRICE.longAbove;
	return (usage.input_tokens * (long ? PRICE.inLong : PRICE.inBase) + usage.output_tokens * (long ? PRICE.outLong : PRICE.outBase)) / 1e6;
}

async function callModel(messages: Anthropic.MessageParam[], inputTokens: number) {
	const msg = await client().messages.create({
		model: AI_SUMMARY_MODEL,
		max_tokens: 8000,
		system: SYSTEM,
		messages,
		output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
	});
	const cost = costOf(msg.usage, inputTokens);
	if (msg.stop_reason === 'refusal') {
		throw Object.assign(new AiSummaryError('The model declined to summarize this bill', 422), { cost });
	}
	if (msg.stop_reason !== 'end_turn') return { body: null, raw: '', cost };
	// Text blocks only — adaptive thinking also emits (empty) thinking blocks.
	const raw = msg.content
		.filter((b): b is Anthropic.TextBlock => b.type === 'text')
		.map((b) => b.text)
		.join('');
	try {
		return { body: JSON.parse(raw) as Body, raw, cost };
	} catch {
		return { body: null, raw, cost };
	}
}

/**
 * Fetch the bill's text and summarize it. Throws AiSummaryError 422 when the bill
 * has no usable text (callers keep aiSummary null), 413 above MAX_INPUT_TOKENS.
 * Returns the dollar cost alongside so the backfill can enforce a budget.
 */
export async function generateAiSummary(bill: { id: string; textVersionUrl: string | null }): Promise<{ summary: AiSummary; cost: number }> {
	const fetched = await fetchBillText(bill.textVersionUrl);
	if (!fetched) throw new AiSummaryError('No bill text available to summarize', 422);

	const messages: Anthropic.MessageParam[] = [
		{ role: 'user', content: `Bill ${bill.id} (text version: ${fetched.version}).\n\n<bill_text>\n${fetched.text}\n</bill_text>` },
	];
	const { input_tokens } = await client().messages.countTokens({ model: AI_SUMMARY_MODEL, system: SYSTEM, messages });
	if (input_tokens > MAX_INPUT_TOKENS) throw new AiSummaryError(`Bill text too long to summarize (${input_tokens} tokens)`, 413);

	let cost = 0;
	const first = await callModel(messages, input_tokens);
	cost += first.cost;
	let body = first.body;
	const problems = body ? violations(body) : ['response was not complete JSON'];

	// One retry: show the model its own answer and what to fix.
	if (problems.length) {
		const retryMessages: Anthropic.MessageParam[] = body
			? [
					...messages,
					{ role: 'assistant', content: first.raw },
					{ role: 'user', content: `Please revise to fix: ${problems.join('; ')}. Keep everything else accurate.` },
			  ]
			: messages;
		const second = await callModel(retryMessages, input_tokens);
		cost += second.cost;
		if (second.body && (!body || violations(second.body).length < problems.length)) body = second.body;
	}
	if (!body) throw Object.assign(new AiSummaryError('Summary generation failed', 500), { cost });

	return {
		summary: {
			headline: body.headline.trim(),
			whatItDoes: body.whatItDoes.trim(),
			whoItAffects: body.whoItAffects.slice(0, 4),
			keyChanges: body.keyChanges.slice(0, 6),
			model: AI_SUMMARY_MODEL,
			generatedAt: new Date().toISOString(),
			textVersion: fetched.version,
		},
		cost,
	};
}
