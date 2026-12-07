/**
 * Transactional email with a pluggable provider:
 *  - RESEND_API_KEY set → sends via Resend (also set EMAIL_FROM, e.g. "Delegator <noreply@yourdomain>")
 *  - otherwise, outside production → logs the message to the server console (dev mode)
 *  - otherwise, in production → throws: never silently skip sending, and never
 *    write the link (a usable token) to production logs
 *
 * APP_ORIGIN is the base for links in emails (defaults to the local backend).
 */

const APP_ORIGIN = process.env.APP_ORIGIN ?? 'http://localhost:8080';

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

export async function sendVerificationEmail(to: string, token: string): Promise<void> {
	const link = `${APP_ORIGIN}/auth/verify-email?token=${token}`;
	await send(
		to,
		'Verify your email for Delegator',
		`<p>Confirm your email to activate your Delegator account:</p><p><a href="${link}">${link}</a></p>` +
			`<p>If you didn't create this account, ignore this message.</p>`
	);
}
