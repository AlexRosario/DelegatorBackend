import { Router } from 'express';
import prisma from '../../prisma/prisma';
import { validateRequest } from 'zod-express-middleware';
import { voteSchema, memberVoteSchema } from '../zodSchema';
// Shared middleware reads the session from the httpOnly cookie (with a Bearer
// fallback) — this router used to keep a header-only copy.
import { authenticate, requireVerified } from '../utils/auth-utils';
import { errSummary } from '../utils/safeError';

const voteController = Router();

declare global {
	namespace Express {
		interface Request {
			user?: { id: number; username: string; zipcode: string; emailVerified: boolean };
		}
	}
}
// Only the caller's own votes. Fail closed: Prisma drops `userId: undefined` from
// the filter, which would return EVERY user's votes — so never query without an id.
voteController.get('/votes', authenticate, async (req, res) => {
	const userId = req.user?.id;
	if (!userId) return res.status(401).json({ message: 'User not authenticated' });
	try {
		const votes = await prisma.vote.findMany({
			where: { userId },
		});

		return res.status(200).json(votes);
	} catch (error) {
		console.error('Error fetching votes:', errSummary(error));
		return res.status(500).json({ message: 'Internal server error' });
	}
});

voteController.post('/votes', authenticate, requireVerified, validateRequest({ body: voteSchema }), async (req, res) => {
	const { billId, vote, date } = req.body;
	const userId = req.user?.id;

	if (!userId) {
		return res.status(401).json({ message: 'User not authenticated' });
	}
	try {
		// Upsert: a re-vote (double-click, stale tab, out-of-sync local log) must
		// not 500 on the (userId, billId) unique — it just reaffirms/updates.
		const newVote = await prisma.vote.upsert({
			where: { userId_billId: { userId, billId } },
			update: { vote, date: date as Date },
			create: {
				userId,
				billId,
				vote,
				date: date as Date,
			},
		});

		res.status(201).json(newVote);
	} catch (error) {
		console.error('Error posting vote:', errSummary(error));
		res.status(500).json({ message: 'Internal server error' });
	}
});
voteController.post('/member_votes', validateRequest({ body: memberVoteSchema }), async (req, res) => {
	const { bioguideId, billId, vote, date } = req.body;
	const existingVote = await prisma.memberVote.findFirst({
		where: {
			bioguideId,
			billId,
		},
	});
	// Member votes are global per (member, bill): every voter re-derives the same
	// roll-call data, so a repeat recording is expected — a no-op, not an error.
	if (existingVote) {
		return res.status(200).json(existingVote);
	}
	try {
		const newVote = await prisma.memberVote.create({
			data: {
				bioguideId: bioguideId,
				billId,
				vote,
				date: date as Date,
			},
		});
		res.status(201).json(newVote);
	} catch (error) {
		console.error('Error posting vote:', errSummary(error));
		res.status(500).json({ message: 'Internal server error' });
	}
});

voteController.get('/member_votes/:bioguideId', async (req, res) => {
	const { bioguideId } = req.params;
	try {
		const memberVotes = await prisma.memberVote.findMany({
			where: { bioguideId },
		});

		res.status(200).json(memberVotes);
	} catch (error) {
		console.error('Error fetching member votes:', errSummary(error));
		res.status(500).json({ message: 'Internal server error' });
	}
});
export { voteController };
