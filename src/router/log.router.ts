import { Router } from 'express';
import 'express-async-errors';
import type { JwtPayload } from 'jsonwebtoken';
import prisma from '../../prisma/prisma';
import { getDataFromToken, sessionUserWhere, tokenFromRequest } from '../utils/auth-utils';
import { decodeCursor, encodeCursor, LogReader, LogTab, pendingBuild, pendingPage, trendingPage } from '../services/billLog';
import { firstQuery } from '../utils/query';

const IS_PRODUCTION = process.env.NODE_ENV === 'production' || process.env.RAILWAY_ENVIRONMENT_NAME === 'production';

const logController = Router();

/**
 * GET /log?tab=pertinent|trending — the "What's Moving" home page. Public;
 * a valid session adds "your rep" signals and per-reader next actions.
 *  - pertinent: every pending bill in the current Congress, ranked by stage.
 *    &limit=1..50 (default 20) &cursor=<nextCursor from the previous page>
 *    → { tab, generatedAt, entries: PendingEntry[], nextCursor: string | null }
 *  - trending: one combined list, same for everyone: congress.gov most viewed + GDELT daily TV/C-SPAN
 *    analyses + free outlets' news feeds, scored over 7 days, companion bills grouped (see trending.ts).
 *    → { tab, generatedAt, sources: [{ name, url, lastSuccessOn, stale }], source (deprecated: congress.gov only),
 *        entries: TrendingEntry[] (≤20), nextCursor: null }
 *    Links only: entries carry outlet + url coverage, never headlines or quotes. If every source is stale,
 *    the last good list is returned with stale flags set.
 *
 * Dev only: ?asOf=YYYY-MM-DD builds the log as of the end of that day (UTC),
 * bypassing the national cache (trending: the latest snapshot on or before that
 * day) — for testing against stale local data. Ignored in production.
 */
logController.get('/log', async (req, res) => {
	const tab = (firstQuery(req.query.tab) ?? 'pertinent') as LogTab;
	if (tab !== 'pertinent' && tab !== 'trending') {
		return res.status(400).json({ message: 'tab must be pertinent or trending' });
	}

	const asOf = IS_PRODUCTION ? undefined : firstQuery(req.query.asOf);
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
				where: sessionUserWhere(payload),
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
		const rawLimit = firstQuery(req.query.limit);
		const limit = rawLimit === undefined ? 20 : Number(rawLimit);
		if (!Number.isInteger(limit) || limit < 1 || limit > 50) return res.status(400).json({ message: 'limit must be 1-50' });
		const rawCursor = firstQuery(req.query.cursor);
		const cursor = rawCursor === undefined ? null : decodeCursor(rawCursor);
		if (rawCursor !== undefined && !cursor) return res.status(400).json({ message: 'bad cursor' });
		// An expired generation falls back to the current order at the same offset
		// (a page may repeat or skip a few bills after 15+ min — rare and harmless).
		const build = pendingBuild({ gen: cursor?.g, asOf: asOfDate });
		const votedAt = cursor?.v ?? Date.now();
		const { entries, nextOffset } = await pendingPage(build, reader, { offset: cursor?.o ?? 0, limit, votedAt });
		const nextCursor = nextOffset === null ? null : encodeCursor({ g: build.gen, o: nextOffset, v: votedAt });
		return res.json({ tab, generatedAt: build.generatedAt, entries, nextCursor });
	}

	const { sources, source, entries } = await trendingPage(reader, asOfDate);
	return res.json({ tab, generatedAt: (asOfDate ?? new Date()).toISOString(), sources, source, entries, nextCursor: null });
});

export { logController };
