/**
 * A log-safe one-line summary of an error. Raw error objects can carry user data:
 * Prisma validation errors print the full query arguments (addresses, votes,
 * emails), and fetch errors embed the request URL (an address or ZIP in a query
 * string). So never log `err` itself; log `errSummary(err)`.
 *
 * Kept: error name, Prisma error code + model/target fields, system/HTTP codes,
 * and a redacted message for non-Prisma errors, plus a few stack frames (file
 * paths only) for debugging.
 */
/** errSummary without stack frames: short enough for a status column or a one-line run summary. */
export const errBrief = (err: unknown) => errSummary(err).split(' | ')[0];

export function errSummary(err: unknown): string {
	if (!(err instanceof Error)) return `non-Error thrown (${typeof err})`;
	const e = err as Error & { code?: unknown; meta?: Record<string, unknown>; status?: unknown; cause?: unknown };
	const parts: string[] = [e.name];

	if (e.name.startsWith('PrismaClient')) {
		// Prisma messages echo query arguments: use structured fields only.
		if (e.code) parts.push(String(e.code));
		const model = e.meta?.modelName;
		const target = e.meta?.target;
		if (model) parts.push(`model=${String(model)}`);
		if (target) parts.push(`target=${Array.isArray(target) ? target.join(',') : String(target)}`);
	} else {
		parts[0] = `${e.name}: ${redact(e.message)}`;
		if (e.code) parts.push(`code=${String(e.code)}`);
		if (e.status) parts.push(`status=${String(e.status)}`);
		const causeCode = (e.cause as { code?: unknown } | undefined)?.code;
		if (causeCode) parts.push(`cause=${String(causeCode)}`);
	}

	const frames = (e.stack ?? '')
		.split('\n')
		.filter((l) => l.trim().startsWith('at '))
		.slice(0, 3)
		.map((l) => l.trim());
	return parts.join(' ') + (frames.length ? ` | ${frames.join(' | ')}` : '');
}

/** Strip query strings from URLs, mask email addresses, cap the length. */
export function redact(s: string): string {
	return s
		.replace(/(https?:\/\/[^\s?#"']+)[?#][^\s"']*/g, '$1?[redacted]')
		.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]')
		.slice(0, 300);
}
