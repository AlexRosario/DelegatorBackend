import { Router } from 'express';
import 'express-async-errors';
import crypto from 'crypto';
import { loginSchema, registerSchema } from '../zodSchema';
import { encryptPassword } from '../utils/auth-utils';
import { validateRequest } from 'zod-express-middleware';
import bcrypt from 'bcrypt';
import { authenticate, generateAccessToken, createUnsecuredInfo, SESSION_COOKIE_OPTIONS } from '../utils/auth-utils';
import prisma from '../../prisma/prisma';
import { resolveDelegation } from '../services/districtResolver';
import { sendVerificationEmail } from '../services/emailProvider';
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

	const existingUsername = await prisma.user.findUnique({
		where: { username },
	});
	if (existingUsername) {
		return res.status(409).json({
			message: `Username ${username} already exists. Pick another username`,
		});
	}

	// Server-side delegation resolution: Census district + our roster is the
	// single source of truth (the frontend pre-validates the address against
	// /location/verify, so an unresolved signup here means a transient Census
	// failure — the nightly reconcile worker retries those).
	const delegation = await resolveDelegation(address);
	const memberIds = delegation?.memberIds ?? [];
	const verificationSource = delegation && memberIds.length > 0 ? 'census+roster' : 'unresolved';

	const emailVerifyToken = crypto.randomBytes(32).toString('hex');

	const newUser = await prisma.user.create({
		data: {
			email,
			username,
			passwordHash: await encryptPassword(password),
			street: address.street,
			city: address.city,
			state: address.state,
			zipcode: address.zipcode,
			district: delegation?.resolution.district ?? null,
			derivedState: delegation?.resolution.state ?? null,
			delegationVerifiedAt: delegation ? new Date() : null,
			verificationSource,
			attestedAt: new Date(), // schema requires attest === true to reach here
			ageConfirmedAt: new Date(), // ageConfirmed === true checked above
			emailVerifyToken,
			members: {
				connect: memberIds.map((id: string) => ({ id })),
			},
			// Open a rep-history span for each, so "My past reps" works later.
			repTerms: {
				create: memberIds.map((memberId: string) => ({ memberId, startedAt: new Date() })),
			},
		},
	});
	if (!newUser) {
		return res.status(500).json({ message: 'User creation failed' });
	}
	if (verificationSource === 'unresolved') {
		console.warn(`[register] Census resolution failed for user id=${newUser.id}; delegation deferred to reconcile`);
	}

	// Fire-and-forget: a failed email must not fail the signup.
	sendVerificationEmail(email, emailVerifyToken).catch((err) =>
		console.error('Verification email failed:', errSummary(err))
	);

	return res.status(201).json({
		message: 'User created successfully',
		userId: newUser.id,
		district: delegation?.resolution.district ?? null,
		state: delegation?.resolution.state ?? null,
		matchedAddress: delegation?.resolution.matchedAddress ?? null,
		verificationSource,
	});
});

// Email verification link target (from the signup email).
authController.get('/auth/verify-email', async (req, res) => {
	const token = String(req.query.token ?? '');
	if (!token) return res.status(400).send('Missing token');

	const user = await prisma.user.findFirst({ where: { emailVerifyToken: token } });
	if (!user) return res.status(400).send('Invalid or already-used verification link');

	await prisma.user.update({
		where: { id: user.id },
		data: { emailVerified: true, emailVerifyToken: null },
	});
	return res.send('Email verified — you can close this tab and return to Delegator.');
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

	const userInfo = createUnsecuredInfo(user);
	const token = generateAccessToken(user);

	// The JWT lives ONLY in an httpOnly cookie: the browser attaches it to API
	// calls automatically, and page scripts can never read it (XSS containment).
	res.cookie('token', token, SESSION_COOKIE_OPTIONS);
	return res.status(200).json({ userInfo });
});

/**
 * Permanently delete the caller's account and everything tied to it, in one
 * transaction: votes, comments (deleted, not anonymized), contact messages, rep
 * history, the delegation link, then the User row (which holds the email-verify
 * token). Public totals are computed live, so they shrink immediately.
 * Password-confirmed; a wrong password counts toward the failed-login limit.
 */
authController.delete('/account', loginLimit, authenticate, async (req, res) => {
	const userId = req.user!.id;
	const password = typeof req.body?.password === 'string' ? req.body.password : '';
	const user = await prisma.user.findUnique({ where: { id: userId }, select: { passwordHash: true } });
	if (!user || !password || !(await bcrypt.compare(password, user.passwordHash))) {
		return res.status(401).json({ message: 'invalid_password' });
	}

	await prisma.$transaction([
		prisma.vote.deleteMany({ where: { userId } }),
		prisma.billComment.deleteMany({ where: { userId } }),
		prisma.contactMessage.deleteMany({ where: { userId } }),
		prisma.userRepTerm.deleteMany({ where: { userId } }), // also cascades; explicit for clarity
		prisma.user.update({ where: { id: userId }, data: { members: { set: [] } } }), // implicit m2m join rows
		prisma.user.delete({ where: { id: userId } }),
	]);
	console.log(`[account] deleted user id=${userId}`); // id only: no username/email

	clearSession(res);
	return res.status(200).json({ deleted: true });
});

export { authController };
