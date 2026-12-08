import { Router } from 'express';
import 'express-async-errors';
import type { JwtPayload } from 'jsonwebtoken';
import prisma from '../../prisma/prisma';
import { getDataFromToken, tokenFromRequest } from '../utils/auth-utils';
import { buildTrending, decodeCursor, encodeCursor, LogReader, LogTab, nationalPool, pendingBuild, pendingPage, personalize } from '../services/billLog';

const IS_PRODUCTION = process.env.NODE_ENV === 'production' || process.env.RAILWAY_ENVIRONMENT_NAME === 'production';

const logController = Router();

/**
 * GET /log?tab=pertinent|trending — the "What's Moving" home page. Public;
 * a valid session adds "your rep" signals and per-reader next actions.
 *  - pertinent: every pending bill in the current Congress, ranked by stage.
 *    &limit=1..50 (default 20) &cursor=<nextCursor from the previous page>
 *    → { tab, generatedAt, entries: PendingEntry[], nextCursor: string | null }
 *  - trending (on hold, frontend hides it): → { tab, generatedAt, entries: LogEntry[], nextCursor: null }
 *
 * Dev only: ?asOf=YYYY-MM-DD builds the log as of the end of that day (UTC),
 * bypassing the national cache — for testing against stale local data. Ignored
 * in production.
 */
logController.get('/log', async (req, res) => {
	const tab = (req.query.tab ?? 'pertinent') as LogTab;
	if (tab !== 'pertinent' && tab !== 'trending') {
		return res.status(400).json({ message: 'tab must be pertinent or trending' });
	}

	const asOf = !IS_PRODUCTION && typeof req.query.asOf === 'string' ? req.query.asOf : undefined;
	let asOfDate: Date | undefined;
	if (asOf !== undefined) {
		asOfDate = /^\d{4}-\d{2}-\d{2}$/.test(asOf) ? new Date(`${asOf}T23:59:59Z`) : undefined;
		if (!asOfDate || Number.isNaN(asOfDate.getTime())) {
			return res.status(400).json({ message: 'asOf must be YYYY-MM-DD' });
		}
	}

	// Optional auth: a bad/expired token just means "signed out".
	const payload = getDataFromToken(tokenFromRequest(req)) as JwtPayload | null;
	const user = payload?.username
		? await prisma.user.findUnique({
				where: { username: payload.username },
				select: {
					id: true,
					members: {
						where: { currentMember: true },
						select: { id: true, name: true, firstName: true, lastName: true, chamber: true },
					},
				},
		  })
		: null;
	const reader: LogReader | null = user ? { userId: user.id, reps: user.members } : null;

	res.setHeader('Vary', 'Cookie, Authorization');
	res.setHeader('Cache-Control', reader || asOfDate ? 'private, no-store' : 'public, max-age=60');

	if (tab === 'pertinent') {
		const limit = req.query.limit === undefined ? 20 : Number(req.query.limit);
		if (!Number.isInteger(limit) || limit < 1 || limit > 50) return res.status(400).json({ message: 'limit must be 1-50' });
		const cursor = typeof req.query.cursor === 'string' ? decodeCursor(req.query.cursor) : null;
		if (req.query.cursor !== undefined && !cursor) return res.status(400).json({ message: 'bad cursor' });
		// An expired generation falls back to the current order at the same offset
		// (a page may repeat or skip a few bills after 15+ min — rare and harmless).
		const build = pendingBuild({ gen: cursor?.g, asOf: asOfDate });
		const votedAt = cursor?.v ?? Date.now();
		const { entries, nextOffset } = await pendingPage(build, reader, { offset: cursor?.o ?? 0, limit, votedAt });
		const nextCursor = nextOffset === null ? null : encodeCursor({ g: build.gen, o: nextOffset, v: votedAt });
		return res.json({ tab, generatedAt: build.generatedAt, entries, nextCursor });
	}

	const { generatedAt, pool } = asOfDate ? { generatedAt: asOfDate.toISOString(), pool: buildTrending(asOfDate) } : nationalPool(tab);
	const entries = await personalize(await pool, reader, asOfDate);
	return res.json({ tab, generatedAt, entries, nextCursor: null });
});

export { logController };
