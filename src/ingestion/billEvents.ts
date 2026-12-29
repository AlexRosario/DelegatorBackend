import type { BillEventType, Prisma } from '@prisma/client';

/**
 * Bill milestones ("What's Moving") derived from the congress.gov action history.
 *
 * Only the Library of Congress summary actions are used: they carry a fixed
 * prefix ("Passed/agreed to in House: …") and appear once per milestone, unlike
 * free-text floor actions ("Motion to … agreed to in Senate" is NOT a passage).
 * Dates are the action date at UTC midnight, so the same milestone listed twice
 * (LOC + chamber source) collapses on the (billId, type, date) unique.
 */

type ActionJson = { text?: string; actionDate?: string };

export type ExtractedEvent = {
	type: BillEventType;
	date: Date;
	detail: { text: string; chamber?: 'House' | 'Senate'; tally?: [number, number]; method?: 'recorded' | 'voice' | 'unanimous' };
};

const RULES: [BillEventType, RegExp, ('House' | 'Senate')?][] = [
	// Both congress.gov wordings: "Passed/agreed to in House: …" and "Passed House: …". A veto override
	// ("Passed House over veto") is not a passage milestone, as before.
	['passedHouse', /^Passed(?:\/agreed to in)? House\b(?! over veto)/, 'House'],
	['passedSenate', /^Passed(?:\/agreed to in)? Senate\b(?! over veto)/, 'Senate'],
	['toPresident', /^Presented to President\b/],
	['signed', /^(Signed by President|Became (Public|Private) Law)\b/],
	['vetoed', /^Vetoed by President\b/],
	// House: "Reported (Amended) by the Committee on …"; Senate: "Committee on X. Reported by Senator …".
	// Never "Ordered to be Reported" (a markup vote, not the filed report).
	['reported', /(^|\. )Reported (\(Amended\) )?by /],
];

// Simple resolutions only ever pass one chamber.
const ONE_CHAMBER = new Set(['hres', 'sres']);

/** "62 - 33" style tally from the action text (spaces required: "119-123" is a report number). */
export function parseTally(text: string): [number, number] | undefined {
	const m = text.match(/(\d{1,3})\s+-\s+(\d{1,3})\b/);
	return m ? [Number(m[1]), Number(m[2])] : undefined;
}

function method(text: string): ExtractedEvent['detail']['method'] {
	if (/voice vote/i.test(text)) return 'voice';
	if (/unanimous consent|without objection/i.test(text)) return 'unanimous';
	if (parseTally(text)) return 'recorded';
	return undefined;
}

const utcDay = (d: string) => {
	const date = new Date(`${d.slice(0, 10)}T00:00:00Z`);
	return Number.isNaN(date.getTime()) ? null : date;
};

export function extractBillEvents(actions: unknown, billType: string): ExtractedEvent[] {
	if (!Array.isArray(actions)) return [];
	const byKey = new Map<string, ExtractedEvent>();
	for (const a of actions as ActionJson[]) {
		const text = String(a?.text ?? '').trim();
		const date = a?.actionDate ? utcDay(a.actionDate) : null;
		if (!text || !date) continue;
		for (const [type, re, chamber] of RULES) {
			if (!re.test(text)) continue;
			const key = `${type}|${date.toISOString()}`;
			const prev = byKey.get(key);
			const detail: ExtractedEvent['detail'] = { text, chamber, tally: parseTally(text), method: method(text) };
			// Keep the most informative duplicate (one with a tally).
			if (!prev || (!prev.detail.tally && detail.tally)) byKey.set(key, { type, date, detail });
		}
	}
	const events = [...byKey.values()];

	// passedBoth: the day the second chamber passed it (bills / joint / concurrent resolutions only).
	if (!ONE_CHAMBER.has(billType.toLowerCase())) {
		const first = (t: BillEventType) =>
			events.filter((e) => e.type === t).sort((x, y) => x.date.getTime() - y.date.getTime())[0];
		const h = first('passedHouse');
		const s = first('passedSenate');
		if (h && s) {
			const second = h.date >= s.date ? h : s;
			events.push({ type: 'passedBoth', date: second.date, detail: { ...second.detail } });
		}
	}
	return events;
}

/** Idempotent: inserts events not already stored (unique on billId+type+date). */
export async function upsertBillEvents(
	tx: Prisma.TransactionClient | { billEvent: Prisma.BillEventDelegate },
	billId: string,
	billType: string,
	actions: unknown,
	since?: Date
) {
	const events = extractBillEvents(actions, billType).filter((e) => !since || e.date >= since);
	if (!events.length) return 0;
	const { count } = await tx.billEvent.createMany({
		data: events.map((e) => ({ billId, type: e.type, date: e.date, detail: e.detail })),
		skipDuplicates: true,
	});
	return count;
}
