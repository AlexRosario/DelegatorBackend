/**
 * The Congress that What's Moving ranks. Same env var and default as the daily
 * bill ingest (src/workers/dailyBillIngest.ts), so both switch together.
 * A Congress runs Jan 3 of an odd year to Jan 3 two years later.
 */
export const CURRENT_CONGRESS = Number(process.env.CURRENT_CONGRESS ?? 119);

/** Jan 3 (noon ET ≈ 17:00 UTC) of the Congress's first year. */
export function congressStart(congress = CURRENT_CONGRESS): Date {
	return new Date(Date.UTC(1789 + 2 * (congress - 1), 0, 3, 17));
}

/** Session (1 or 2) of `congress` a date falls in. Roll-call numbers restart each session. */
export function sessionOf(congress: number, date: Date): number {
	return date.getUTCFullYear() - congressStart(congress).getUTCFullYear() >= 1 ? 2 : 1;
}
