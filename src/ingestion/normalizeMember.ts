// Maps a congress.gov /member detail object → our Member roster fields.
// Distinct from normalizeSponsor.ts, which handles the bill-sponsor shape.

function termList(terms: any): any[] {
	return Array.isArray(terms) ? terms : terms?.item ?? [];
}

/** Most recent term wins (senators/representatives can have many). */
function latestTerm(terms: any): any {
	return [...termList(terms)].sort((a, b) => (a.startYear ?? 0) - (b.startYear ?? 0)).pop() ?? {};
}

function normalizeChamber(chamber?: string): string | null {
	if (!chamber) return null;
	if (/senate/i.test(chamber)) return 'Senate';
	if (/house/i.test(chamber)) return 'House';
	return chamber;
}

/** Canonical single-letter party code (D/R/I) — stable regardless of source wording. */
function toPartyCode(raw?: string): string {
	if (!raw) return '';
	const v = raw.trim().toLowerCase();
	if (v === 'd' || v.startsWith('democrat')) return 'D'; // Democrat / Democratic
	if (v === 'r' || v.startsWith('republican')) return 'R';
	if (v === 'i' || v.startsWith('independent')) return 'I';
	return raw.trim().charAt(0).toUpperCase();
}

/** Current party from partyHistory (prefer abbreviation; fallback to flat partyName). */
function latestParty(member: any): string {
	const hist = member.partyHistory;
	if (Array.isArray(hist) && hist.length) {
		const latest = [...hist].sort((a, b) => (a.startYear ?? 0) - (b.startYear ?? 0)).pop();
		return toPartyCode(latest?.partyAbbreviation ?? latest?.partyName);
	}
	return toPartyCode(member.partyName ?? member.partyAbbreviation);
}

function composeOfficeAddress(addr: any): string | null {
	if (!addr) return null;
	const parts = [addr.officeAddress, addr.city, addr.district, addr.zipCode].filter(Boolean);
	return parts.length ? parts.join(', ') : null;
}

export type ChamberTerm = {
	chamber: 'House' | 'Senate';
	startYear: number;
	endYear: number | null; // null: still serving
	startCongress: number;
	endCongress: number;
};

/**
 * congress.gov lists one term per Congress; merge consecutive Congresses in the same chamber into one span
 * (district or state changes don't break service). Year precision only: congress.gov gives no exact dates,
 * so a mid-term entrant (special election) starts in their swearing-in year, not on a day.
 */
export function chamberTerms(terms: any): ChamberTerm[] {
	const list = termList(terms)
		.map((t) => ({ ...t, chamber: normalizeChamber(t.chamber) }))
		.filter((t) => (t.chamber === 'House' || t.chamber === 'Senate') && typeof t.congress === 'number' && typeof t.startYear === 'number')
		.sort((a, b) => a.congress - b.congress || a.startYear - b.startYear);
	const spans: ChamberTerm[] = [];
	for (const t of list) {
		// Same chamber, next (or same) Congress → still one span. A chamber switch starts a new one.
		const last = spans[spans.length - 1];
		if (last && last.chamber === t.chamber && t.congress <= last.endCongress + 1) {
			last.endCongress = Math.max(last.endCongress, t.congress);
			last.endYear = t.endYear ?? null;
			continue;
		}
		spans.push({ chamber: t.chamber, startYear: t.startYear, endYear: t.endYear ?? null, startCongress: t.congress, endCongress: t.congress });
	}
	return spans;
}

export function normalizeMember(member: any) {
	const term = latestTerm(member.terms);
	const name =
		member.directOrderName ??
		[member.firstName, member.lastName].filter(Boolean).join(' ') ??
		member.invertedOrderName ??
		'Unknown';

	return {
		id: member.bioguideId,
		name,
		firstName: member.firstName ?? null,
		lastName: member.lastName ?? null,
		party: latestParty(member),
		state: member.state ?? term.stateName ?? '',
		district: member.district ?? term.district ?? null,
		chamber: normalizeChamber(term.chamber),
		phone: member.addressInformation?.phoneNumber ?? '',
		officeAddress: composeOfficeAddress(member.addressInformation),
		photoURL: member.depiction?.imageUrl ?? '',
		url: member.officialWebsiteUrl ?? '',
		chamberTerms: chamberTerms(member.terms),
	};
}
