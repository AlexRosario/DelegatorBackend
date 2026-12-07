import { Request, Response, Router } from 'express';
import prisma from '../../../prisma/prisma';
import { authenticate } from '../../utils/auth-utils';
import { AiSummary, AiSummaryError, generateAiSummary } from '../../services/aiSummary';
import { errSummary } from '../../utils/safeError';

/**
 * "Plain English" for a bill = the same structured AI summary the bill card shows
 * (Bill.aiSummary, filled mostly by the backfill worker). GET is a free cache read;
 * POST generates one on demand for bills the backfill hasn't reached yet.
 * Generation is free to users (we pay); login + a daily quota are the cost control.
 */
const router = Router();

/** Max generations one user may trigger per UTC day. Cached reads don't count. */
const DAILY_GENERATION_LIMIT = 10;

// Per-user daily generation quota. In-process (like `inFlight` below): resets on
// restart and assumes a single instance — move to the DB/redis if we scale out.
const generationQuota = new Map<string, number>(); // key: `${userId}:${YYYY-MM-DD}`
const today = () => new Date().toISOString().slice(0, 10);
const quotaKey = (userId: number) => `${userId}:${today()}`;
function claimQuota(userId: number): boolean {
	const key = quotaKey(userId);
	const used = generationQuota.get(key) ?? 0;
	if (used >= DAILY_GENERATION_LIMIT) return false;
	// Drop previous days' keys so the map can't grow unbounded.
	if (used === 0) {
		const suffix = `:${today()}`;
		for (const k of generationQuota.keys()) if (!k.endsWith(suffix)) generationQuota.delete(k);
	}
	generationQuota.set(key, used + 1);
	return true;
}
function refundQuota(userId: number) {
	const key = quotaKey(userId);
	const used = generationQuota.get(key) ?? 0;
	if (used > 0) generationQuota.set(key, used - 1);
}

const asSummary = (v: unknown) => (v ?? null) as AiSummary | null;

// Free: return the cached AI summary if this bill already has one.
router.get('/:billId', async (req: Request, res: Response) => {
	const bill = await prisma.bill.findUnique({ where: { id: req.params.billId }, select: { aiSummary: true } });
	if (!bill) return res.status(404).json({ error: 'Bill not found' });
	const aiSummary = asSummary(bill.aiSummary);
	return res.json({ cached: Boolean(aiSummary), aiSummary });
});

// Coalesces concurrent first-requests for the same bill onto ONE generation so we
// never make duplicate LLM calls. In-process — fine for a single server; a
// multi-instance deployment would want a DB/redis lock instead.
const inFlight = new Map<string, Promise<AiSummary>>();

/** LLM call + cache write. Runs at most once per uncached bill. */
async function generateAndStore(bill: { id: string; textVersionUrl: string | null }) {
	const { summary } = await generateAiSummary(bill);
	await prisma.bill.update({
		where: { id: bill.id },
		data: { aiSummary: summary, aiSummaryTextVersion: summary.textVersion },
	});
	return summary;
}

// Generate the AI summary once, store it on the bill, and return it. If it already
// exists (or is being generated), return that copy — no extra call. Login required;
// each *generation* costs the caller one slot of their daily quota (cached reads and
// joining an in-flight generation are free; failed generations are refunded).
router.post('/:billId', authenticate, async (req: Request, res: Response) => {
	const userId = req.user!.id;
	const { billId } = req.params;

	const bill = await prisma.bill.findUnique({
		where: { id: billId },
		select: { id: true, textVersionUrl: true, aiSummary: true },
	});
	if (!bill) return res.status(404).json({ error: 'Bill not found' });

	const existing = asSummary(bill.aiSummary);
	if (existing) return res.json({ cached: true, aiSummary: existing });

	// Claim the in-flight slot SYNCHRONOUSLY (no await between get and set) so two
	// concurrent requests can't both become generators. The winner runs the LLM
	// call; losers await its result for free.
	let generating = inFlight.get(billId);
	const isGenerator = !generating;
	if (isGenerator) {
		// Quota check + claim happen in the same tick as the inFlight claim (no await).
		if (!claimQuota(userId)) {
			return res.status(429).json({ error: `Daily limit of ${DAILY_GENERATION_LIMIT} new summaries reached` });
		}
		generating = generateAndStore(bill);
		inFlight.set(billId, generating);
		generating.finally(() => inFlight.delete(billId)).catch(() => {}); // clear on settle; swallow to avoid unhandled rejection
	}

	try {
		const aiSummary = await generating!;
		return res.json({ cached: !isGenerator, aiSummary });
	} catch (error) {
		if (isGenerator) refundQuota(userId); // don't charge the user for a failed generation
		if (error instanceof AiSummaryError && (error.status === 413 || error.status === 422)) {
			return res.status(error.status).json({ error: error.message });
		}
		console.error('AI summary failed:', errSummary(error));
		return res.status(500).json({ error: 'Summary generation failed' });
	}
});

export default router;
