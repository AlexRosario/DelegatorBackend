import { NextFunction, Request, Response } from 'express';

/**
 * Small in-memory, fixed-window rate limiter keyed by client IP (req.ip, which
 * relies on `trust proxy` behind Railway). Single instance only, like the other
 * in-process limits: move to the DB/redis if we scale out.
 *
 * `counts` decides which finished responses use up a slot, e.g. only successful
 * signups or only failed logins, so a person fixing a typo isn't locked out.
 */
export function rateLimit(opts: {
	max: number;
	windowMs: number;
	message: string;
	counts: (status: number) => boolean;
}) {
	const hits = new Map<string, { n: number; resetAt: number }>();
	return (req: Request, res: Response, next: NextFunction) => {
		const now = Date.now();
		if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k); // bound memory
		const key = req.ip ?? 'unknown';
		const entry = hits.get(key);
		if (entry && entry.resetAt > now && entry.n >= opts.max) {
			res.setHeader('Retry-After', Math.ceil((entry.resetAt - now) / 1000));
			return res.status(429).json({ message: opts.message });
		}
		res.on('finish', () => {
			if (!opts.counts(res.statusCode)) return;
			const t = Date.now();
			const e = hits.get(key);
			if (!e || e.resetAt <= t) hits.set(key, { n: 1, resetAt: t + opts.windowMs });
			else e.n++;
		});
		next();
	};
}
