/**
 * Transactional email with a pluggable provider:
 *  - RESEND_API_KEY set → sends via Resend (also set EMAIL_FROM, e.g. "Delegator <noreply@yourdomain>")
 *  - otherwise, outside production → logs the message to the server console (dev mode)
 *  - otherwise, in production → throws: never silently skip sending, and never
 *    write a code to production logs
 */

// Either marker counts: Railway always sets RAILWAY_ENVIRONMENT_NAME; NODE_ENV may not be set there.
const IS_PRODUCTION = process.env.NODE_ENV === 'production' || process.env.RAILWAY_ENVIRONMENT_NAME === 'production';

async function send(to: string, subject: string, html: string): Promise<void> {
	const apiKey = process.env.RESEND_API_KEY;
	if (!apiKey) {
		if (IS_PRODUCTION) throw new Error('RESEND_API_KEY is not set in production; email not sent'); // no recipient/link in the message
		console.log(`\n[email:dev] To: ${to}\n[email:dev] Subject: ${subject}\n[email:dev] ${html}\n`);
		return;
	}

	const res = await fetch('https://api.resend.com/emails', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
		body: JSON.stringify({
			from: process.env.EMAIL_FROM ?? 'Delegator <onboarding@resend.dev>',
			to: [to],
			subject,
			html,
		}),
	});
	if (!res.ok) {
		// Resend's error body can echo the recipient address: keep only its error name.
		const name = await res
			.json()
			.then((b: { name?: string }) => b?.name ?? 'unknown')
			.catch(() => 'unparseable');
		throw new Error(`Email send failed (${res.status} ${name})`);
	}
}

/** The 6-digit signup code. Code only, no link: the person types it into the signup screen. */
export async function sendSignupCode(to: string, code: string): Promise<void> {
	await send(
		to,
		'Your Delegator verification code',
		`<p>Your Delegator verification code is:</p><p style="font-size:24px;font-weight:bold;letter-spacing:4px">${code}</p>` +
			`<p>It expires in 15 minutes. If you didn't try to sign up for Delegator, ignore this message; no account is created without this code.</p>`
	);
}

/** Password reset code, plus their username (people forget that too). No link. */
export async function sendPasswordResetCode(to: string, username: string, code: string): Promise<void> {
	const name = username.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
	await send(
		to,
		'Your Delegator password reset code',
		`<p>Your Delegator password reset code is:</p><p style="font-size:24px;font-weight:bold;letter-spacing:4px">${code}</p>` +
			`<p>It expires in 15 minutes. Your username is <strong>${name}</strong>.</p>` +
			`<p>If you didn't ask to reset your password, ignore this email. Your password hasn't changed.</p>`
	);
}
