import Anthropic from '@anthropic-ai/sdk';
import prisma from '../../prisma/prisma';
import { etToday } from './mostViewed';

/** Trending's Claude calls (GDELT report extraction, shortlist picks, news link verification). */
export const TRENDING_MODEL = 'claude-haiku-5-5';
const PRICE = { in: 0.1, out: 0.5 }; // $/M tokens, prompts ≤100k (ours are ~2–15k)
/** Sanity ceiling on Trending's Claude spend per ET day, shared by all its jobs (a normal day is ~$0.03). */
export const DAILY_BUDGET_USD = 1;

let _anthropic: Anthropic | null = null;
const client = () => (_anthropic ??= new Anthropic());

export type Usage = { input: number; output: number; cost: number };

/** One structured-output call. Throws on refusal, truncation or unparsable output, so the caller retries later. */
export async function callJson<T>(system: string, user: string, schema: Record<string, unknown>, maxTokens: number): Promise<{ data: T; usage: Usage }> {
	const msg = await client()
		.messages.stream({
			model: TRENDING_MODEL,
			max_tokens: maxTokens,
			system,
			messages: [{ role: 'user', content: user }],
			output_config: { format: { type: 'json_schema', schema } },
		})
		.finalMessage();
	const usage = { input: msg.usage.input_tokens, output: msg.usage.output_tokens, cost: (msg.usage.input_tokens * PRICE.in + msg.usage.output_tokens * PRICE.out) / 1e6 };
	if (msg.stop_reason !== 'end_turn') throw Object.assign(new Error(`Claude stopped: ${msg.stop_reason}`), { usage });
	const text = msg.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
	try {
		return { data: JSON.parse(text) as T, usage };
	} catch {
		throw Object.assign(new Error('Claude returned unparsable JSON'), { usage });
	}
}

/** Trending's recorded Claude spend since midnight ET (stored reports + link checks). */
export async function trendingSpentToday(now = new Date()): Promise<number> {
	const since = etToday(now);
	const [r, l] = await Promise.all([
		prisma.gdeltReport.aggregate({ where: { fetchedAt: { gte: since } }, _sum: { costUsd: true } }),
		prisma.articleBillLink.aggregate({ where: { checkedAt: { gte: since } }, _sum: { costUsd: true } }),
	]);
	return (r._sum.costUsd ?? 0) + (l._sum.costUsd ?? 0);
}
