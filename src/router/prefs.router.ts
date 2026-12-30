import { Router } from 'express';
import 'express-async-errors';
import prisma from '../../prisma/prisma';
import { authenticate } from '../utils/auth-utils';
import { validateRequest } from 'zod-express-middleware';
import { Prisma } from '@prisma/client';
import { CURRENT_CONGRESS } from '../services/congress';
import { pendingWhere } from '../services/pending';
import { normalizeSubject, subjectBillIds } from '../services/subjectSearch';
import { dashboardCardSchema, cardOrderSchema } from '../zodSchema';

/**
 * Personal preferences for What's Moving: followed topics (policy areas) and
 * followed bills. Private to the caller: no route returns another user's topics
 * or follows, and nothing exposes follower counts.
 */
const prefsController = Router();

const MAX_TOPICS = 40;
const TOPICS_CACHE_MS = 15 * 60_000;
let topicsCache: { at: number; topics: Promise<{ name: string; billCount: number }[]> } | null = null;

/** Policy areas used by current-Congress bills, with counts. Cached 15 min (shared by GET /topics and PUT validation). */
function knownTopics() {
	if (topicsCache && Date.now() - topicsCache.at < TOPICS_CACHE_MS) return topicsCache.topics;
	const topics = prisma.bill
		.groupBy({ by: ['policyArea'], where: { congress: CURRENT_CONGRESS, policyArea: { not: null } }, _count: { _all: true } })
		.then((rows) =>
			rows
				.filter((r) => r.policyArea)
				.map((r) => ({ name: r.policyArea!, billCount: r._count._all }))
				.sort((a, b) => a.name.localeCompare(b.name))
		);
	topicsCache = { at: Date.now(), topics };
	topics.catch(() => (topicsCache = null)); // never cache a failure
	return topics;
}

// GET /topics → { topics: [{ name, billCount }] } (public; counts are bills, not people)
prefsController.get('/topics', async (_req, res) => {
	res.setHeader('Cache-Control', 'public, max-age=300');
	res.json({ topics: await knownTopics() });
});

// GET /me/topics → { topics: string[], lastSeen: { [policyArea]: ISO | null } }
prefsController.get('/me/topics', authenticate, async (req, res) => {
	const rows = await prisma.userTopic.findMany({
		where: { userId: req.user!.id },
		select: { policyArea: true, lastSeenAt: true },
		orderBy: { policyArea: 'asc' },
	});
	res.setHeader('Cache-Control', 'private, no-store');
	res.json({
		topics: rows.map((r) => r.policyArea),
		lastSeen: Object.fromEntries(rows.map((r) => [r.policyArea, r.lastSeenAt])),
	});
});

// POST /me/topics/seen { topic } → 204 (lastSeenAt = now for the caller's topic card) | 400 | 404 (not one of theirs)
prefsController.post('/me/topics/seen', authenticate, async (req, res) => {
	const topic = req.body?.topic;
	if (typeof topic !== 'string' || !topic) return res.status(400).json({ message: 'topic must be a string' });
	const { count } = await prisma.userTopic.updateMany({ where: { userId: req.user!.id, policyArea: topic }, data: { lastSeenAt: new Date() } });
	if (!count) return res.status(404).json({ message: 'Topic not followed' });
	res.status(204).end();
});

// PUT /me/topics { topics: string[] } → replaces the set → { topics: string[] }
prefsController.put('/me/topics', authenticate, async (req, res) => {
	const input = req.body?.topics;
	if (!Array.isArray(input) || !input.every((t) => typeof t === 'string')) {
		return res.status(400).json({ message: 'topics must be an array of strings' });
	}
	const topics = [...new Set(input as string[])];
	if (topics.length > MAX_TOPICS) return res.status(400).json({ message: `at most ${MAX_TOPICS} topics` });
	const known = new Set((await knownTopics()).map((t) => t.name));
	const unknown = topics.filter((t) => !known.has(t));
	if (unknown.length) return res.status(400).json({ message: 'unknown topic', unknown });

	// Delete only removed topics and add only new ones, so topics that stay keep their lastSeenAt.
	const userId = req.user!.id;
	await prisma.$transaction([
		prisma.userTopic.deleteMany({ where: { userId, policyArea: { notIn: topics } } }),
		prisma.userTopic.createMany({ data: topics.map((policyArea) => ({ userId, policyArea })), skipDuplicates: true }),
	]);
	res.setHeader('Cache-Control', 'private, no-store');
	res.json({ topics: topics.sort((a, b) => a.localeCompare(b)) });
});

// GET /me/follows → { billIds: string[] } (newest first)
prefsController.get('/me/follows', authenticate, async (req, res) => {
	const rows = await prisma.billFollow.findMany({ where: { userId: req.user!.id }, select: { billId: true }, orderBy: { createdAt: 'desc' } });
	res.setHeader('Cache-Control', 'private, no-store');
	res.json({ billIds: rows.map((r) => r.billId) });
});

// GET /me/contacts → { contacts: { billId, bioguideId, createdAt }[] }: which reps the caller has messaged about
// which bill (distinct pairs), with the latest message's time. For Pending Actions and "you messaged on <date>".
// White House contacts (POST /contact/president) come back as bioguideId 'president'. Never the body or method.
prefsController.get('/me/contacts', authenticate, async (req, res) => {
	const userId = req.user!.id;
	const [rows, president] = await Promise.all([
		prisma.contactMessage.groupBy({ by: ['billId', 'bioguideId'], where: { userId }, _max: { createdAt: true } }),
		prisma.presidentContact.findMany({ where: { userId }, select: { billId: true, createdAt: true } }),
	]);
	const contacts = [
		...rows.map((r) => ({ billId: r.billId, bioguideId: r.bioguideId, createdAt: r._max.createdAt })),
		...president.map((p) => ({ billId: p.billId, bioguideId: 'president', createdAt: p.createdAt })),
	].sort((a, b) => a.billId.localeCompare(b.billId) || a.bioguideId.localeCompare(b.bioguideId));
	res.setHeader('Cache-Control', 'private, no-store');
	res.json({ contacts });
});

// GET /me/comments → { comments: { billId, createdAt }[] }, newest first: the caller's own comments, for the
// dashboard's counts and links. Never the body (the bill page shows it).
prefsController.get('/me/comments', authenticate, async (req, res) => {
	const comments = await prisma.billComment.findMany({
		where: { userId: req.user!.id },
		select: { billId: true, createdAt: true },
		orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
	});
	res.setHeader('Cache-Control', 'private, no-store');
	res.json({ comments });
});

// POST /bills/:id/follow → 204 (idempotent; 404 for an unknown bill)
prefsController.post('/bills/:id/follow', authenticate, async (req, res) => {
	const billId = req.params.id;
	const bill = await prisma.bill.findUnique({ where: { id: billId }, select: { id: true } });
	if (!bill) return res.status(404).json({ message: 'Bill not found' });
	await prisma.billFollow.createMany({ data: [{ userId: req.user!.id, billId }], skipDuplicates: true });
	res.status(204).end();
});

// DELETE /bills/:id/follow → 204 (idempotent; also 204 if not followed)
prefsController.delete('/bills/:id/follow', authenticate, async (req, res) => {
	await prisma.billFollow.deleteMany({ where: { userId: req.user!.id, billId: req.params.id } });
	res.status(204).end();
});

// --- Dashboard cards: saved subject searches and policy areas, private to the caller ---

const MAX_CARDS = 20;

type Card = { id: number; kind: string; query: string; label: string; position: number; lastSeenAt: Date | null; createdAt: Date };

/** Pending current-Congress bills a card matches; newCount = those whose latest action is after lastSeenAt. */
async function withCounts(card: Card, pending: Prisma.BillWhereInput) {
	const match: Prisma.BillWhereInput =
		card.kind === 'subject'
			? { id: { in: await subjectBillIds(card.query, CURRENT_CONGRESS) } }
			: { congress: CURRENT_CONGRESS, policyArea: card.query };
	const base: Prisma.BillWhereInput = { AND: [match, pending] };
	const [total, newCount] = await Promise.all([
		prisma.bill.count({ where: base }),
		card.lastSeenAt ? prisma.bill.count({ where: { AND: [base, { latestActionDate: { gt: card.lastSeenAt } }] } }) : null,
	]);
	return { ...card, total, newCount: newCount ?? total };
}

// GET /me/cards → { cards: [{ id, kind, query, label, position, lastSeenAt, createdAt, total, newCount }] }
prefsController.get('/me/cards', authenticate, async (req, res) => {
	const rows = await prisma.dashboardCard.findMany({
		where: { userId: req.user!.id },
		orderBy: [{ position: 'asc' }, { id: 'asc' }],
		select: { id: true, kind: true, query: true, label: true, position: true, lastSeenAt: true, createdAt: true },
	});
	const pending = await pendingWhere();
	res.setHeader('Cache-Control', 'private, no-store');
	res.json({ cards: await Promise.all(rows.map((c) => withCounts(c, pending))) });
});

// POST /me/cards { kind, query, label } → 201 card (with counts) | 400 | 409 { message: 'duplicate', id } | 409 { message: 'card_limit' }
prefsController.post('/me/cards', authenticate, validateRequest({ body: dashboardCardSchema }), async (req, res) => {
	const userId = req.user!.id;
	const { kind, label } = req.body;
	let query: string = req.body.query;
	if (kind === 'subject') {
		const s = normalizeSubject(query);
		if (!s) return res.status(400).json({ message: 'query must be 2–60 characters' });
		query = s;
	} else if (!(await knownTopics()).some((t) => t.name === query)) {
		return res.status(400).json({ message: 'unknown topic' });
	}

	const existing = await prisma.dashboardCard.findUnique({ where: { userId_kind_query: { userId, kind, query } }, select: { id: true } });
	if (existing) return res.status(409).json({ message: 'duplicate', id: existing.id });
	const agg = await prisma.dashboardCard.aggregate({ where: { userId }, _count: { _all: true }, _max: { position: true } });
	if (agg._count._all >= MAX_CARDS) return res.status(409).json({ message: 'card_limit', max: MAX_CARDS });

	try {
		const card = await prisma.dashboardCard.create({
			data: { userId, kind, query, label, position: (agg._max.position ?? -1) + 1 },
			select: { id: true, kind: true, query: true, label: true, position: true, lastSeenAt: true, createdAt: true },
		});
		res.setHeader('Cache-Control', 'private, no-store');
		res.status(201).json(await withCounts(card, await pendingWhere()));
	} catch (err) {
		// Two tabs adding the same card at once: the unique index wins.
		if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
			return res.status(409).json({ message: 'duplicate' });
		}
		throw err;
	}
});

// PUT /me/cards/order { ids } → 204. ids must be exactly the caller's cards, in the new order.
// Declared before /me/cards/:id routes so "order" is never read as an id.
prefsController.put('/me/cards/order', authenticate, validateRequest({ body: cardOrderSchema }), async (req, res) => {
	const userId = req.user!.id;
	const ids: number[] = req.body.ids;
	const mine = await prisma.dashboardCard.findMany({ where: { userId }, select: { id: true } });
	const mineSet = new Set(mine.map((c) => c.id));
	if (ids.length !== mineSet.size || new Set(ids).size !== ids.length || !ids.every((id) => mineSet.has(id))) {
		return res.status(400).json({ message: 'ids must list each of your cards exactly once' });
	}
	await prisma.$transaction(ids.map((id, position) => prisma.dashboardCard.updateMany({ where: { id, userId }, data: { position } })));
	res.status(204).end();
});

// DELETE /me/cards/:id → 204 (idempotent; also 204 if it does not exist or is not yours)
prefsController.delete('/me/cards/:id', authenticate, async (req, res) => {
	const id = Number(req.params.id);
	if (Number.isInteger(id) && id > 0) await prisma.dashboardCard.deleteMany({ where: { id, userId: req.user!.id } });
	res.status(204).end();
});

// POST /me/cards/:id/seen → 204 (lastSeenAt = now, so newCount drops to 0) | 404
prefsController.post('/me/cards/:id/seen', authenticate, async (req, res) => {
	const id = Number(req.params.id);
	const { count } =
		Number.isInteger(id) && id > 0
			? await prisma.dashboardCard.updateMany({ where: { id, userId: req.user!.id }, data: { lastSeenAt: new Date() } })
			: { count: 0 };
	if (!count) return res.status(404).json({ message: 'Card not found' });
	res.status(204).end();
});

export { prefsController };
