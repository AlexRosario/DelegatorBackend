import { Router } from 'express';
import 'express-async-errors';
import prisma from '../../prisma/prisma';
import { authenticate } from '../utils/auth-utils';
import { CURRENT_CONGRESS } from '../services/congress';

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

// GET /me/topics → { topics: string[] }
prefsController.get('/me/topics', authenticate, async (req, res) => {
	const rows = await prisma.userTopic.findMany({ where: { userId: req.user!.id }, select: { policyArea: true }, orderBy: { policyArea: 'asc' } });
	res.setHeader('Cache-Control', 'private, no-store');
	res.json({ topics: rows.map((r) => r.policyArea) });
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

	const userId = req.user!.id;
	await prisma.$transaction([
		prisma.userTopic.deleteMany({ where: { userId } }),
		prisma.userTopic.createMany({ data: topics.map((policyArea) => ({ userId, policyArea })) }),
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

// GET /me/contacts → { contacts: { billId, bioguideId }[] }: which reps the caller has messaged about which
// bill (distinct pairs). For Pending Actions. Never the message body, delivery method or dates.
prefsController.get('/me/contacts', authenticate, async (req, res) => {
	const rows = await prisma.contactMessage.findMany({
		where: { userId: req.user!.id },
		select: { billId: true, bioguideId: true },
		distinct: ['billId', 'bioguideId'],
		orderBy: [{ billId: 'asc' }, { bioguideId: 'asc' }],
	});
	res.setHeader('Cache-Control', 'private, no-store');
	res.json({ contacts: rows });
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

export { prefsController };
