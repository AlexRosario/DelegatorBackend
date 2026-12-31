import { z } from 'zod';
export const loginSchema = {
	body: z.object({
		username: z.string().min(3),
		password: z.string().min(6),
		remember: z.boolean().optional(), // "Keep me signed in"
	}),
};
// Shared by registration and password reset, so the rules (and their messages) never differ.
const passwordRule = z.string().min(8);
export const registerSchema = {
	body: z
		.object({
			username: z.string().min(3),
			email: z.string().email(),
			password: passwordRule,
			address: z
				.object({
					street: z.string().min(1),
					city: z.string().min(1),
					state: z.string().min(1),
					zipcode: z.string().regex(/^\d{5}(-\d{4})?$/, {
						message: 'Invalid US zipcode format',
					}),
				})
				.required(),
			// Constituent self-attestation is required (CWC anti-astroturf posture).
			attest: z.literal(true, {
				error: 'You must attest that you reside at this address',
			}),
			// Checked in the handler (not here) so the client gets stable error codes:
			// missing/false → 400 age_required; bad captcha → 400 captcha_failed.
			ageConfirmed: z.boolean().optional(),
			turnstileToken: z.string().optional(),
		}),
	// (No outer .required(): it would turn the optional fields above into required ones.)
};

export const voteSchema = z.object({
	billId: z.string(),
	vote: z.enum(['Yes', 'No']),
	date: z.preprocess((val) => new Date(val as string), z.instanceof(Date)),
});

export const commentSchema = z.object({
	body: z.string().trim().min(1).max(2000),
});

export const memberVoteSchema = z.object({
	bioguideId: z.string(),
	billId: z.string(),
	vote: z.enum(['Yea', 'Nay', 'Present', 'Not Voting']),
	date: z.preprocess((val) => new Date(val as string), z.instanceof(Date)),
});

// Signup codes: pendingId is 32 hex chars (16 random bytes); the code is 6 digits.
const pendingId = z.string().regex(/^[0-9a-f]{32}$/);
export const registerVerifySchema = { body: z.object({ pendingId, code: z.string().regex(/^\d{6}$/), remember: z.boolean().optional() }) };
export const registerResendSchema = { body: z.object({ pendingId }) };

export const passwordForgotSchema = { body: z.object({ email: z.string().email() }) };
export const passwordResetSchema = {
	body: z.object({ email: z.string().email(), code: z.string().regex(/^\d{6}$/), newPassword: passwordRule, remember: z.boolean().optional() }),
};

// Dashboard cards (prefs.router). Subject bounds match services/subjectSearch (SUBJECT_MIN/MAX).
export const dashboardCardSchema = z.object({
	kind: z.enum(['subject', 'policyArea']),
	query: z.string().trim().min(2).max(60),
	label: z.string().trim().min(1).max(60),
});
export const cardOrderSchema = z.object({
	ids: z.array(z.number().int().positive()).max(100),
});
