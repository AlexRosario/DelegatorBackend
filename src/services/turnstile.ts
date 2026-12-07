import { errSummary } from '../utils/safeError';

/**
 * Cloudflare Turnstile check for signups. With TURNSTILE_SECRET_KEY set, a valid
 * token is required. Without it the check is skipped (warned once at startup), so
 * signups keep working until the Cloudflare widget exists.
 */
const SECRET = process.env.TURNSTILE_SECRET_KEY;

if (!SECRET) {
	console.warn('[turnstile] TURNSTILE_SECRET_KEY is not set: signup captcha check is DISABLED');
}

export async function verifyTurnstile(token: string | undefined, remoteip: string | undefined): Promise<boolean> {
	if (!SECRET) return true;
	if (!token) {
		console.warn('[turnstile] no token in signup request (widget likely failed client-side)');
		return false;
	}
	try {
		const body = new URLSearchParams({ secret: SECRET, response: token });
		if (remoteip) body.set('remoteip', remoteip);
		const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body });
		if (!res.ok) {
			console.warn(`[turnstile] siteverify returned HTTP ${res.status}`);
			return false;
		}
		const data = (await res.json()) as { success?: boolean; 'error-codes'?: string[] };
		if (!data.success) console.warn('[turnstile] rejected:', data['error-codes']?.join(',') ?? 'unknown');
		return data.success === true;
	} catch (err) {
		console.error('[turnstile] siteverify unreachable:', errSummary(err));
		return false; // fail closed: a captcha we can't check is a captcha that didn't pass
	}
}
