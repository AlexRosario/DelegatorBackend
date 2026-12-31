import jwt, { JwtPayload } from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import { User } from '@prisma/client';
import dotenv from 'dotenv';
dotenv.config();
import { NextFunction, Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import { errSummary } from './safeError';

const prisma = new PrismaClient();

// PII stays server-side: no zipcode/district/address in anything the client
// stores. Features that need them (5Calls enrichment, CWC gating) read the
// user's row from the DB behind an authenticated route instead.
export const createUnsecuredInfo = (user: User) => {
	return {
		id: user.id,
		username: user.username,
		emailVerified: user.emailVerified,
	};
};

/**
 * Session lifetimes. "Keep me signed in" off: a browser-session cookie (ends when the browser closes) and a JWT
 * that expires after 1 day regardless. On: 7 days idle, 30 days at most since the password was entered; the
 * token carries that sign-in time (`at`) and is renewed at most once a day while in use (authenticate).
 * The privacy policy's cookie section states these durations: change it with them.
 */
const DAY_MS = 24 * 60 * 60 * 1000;
export const SESSION_TTL_MS = DAY_MS;
export const REMEMBER_IDLE_MS = 7 * DAY_MS;
export const REMEMBER_MAX_MS = 30 * DAY_MS;
const RENEW_AFTER_MS = DAY_MS;

type TokenUser = { id: number; username: string; sessionVersion: number };

export const generateAccessToken = (user: TokenUser, opts: { remember?: boolean; authAt?: number } = {}) => {
	// Sign ONLY the fields the token needs — a JWT is decodable base64. Identity only, no PII.
	// sv: the user's sessionVersion; a password reset bumps it, which ends every older session.
	const claims: Record<string, unknown> = { id: user.id, username: user.username, sv: user.sessionVersion };
	let ttlMs = SESSION_TTL_MS;
	if (opts.remember) {
		const authAt = opts.authAt ?? Date.now();
		claims.rem = true;
		claims.at = Math.floor(authAt / 1000);
		ttlMs = Math.min(REMEMBER_IDLE_MS, authAt + REMEMBER_MAX_MS - Date.now());
	}
	return { token: jwt.sign(claims, process.env.JWT_SECRET as string, { expiresIn: Math.max(1, Math.floor(ttlMs / 1000)) }), ttlMs };
};

/** Sign the user in on this response: the token in the httpOnly cookie, with the lifetime the mode calls for. */
export const setSession = (res: Response, user: TokenUser, opts: { remember?: boolean; authAt?: number } = {}) => {
	const { token, ttlMs } = generateAccessToken(user, opts);
	// No maxAge without "keep me signed in": the browser drops the cookie when it closes.
	res.cookie('token', token, opts.remember ? { ...SESSION_COOKIE_OPTIONS, maxAge: ttlMs } : SESSION_COOKIE_OPTIONS);
};

export const getDataFromToken = (token?: string) => {
	if (!token) {
		return null;
	}
	try {
		const data = jwt.verify(token, process.env.JWT_SECRET as string) as JwtPayload;
		// exp already caps a remembered session at 30 days; this also refuses one signed with a longer exp.
		if (data.rem && (typeof data.at !== 'number' || Date.now() - data.at * 1000 > REMEMBER_MAX_MS)) return null;
		return data;
	} catch (error) {
		console.error('Token verification error:', errSummary(error));
		return null;
	}
};
export const encryptPassword = async (password: string) => {
	const saltRounds = 11;
	return await bcrypt.hash(password, saltRounds);
};

const tokenFromCookie = (req: Request): boolean => Boolean((req as any).cookies?.token);

/** Session token: httpOnly cookie primarily (JS can't read it — XSS-proof),
 *  with Bearer-header fallback so pre-cookie clients keep working. */
export const tokenFromRequest = (req: Request): string =>
	(req as any).cookies?.token || req.headers.authorization?.split(' ')[1] || '';

/** Options for the session cookie (set at login, cleared at logout). */
export const SESSION_COOKIE_OPTIONS = {
	httpOnly: true,
	sameSite: 'lax' as const,
	// CLIENT_ORIGIN is https in prod, unset (http://localhost) in dev.
	secure: (process.env.CLIENT_ORIGIN ?? '').startsWith('https'),
	// No maxAge: a browser-session cookie unless setSession adds one ("keep me signed in").
};

/** Where-clause for the user a decoded token belongs to: only while its session version is current.
 *  Tokens from before sessionVersion existed carry no sv and count as 0. Use this at every token lookup. */
export const sessionUserWhere = (payload: JwtPayload) => ({
	username: String(payload.username),
	sessionVersion: typeof payload.sv === 'number' ? payload.sv : 0,
});

export const authenticate = async (req: Request, res: Response, next: NextFunction) => {
	const token = tokenFromRequest(req);
	const data = getDataFromToken(token) as JwtPayload;

	if (!data) {
		return res.status(401).json({ message: 'Invalid Token' });
	}
	// Same single read as before; the session-version filter makes reset-ended sessions "not found".
	const userFromJwt = await prisma.user.findUnique({ where: sessionUserWhere(data) });

	if (!userFromJwt) {
		return res.status(401).json({ message: 'User not found' });
	}
	req.user = userFromJwt;
	// Sliding renewal for "keep me signed in": a fresh 7 days (never past 30 from sign-in), at most once a day.
	if (data.rem && typeof data.iat === 'number' && Date.now() - data.iat * 1000 >= RENEW_AFTER_MS && tokenFromCookie(req)) {
		setSession(res, userFromJwt, { remember: true, authAt: data.at * 1000 });
	}
	next();
};

/** After `authenticate`: only accounts with a confirmed email may act (votes, comments). Since code-based
 *  signup every new account is verified; this guards older accounts. */
export const requireVerified = (req: Request, res: Response, next: NextFunction) => {
	if (!req.user?.emailVerified) return res.status(403).json({ message: 'email_unverified' });
	next();
};
