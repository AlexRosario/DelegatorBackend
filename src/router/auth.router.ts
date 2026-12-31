import { Router } from 'express';
import 'express-async-errors';
import crypto from 'crypto';
import { loginSchema, passwordForgotSchema, passwordResetSchema, registerResendSchema, registerSchema, registerVerifySchema } from '../zodSchema';
import { Prisma } from '@prisma/client';
import { encryptPassword } from '../utils/auth-utils';
import { validateRequest } from 'zod-express-middleware';
import bcrypt from 'bcrypt';
import { authenticate, createUnsecuredInfo, setSession } from '../utils/auth-utils';
import prisma from '../../prisma/prisma';
import { resolveDelegation } from '../services/districtResolver';
import { sendPasswordResetCode, sendSignupCode } from '../services/emailProvider';
import { deleteUserData } from '../services/accounts';
import { verifyTurnstile } from '../services/turnstile';
import { rateLimit } from '../utils/rateLimit';
import { errSummary } from '../utils/safeError';
const authController = Router();

// Hash of a random throwaway password, same cost as real ones (encryptPassword),
// used so login timing doesn't reveal whether a username exists.
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 11);

// Per IP: 5 successful signups per hour; 20 failed logins per 15 minutes.
const signupLimit = rateLimit({ max: 5, windowMs: 60 * 60_000, message: 'too_many_signups', counts: (s) => s === 201 });
const loginLimit = rateLimit({ max: 20, windowMs: 15 * 60_000, message: 'too_many_logins', counts: (s) => s >= 400 && s < 500 });
// Per IP: 5 forgot-password requests per hour (every request counts: the answer is always 200).
const forgotLimit = rateLimit({ max: 5, windowMs: 60 * 60_000, message: 'too_many_requests', counts: (s) => s === 200 });
// Per IP: 20 failed code checks per 15 minutes (on top of 5 per signup); 10 resent codes per hour.
const verifyLimit = rateLimit({ max: 20, windowMs: 15 * 60_000, message: 'rate_limited', counts: (s) => s >= 400 && s < 500 });
// Per IP: 20 failed password-reset code checks per 15 minutes (separate from signup's).
const resetLimit = rateLimit({ max: 20, windowMs: 15 * 60_000, message: 'rate_limited', counts: (s) => s >= 400 && s < 500 });
const resendLimit = rateLimit({ max: 10, windowMs: 60 * 60_000, message: 'rate_limited', counts: (s) => s === 200 });

const CODE_TTL_MS = 15 * 60_000;
const MAX_ATTEMPTS = 5; // wrong codes per code sent
const MAX_SENDS = 6; // the first email plus 5 resends
const RESEND_GAP_MS = 60_000;
const MAX_PENDING_MS = 60 * 60_000; // resends never keep a pending signup past this

const newCode = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
// Keyed with the server secret and bound to what the code is for (a signup id, or "reset:<userId>"), so a
// leaked table doesn't give codes away (a bare hash of 6 digits is trivially reversed).
const hashCode = (scope: string, code: string) =>
	crypto.createHmac('sha256', process.env.JWT_SECRET as string).update(`${scope}:${code}`).digest('hex');
const sameHash = (a: string, b: string) => {
	const x = Buffer.from(a, 'hex');
	const y = Buffer.from(b, 'hex');
	return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const isUniqueViolation = (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
const usernameConflict = (res: import('express').Response, username: string) =>
	res.status(409).json({ message: `Username ${username} already exists. Pick another username` });

/** Delete expired pending signups (they hold address and email) and password resets. Run on a schedule from server.ts. */
export const purgeExpiredCodes = async () => {
	const where = { expiresAt: { lte: new Date() } };
	const [signups, resets] = await Promise.all([prisma.pendingSignup.deleteMany({ where }), prisma.passwordReset.deleteMany({ where })]);
	return { signups: signups.count, resets: resets.count };
};

/**
 * Signup is two steps, and no User exists until the email is confirmed:
 *  1. POST /auth/register runs every check, stores a PendingSignup and emails a 6-digit code.
 *  2. POST /auth/register/verify turns the pending row into a verified User and signs them in.
 * Pending rows hold address and email, so they expire after 15 minutes and are deleted on a schedule.
 */
authController.post('/auth/register', signupLimit, validateRequest(registerSchema), async (req, res) => {
	const { email, username, password, address, ageConfirmed, turnstileToken } = req.body;

	// Age gate (COPPA: 13+). Before the captcha, since a Turnstile token is single-use.
	if (ageConfirmed !== true) {
		return res.status(400).json({ message: 'age_required' });
	}
	// Captcha before any DB lookup, so bots can't probe which emails/usernames exist.
	if (!(await verifyTurnstile(turnstileToken, req.ip))) {
		return res.status(400).json({ message: 'captcha_failed' });
	}

	const existing = await prisma.user.findUnique({ where: { email } });
	if (existing) {
		return res.status(409).json({ message: 'Account with that email already exists in record' });
	}
	// A live pending signup holds its username, so two people can't race for one. The same email signing up
	// again replaces its own pending row (a retry, or a fixed typo in the username) below.
	const usernameTaken =
		(await prisma.user.findUnique({ where: { username }, select: { id: true } })) ||
		(await prisma.pendingSignup.findFirst({
			where: { username, email: { not: email }, expiresAt: { gt: new Date() } },
			select: { id: true },
		}));
	if (usernameTaken) return usernameConflict(res, username);

	// Server-side delegation resolution: Census district + our roster is the
	// single source of truth (the frontend pre-validates the address against
	// /location/verify, so an unresolved signup here means a transient Census
	// failure — the nightly reconcile worker retries those).
	const delegation = await resolveDelegation(address);
	const memberIds = delegation?.memberIds ?? [];
	const now = new Date();

	const id = crypto.randomBytes(16).toString('hex');
	const code = newCode();
	const data = {
		id,
		email,
		username,
		passwordHash: await encryptPassword(password),
		street: address.street,
		city: address.city,
		state: address.state,
		zipcode: address.zipcode,
		district: delegation?.resolution.district ?? null,
		derivedState: delegation?.resolution.state ?? null,
		delegationVerifiedAt: delegation ? now : null,
		verificationSource: delegation && memberIds.length > 0 ? 'census+roster' : 'unresolved',
		memberIds,
		attestedAt: now, // schema requires attest === true to reach here
		ageConfirmedAt: now, // ageConfirmed === true checked above
		codeHash: hashCode(id, code),
		lastSentAt: now,
		expiresAt: new Date(now.getTime() + CODE_TTL_MS),
	};
	try {
		await prisma.$transaction([
			// This email's earlier attempt, and any expired row still holding the username.
			prisma.pendingSignup.deleteMany({ where: { OR: [{ email }, { username, expiresAt: { lte: now } }] } }),
			prisma.pendingSignup.create({ data }),
		]);
	} catch (err) {
		if (isUniqueViolation(err)) return usernameConflict(res, username); // lost a race for the username
		throw err;
	}

	// The code is the only way in, so a failed send fails the signup (and leaves nothing behind).
	try {
		await sendSignupCode(email, code);
	} catch (err) {
		console.error('[register] signup code email failed:', errSummary(err));
		await prisma.pendingSignup.deleteMany({ where: { id } });
		return res.status(502).json({ message: 'email_failed' });
	}
	return res.status(201).json({ pendingId: id, expiresAt: data.expiresAt });
});

// POST /auth/register/verify { pendingId, code } → creates the verified User and signs them in.
authController.post('/auth/register/verify', verifyLimit, validateRequest(registerVerifySchema), async (req, res) => {
	const { pendingId, code, remember } = req.body as { pendingId: string; code: string; remember?: boolean };
	const now = new Date();
	// Use up an attempt before comparing, atomically, so parallel guesses can't exceed the limit.
	const reserved = await prisma.pendingSignup.updateMany({
		where: { id: pendingId, expiresAt: { gt: now }, attempts: { lt: MAX_ATTEMPTS } },
		data: { attempts: { increment: 1 } },
	});
	const pending = await prisma.pendingSignup.findUnique({ where: { id: pendingId } });
	if (!pending || pending.expiresAt <= now) return res.status(410).json({ message: 'expired' });
	if (!reserved.count) return res.status(429).json({ message: 'too_many_attempts' });

	if (!sameHash(hashCode(pendingId, code), pending.codeHash)) {
		const attemptsLeft = Math.max(0, MAX_ATTEMPTS - pending.attempts);
		if (!attemptsLeft) return res.status(429).json({ message: 'too_many_attempts' });
		return res.status(400).json({ message: 'invalid_code', attemptsLeft });
	}

	let user;
	try {
		user = await prisma.$transaction(async (tx) => {
			// Deleting first makes a double submit harmless: only one request gets the row.
			const { count } = await tx.pendingSignup.deleteMany({ where: { id: pendingId } });
			if (!count) return null;
			return tx.user.create({
				data: {
					email: pending.email,
					username: pending.username,
					passwordHash: pending.passwordHash,
					street: pending.street,
					city: pending.city,
					state: pending.state,
					zipcode: pending.zipcode,
					district: pending.district,
					derivedState: pending.derivedState,
					delegationVerifiedAt: pending.delegationVerifiedAt,
					verificationSource: pending.verificationSource,
					attestedAt: pending.attestedAt,
					ageConfirmedAt: pending.ageConfirmedAt,
					emailVerified: true, // they just proved they read this inbox
					members: { connect: pending.memberIds.map((id) => ({ id })) },
					// Open a rep-history span for each, so "My past reps" works later.
					repTerms: { create: pending.memberIds.map((memberId) => ({ memberId, startedAt: now })) },
				},
			});
		});
	} catch (err) {
		// Someone else's account took the email or username in the meantime.
		if (isUniqueViolation(err)) {
			await prisma.pendingSignup.deleteMany({ where: { id: pendingId } });
			return res.status(409).json({ message: 'account_exists' });
		}
		throw err;
	}
	if (!user) return res.status(410).json({ message: 'expired' });
	if (user.verificationSource === 'unresolved') {
		console.warn(`[register] Census resolution failed for user id=${user.id}; delegation deferred to reconcile`);
	}

	setSession(res, user, { remember: remember === true });
	return res.status(201).json({ userInfo: createUnsecuredInfo(user) });
});

// POST /auth/register/resend { pendingId } → a new code; at most one a minute and MAX_SENDS per signup.
authController.post('/auth/register/resend', resendLimit, validateRequest(registerResendSchema), async (req, res) => {
	const { pendingId } = req.body as { pendingId: string };
	const now = new Date();
	const pending = await prisma.pendingSignup.findUnique({
		where: { id: pendingId },
		select: { email: true, expiresAt: true, sends: true, lastSentAt: true, createdAt: true },
	});
	if (!pending || pending.expiresAt <= now) return res.status(410).json({ message: 'expired' });
	if (pending.sends >= MAX_SENDS) return res.status(429).json({ message: 'too_many_resends' });
	const waitMs = pending.lastSentAt.getTime() + RESEND_GAP_MS - now.getTime();
	if (waitMs > 0) return res.status(429).json({ message: 'resend_too_soon', retryAfter: Math.ceil(waitMs / 1000) });

	const code = newCode();
	// A fresh 15 minutes, but never past an hour from signup: the row holds address and email.
	const expiresAt = new Date(Math.min(now.getTime() + CODE_TTL_MS, pending.createdAt.getTime() + MAX_PENDING_MS));
	// Conditional on the values just read, so two parallel resends can't both pass the limits.
	const { count } = await prisma.pendingSignup.updateMany({
		where: { id: pendingId, sends: pending.sends, lastSentAt: pending.lastSentAt },
		data: { codeHash: hashCode(pendingId, code), attempts: 0, sends: { increment: 1 }, lastSentAt: now, expiresAt },
	});
	if (!count) return res.status(429).json({ message: 'resend_too_soon', retryAfter: Math.ceil(RESEND_GAP_MS / 1000) });

	try {
		await sendSignupCode(pending.email, code);
	} catch (err) {
		console.error('[register] signup code resend failed:', errSummary(err));
		return res.status(502).json({ message: 'email_failed' });
	}
	return res.status(200).json({ expiresAt, resendsLeft: MAX_SENDS - pending.sends - 1 });
});

/**
 * Password reset by emailed code. Neither endpoint reveals whether an email has an account:
 * forgot always answers 200 at once (the lookup and email happen after the response), and reset answers
 * invalid_code for a wrong code, no pending reset and an unknown email alike.
 */
// POST /auth/password/forgot { email } → 200 { ok: true }, always
authController.post('/auth/password/forgot', forgotLimit, validateRequest(passwordForgotSchema), async (req, res) => {
	res.status(200).json({ ok: true });
	const email = String(req.body.email);
	void startPasswordReset(email).catch((err) => console.error('[password] reset request failed:', errSummary(err)));
});

async function startPasswordReset(email: string) {
	const user = await prisma.user.findFirst({
		where: { email: { equals: email, mode: 'insensitive' }, emailVerified: true },
		select: { id: true, email: true, username: true, passwordReset: { select: { lastSentAt: true } } },
	});
	if (!user) return;
	const now = new Date();
	if (user.passwordReset && now.getTime() - user.passwordReset.lastSentAt.getTime() < RESEND_GAP_MS) return; // one a minute
	const code = newCode();
	const data = { codeHash: hashCode(`reset:${user.id}`, code), attempts: 0, lastSentAt: now, expiresAt: new Date(now.getTime() + CODE_TTL_MS) };
	await prisma.passwordReset.upsert({ where: { userId: user.id }, create: { userId: user.id, ...data }, update: data });
	await sendPasswordResetCode(user.email, user.username, code);
}

// POST /auth/password/reset { email, code, newPassword } → 200 { userInfo } and a fresh session; older sessions end.
authController.post('/auth/password/reset', resetLimit, validateRequest(passwordResetSchema), async (req, res) => {
	const { email, code, newPassword, remember } = req.body as { email: string; code: string; newPassword: string; remember?: boolean };
	const invalid = () => res.status(400).json({ message: 'invalid_code' });
	const now = new Date();
	const user = await prisma.user.findFirst({
		where: { email: { equals: email, mode: 'insensitive' }, emailVerified: true },
		select: { id: true },
	});
	if (!user) return invalid();
	// Use up an attempt before comparing, atomically, so parallel guesses can't exceed the limit.
	const reserved = await prisma.passwordReset.updateMany({
		where: { userId: user.id, expiresAt: { gt: now }, attempts: { lt: MAX_ATTEMPTS } },
		data: { attempts: { increment: 1 } },
	});
	const reset = await prisma.passwordReset.findUnique({ where: { userId: user.id } });
	if (!reset || reset.expiresAt <= now) return invalid();
	if (!reserved.count) return res.status(429).json({ message: 'too_many_attempts' });
	if (!sameHash(hashCode(`reset:${user.id}`, code), reset.codeHash)) {
		if (reset.attempts >= MAX_ATTEMPTS) return res.status(429).json({ message: 'too_many_attempts' });
		return invalid();
	}

	const passwordHash = await encryptPassword(newPassword);
	const updated = await prisma.$transaction(async (tx) => {
		// Deleting first makes a double submit harmless: only one request gets the row.
		const { count } = await tx.passwordReset.deleteMany({ where: { userId: user.id, codeHash: reset.codeHash } });
		if (!count) return null;
		// Bumping sessionVersion ends every session signed before now (authenticate checks it).
		return tx.user.update({ where: { id: user.id }, data: { passwordHash, sessionVersion: { increment: 1 } } });
	});
	if (!updated) return invalid();
	console.log(`[password] reset for user id=${updated.id}`); // id only

	setSession(res, updated, { remember: remember === true });
	return res.status(200).json({ userInfo: createUnsecuredInfo(updated) });
});

// The session rides in an httpOnly cookie — clearing it is the logout.
const clearSession = (res: import('express').Response) => res.clearCookie('token', { httpOnly: true, sameSite: 'lax' });

authController.get('/logout', async (_req, res) => {
	clearSession(res);
	res.status(200).json({ message: 'Logout successful' });
});

authController.post('/auth/login', loginLimit, validateRequest(loginSchema), async (req, res) => {
	const { username, password } = req.body;
	const user = await prisma.user.findUnique({
		where: { username },
	});
	// Same answer and roughly the same time whether or not the username exists:
	// unknown users are compared against a dummy hash of the same cost.
	const isPasswordValid = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH);
	if (!user || !isPasswordValid) {
		return res.status(401).json({ message: 'Invalid credentials' });
	}
	// Every account made since code-based signup is verified; this only catches older ones.
	if (!user.emailVerified) return res.status(403).json({ message: 'email_unverified' });

	// The JWT lives ONLY in an httpOnly cookie: the browser attaches it to API
	// calls automatically, and page scripts can never read it (XSS containment).
	setSession(res, user, { remember: req.body.remember === true });
	return res.status(200).json({ userInfo: createUnsecuredInfo(user) });
});

// GET /me → 200 { userInfo } while the session is valid, else 401. The frontend checks it once on load and signs
// out locally on a 401; authenticate also renews a "keep me signed in" cookie here.
authController.get('/me', authenticate, (req, res) => {
	res.set('Cache-Control', 'no-store');
	const { id, username, emailVerified } = req.user!;
	return res.status(200).json({ userInfo: { id, username, emailVerified } }); // createUnsecuredInfo's shape
});

/**
 * Permanently delete the caller's account and everything tied to it, in one
 * transaction (deleteUserData): votes, comments (deleted, not anonymized), contact
 * messages, rep history, the delegation link, follows, topics, then the User row.
 * Public totals are computed live, so they shrink immediately.
 * Password-confirmed; a wrong password counts toward the failed-login limit.
 */
authController.delete('/account', loginLimit, authenticate, async (req, res) => {
	const userId = req.user!.id;
	const password = typeof req.body?.password === 'string' ? req.body.password : '';
	const user = await prisma.user.findUnique({ where: { id: userId }, select: { passwordHash: true } });
	if (!user || !password || !(await bcrypt.compare(password, user.passwordHash))) {
		return res.status(401).json({ message: 'invalid_password' });
	}

	await deleteUserData(userId);
	console.log(`[account] deleted user id=${userId}`); // id only: no username/email

	clearSession(res);
	return res.status(200).json({ deleted: true });
});

export { authController };
