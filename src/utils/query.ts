/**
 * Express parses ?a=1&a=2 as ['1', '2'] and ?a[b]=1 as an object. Routes read
 * query params through these so a repeated param means its first value and a
 * malformed number is a 400, never a NaN reaching Prisma (a 500).
 */
export function firstQuery(v: unknown): string | undefined {
	if (typeof v === 'string') return v;
	if (Array.isArray(v) && typeof v[0] === 'string') return v[0];
	return undefined;
}

/** Integer query param: `def` when absent, null when present but not an integer in [min, max]. */
export function intQuery(v: unknown, opts: { def: number; min: number; max?: number }): number | null {
	if (v === undefined) return opts.def;
	const raw = firstQuery(v)?.trim();
	if (raw === undefined) return null; // ?a[b]=1
	if (raw === '') return opts.def;
	if (!/^-?\d+$/.test(raw)) return null;
	const n = Number(raw);
	return n >= opts.min && (opts.max === undefined || n <= opts.max) ? n : null;
}
