import * as cheerio from 'cheerio';
import prisma from '../../prisma/prisma';
import { errSummary } from '../utils/safeError';

/**
 * Full bill text (public domain, from govinfo), saved per text version in BillText so it's downloaded once.
 * Fetched on first need, never in bulk: when someone opens the text (GET /bills/:id/text) or an AI summary is
 * generated. Sizes for the 119th (Dec 2026 sample): median ~6 KB, mean ~10 KB, NDAA and omnibus bills 2–6 MB.
 * Every fetched version is kept (older versions stay for a future "what changed" view; nothing deletes them).
 */

/** "…/BILLS-119hr1234ih.htm" → { pkg: "BILLS-119hr1234ih", version: "ih" }. */
export function parseTextVersionUrl(url: string | null | undefined) {
	const m = url?.match(/(BILLS-\d+[a-z]+\d+([a-z]+))\.htm$/i);
	return m ? { pkg: m[1], version: m[2].toLowerCase() } : null;
}

const looksLikeBillText = (t: string) => /CONGRESS|SECTION 1\.|SEC\. |IN THE (HOUSE|SENATE)|RESOLUTION|A BILL/.test(t);

async function fetchPre(url: string): Promise<string | null> {
	try {
		const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (DelegatorBackend)' } });
		if (!res.ok) return null;
		const text = cheerio.load(await res.text())('pre').text().trim();
		return text && looksLikeBillText(text) ? text : null;
	} catch {
		return null;
	}
}

/** Download full bill text: govinfo first (cleanest), then the stored congress.gov URL. No DB access. */
export async function fetchBillText(textVersionUrl: string | null) {
	const parsed = parseTextVersionUrl(textVersionUrl);
	if (!textVersionUrl || !parsed) return null;
	const govinfo = `https://www.govinfo.gov/content/pkg/${parsed.pkg}/html/${parsed.pkg}.htm`;
	const fromGovinfo = await fetchPre(govinfo);
	const text = fromGovinfo ?? (await fetchPre(textVersionUrl));
	return text ? { text, version: parsed.version, source: fromGovinfo ? govinfo : textVersionUrl } : null;
}

export type SavedText = { version: string; text: string; fetchedAt: Date };

// Concurrent first requests for one version share one download; a version with no usable text isn't retried
// for an hour, so repeated opens of a text-less bill (e.g. "providing for consideration" resolutions) cost nothing.
const inFlight = new Map<string, Promise<SavedText | null>>();
const noText = new Map<string, number>();
const NO_TEXT_MS = 60 * 60_000;

/**
 * The bill's current-version text: the saved copy if there is one, else download and save it.
 * null when the bill has no text version or no usable text.
 */
export function getBillText(bill: { id: string; textVersionUrl: string | null }): Promise<SavedText | null> {
	const version = parseTextVersionUrl(bill.textVersionUrl)?.version;
	if (!version) return Promise.resolve(null);
	const key = `${bill.id}|${version}`;
	const pending = inFlight.get(key);
	if (pending) return pending;
	if ((noText.get(key) ?? 0) > Date.now()) return Promise.resolve(null);

	const job = (async () => {
		const saved = await prisma.billText.findUnique({
			where: { billId_version: { billId: bill.id, version } },
			select: { version: true, text: true, fetchedAt: true },
		});
		if (saved) return saved;
		const fetched = await fetchBillText(bill.textVersionUrl);
		if (!fetched) {
			if (noText.size > 5000) noText.clear(); // bound memory
			noText.set(key, Date.now() + NO_TEXT_MS);
			return null;
		}
		const data = { billId: bill.id, version, text: fetched.text, bytes: Buffer.byteLength(fetched.text), source: fetched.source };
		// Saving is best-effort: a failed write still returns the text (it's re-downloaded next time).
		const row = await prisma.billText
			.upsert({ where: { billId_version: { billId: bill.id, version } }, create: data, update: {}, select: { version: true, text: true, fetchedAt: true } })
			.catch((err) => {
				console.warn(`[bill-text] save failed for ${bill.id}:`, errSummary(err));
				return { version, text: fetched.text, fetchedAt: new Date() };
			});
		return row;
	})();
	inFlight.set(key, job);
	job.finally(() => inFlight.delete(key)).catch(() => {});
	return job;
}
