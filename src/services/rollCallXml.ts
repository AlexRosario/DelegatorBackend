import * as cheerio from 'cheerio';
import prisma from '../../prisma/prisma';

/**
 * Roll-call XML from clerk.house.gov / senate.gov, fetched upstream at most once
 * per URL (a published roll call never changes) and kept in RollCallXmlCache.
 * Shared by the /api/roll-call proxy and the RollCallVote sync worker.
 */

export const ROLL_CALL_HOSTS = ['clerk.house.gov', 'www.senate.gov', 'senate.gov'];

export type RollCallXmlResult =
	| { ok: true; xml: string; cache: 'hit' | 'miss' }
	| { ok: false; status: number; statusText: string };

export function isAllowedRollCallUrl(target: string): boolean {
	try {
		return ROLL_CALL_HOSTS.includes(new URL(target).hostname);
	} catch {
		return false;
	}
}

const looksLikeVoteXml = (xml: string) => xml.trimStart().startsWith('<?xml') || /<(rollcall-vote|roll_call_vote)\b/.test(xml);

/** Caller must have checked isAllowedRollCallUrl. Errors (incl. "not posted yet" 404s) are never cached. */
export async function getRollCallXml(target: string): Promise<RollCallXmlResult> {
	const cached = await prisma.rollCallXmlCache.findUnique({ where: { url: target } });
	if (cached) return { ok: true, xml: cached.xml, cache: 'hit' };

	const response = await fetch(target, { headers: { 'User-Agent': 'Mozilla/5.0 (DelegatorBackend)' } });
	if (!response.ok) return { ok: false, status: response.status, statusText: response.statusText };
	const xml = await response.text();
	// Only cache real vote XML — not an HTML error/maintenance page served with 200.
	if (looksLikeVoteXml(xml)) {
		await prisma.rollCallXmlCache
			.upsert({ where: { url: target }, create: { url: target, xml }, update: {} })
			.catch(() => console.error('roll-call cache write failed')); // serving beats caching
	}
	return { ok: true, xml, cache: 'miss' };
}

export type ParsedMemberVote = {
	vote: 'Yea' | 'Nay' | 'Present' | 'Not Voting';
	party: string;
	state: string; // two-letter code
	bioguideId?: string; // House XML only
	lastName?: string; // Senate XML (no bioguide id there; LIS ids instead)
	lisId?: string; // Senate XML: the Senate's own member id, logged when a senator can't be matched
};

function normalizeVote(v: string): ParsedMemberVote['vote'] | null {
	const t = v.trim().toLowerCase();
	if (t === 'yea' || t === 'aye' || t === 'yes') return 'Yea';
	if (t === 'nay' || t === 'no') return 'Nay';
	if (t === 'present') return 'Present';
	if (t === 'not voting') return 'Not Voting';
	return null; // e.g. Speaker-election names, "Guilty" — not a yes/no roll call
}

/** Member votes from House (`rollcall-vote`) or Senate (`roll_call_vote`) XML. */
export function parseRollCallXml(xml: string): { chamber: 'House' | 'Senate'; votes: ParsedMemberVote[] } | null {
	const $ = cheerio.load(xml, { xmlMode: true });
	if ($('rollcall-vote').length) {
		const votes: ParsedMemberVote[] = [];
		$('recorded-vote').each((_, el) => {
			const leg = $(el).find('legislator');
			const vote = normalizeVote($(el).find('vote').text());
			const bioguideId = leg.attr('name-id');
			if (vote && bioguideId) votes.push({ vote, bioguideId, party: leg.attr('party') ?? '', state: leg.attr('state') ?? '' });
		});
		return { chamber: 'House', votes };
	}
	if ($('roll_call_vote').length) {
		const votes: ParsedMemberVote[] = [];
		$('members > member').each((_, el) => {
			const m = $(el);
			const vote = normalizeVote(m.find('vote_cast').text());
			const lastName = m.find('last_name').text().trim();
			if (vote && lastName)
				votes.push({ vote, lastName, lisId: m.find('lis_member_id').text().trim() || undefined, party: m.find('party').text().trim(), state: m.find('state').text().trim() });
		});
		return { chamber: 'Senate', votes };
	}
	return null;
}
