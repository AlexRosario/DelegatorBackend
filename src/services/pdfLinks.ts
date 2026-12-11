/**
 * Which TV broadcast a GDELT report cites for a sentence. The reports put a Visual Explorer link
 * (visualexplorer.gdeltproject.org/tvv?id=<Internet Archive show ID>) over a phrase of the cited text; our text
 * extraction drops those links, so here we read words with their link annotations, in reading order.
 *
 * Accuracy over coverage: a quote gets a show only when every link over its words points to the same single
 * broadcast. No link, or links to two broadcasts, means no show (we never guess).
 */

type LinkedWord = { w: string; show: string | null };

// pdfjs ships as ES modules only; this keeps TypeScript's CommonJS output from turning import() into require().
const esmImport = new Function('s', 'return import(s)') as (s: string) => Promise<any>;

const SHOW_LINK = /visualexplorer\.gdeltproject\.org\/tvv\?id=([^&#\s]+)/;

/** Same folding on both sides: case, curly quotes, punctuation → words. */
export const linkWords = (s: string) =>
	s
		.toLowerCase()
		.replace(/[‘’]/g, "'")
		.replace(/[“”]/g, '"')
		.replace(/[^a-z0-9$%'"]+/g, ' ')
		.trim()
		.split(' ')
		.filter(Boolean);

/** Words of the PDF in reading order (two-column pages: left column, then right), each with its broadcast link. */
export async function pdfLinkedWords(data: Uint8Array): Promise<LinkedWord[]> {
	const pdfjs = await esmImport('pdfjs-dist/legacy/build/pdf.mjs');
	const doc = await pdfjs.getDocument({ data: data.slice(), verbosity: 0 }).promise;
	try {
		const out: LinkedWord[] = [];
		for (let p = 1; p <= doc.numPages; p++) {
			const page = await doc.getPage(p);
			const width: number = page.view[2];
			const links = ((await page.getAnnotations()) as { subtype: string; url?: string; rect: number[] }[])
				.map((a) => ({ rect: a.rect, show: a.subtype === 'Link' ? SHOW_LINK.exec(a.url ?? '')?.[1] ?? null : null }))
				.filter((a): a is { rect: number[]; show: string } => !!a.show);
			const items = ((await page.getTextContent()).items as { str?: string; transform: number[]; width: number; height: number }[])
				.filter((i) => i.str?.trim())
				.map((i) => ({ s: i.str!, x: i.transform[4], y: i.transform[5], w: i.width, h: i.height || Math.abs(i.transform[3]) }));
			const col = (i: { x: number }) => (i.x < width / 2 - 10 ? 0 : 1);
			items.sort((a, b) => col(a) - col(b) || b.y - a.y || a.x - b.x);
			for (const i of items) {
				// A word is linked when its center lies inside the link's rectangle.
				const cx = i.x + i.w / 2;
				const cy = i.y + i.h / 3;
				const show = links.find((l) => cx >= l.rect[0] && cx <= l.rect[2] && cy >= l.rect[1] - 1 && cy <= l.rect[3] + 1)?.show ?? null;
				for (const w of linkWords(i.s)) out.push({ w, show });
			}
		}
		return out;
	} finally {
		await doc.destroy();
	}
}

export type ShowMatch = { showId: string | null; match: 'one' | 'none' | 'multiple' | 'notFound' };

/** The single broadcast linked on the words of `quote`, located in the PDF's own text. */
export function showForQuote(words: LinkedWord[], quote: string): ShowMatch {
	const q = linkWords(quote);
	if (!q.length) return { showId: null, match: 'notFound' };
	outer: for (let i = 0; i + q.length <= words.length; i++) {
		for (let j = 0; j < q.length; j++) if (words[i + j].w !== q[j]) continue outer;
		const shows = new Set(words.slice(i, i + q.length).flatMap((x) => (x.show ? [x.show] : [])));
		if (shows.size === 1) return { showId: [...shows][0], match: 'one' };
		return { showId: null, match: shows.size ? 'multiple' : 'none' };
	}
	return { showId: null, match: 'notFound' };
}

// ---------- show IDs → what we display ----------

/** Internet Archive TV channel codes → display names. Unknown codes are never shown. */
const CHANNELS: Record<string, string> = {
	CNNW: 'CNN',
	FOXNEWSW: 'Fox News',
	MSNOW: 'MS NOW',
	MSNBCW: 'MS NOW',
	CSPAN: 'C-SPAN',
	CSPAN2: 'C-SPAN2',
	CSPAN3: 'C-SPAN3',
};
// Not "in"/"on": show names use them as title words ("All In with Chris Hayes").
const SMALL = new Set(['a', 'an', 'and', 'at', 'by', 'for', 'of', 'or', 'the', 'to', 'with', 'vs']);

/** "CNNW_20261208_220000_The_Lead_With_Jake_Tapper" → { outlet: "CNN", show: "The Lead with Jake Tapper", date: "2026-12-08" (ET) }. */
export function parseShowId(id: string): { outlet: string; show: string; date: string; airedAt: Date } | null {
	const m = /^([A-Z0-9]+)_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})_(.+)$/.exec(id);
	const outlet = m && CHANNELS[m[1]];
	if (!m || !outlet) return null;
	// Show IDs carry the UTC start time; a 03:00 UTC show aired the previous evening in ET.
	const utc = new Date(Date.UTC(+m[2], +m[3] - 1, +m[4], +m[5], +m[6], +m[7]));
	const date = utc.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
	let words = m[8]
		.replace(/(\.\.\.|…)$/, '')
		.replace(/_/g, ' ')
		.trim()
		.split(/\s+/);
	// C-SPAN repeats the title ("U.S. House of Representatives U.S. House of Representatives").
	const half = words.length / 2;
	if (Number.isInteger(half) && words.slice(0, half).join(' ') === words.slice(half).join(' ')) words = words.slice(0, half);
	const show = words.map((w, i) => (i > 0 && SMALL.has(w.toLowerCase()) ? w.toLowerCase() : w[0].toUpperCase() + w.slice(1))).join(' ') + (/(\.\.\.|…)$/.test(m[8]) ? '…' : '');
	return show ? { outlet, show, date, airedAt: utc } : null;
}
