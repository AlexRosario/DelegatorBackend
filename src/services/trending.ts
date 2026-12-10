import { wordKey } from './billMatch';

/**
 * Trending scoring (pure; trendingPage in billLog.ts does the DB work). One combined list over a rolling
 * 7-day window from three sources, grouped by companion bills, same for everyone.
 */
export const TRENDING = {
	windowDays: 7,
	limit: 20,
	/** congress.gov most viewed: points = mostViewedBase − rank (#1 → 10 … #10 → 1), latest snapshot in the window. */
	mostViewedBase: 11,
	/** GDELT reports: points per distinct report, counted only from minReports up. */
	pointsPerReport: 2,
	minReports: 2,
	/** News: points per distinct outlet, counted only from minOutlets up… */
	pointsPerOutlet: 1,
	minOutlets: 2,
	/** …except a single outlet that linked the bill exactly (Politico's bill links) still earns this. */
	singleOutletExactLinkPoints: 1,
	coverageMax: 10,
	/**
	 * Serve news links in `coverage` (verified 'about' links + Politico's exact bill links)? Off until the user has
	 * hand-checked a week of verdicts (`npm run links:review`). Report coverage is unaffected.
	 */
	showVerifiedLinks: process.env.TRENDING_SHOW_VERIFIED_LINKS === 'true',
};

export const SRC = { mostViewed: 'congressMostViewed', report: 'gdeltReport', news: 'newsFeed' } as const;

export type SignalRow = {
	source: string;
	billId: string;
	rank: number | null;
	url: string;
	outlet: string | null;
	via: string | null;
	strong: boolean | null; // news: exact link, number or name in headline (informational; links come from ArticleBillLink)
	observedOn: Date;
	publishedAt: Date | null;
};

export type Signals = { mostViewedRank?: number; reports?: number; outlets?: number };

export type ScoredGroup = { key: string; billIds: string[]; score: number; signals: Signals; lastMention: Date; rows: SignalRow[] };

/**
 * Companion key for a short title: identical titles group (House/Senate companions); NDAA vehicles group
 * on "national defense authorization act for fiscal year YYYY" even with a name in front
 * ("Michael D. Rogers National Defense Authorization Act for Fiscal Year 2027").
 */
export function companionKey(shortTitle: string): string {
	const k = wordKey(shortTitle);
	const ndaa = k.match(/national defense authorization act for fiscal year \d{4}$/);
	return ndaa ? ndaa[0] : k;
}

const when = (r: SignalRow) => r.publishedAt ?? r.observedOn;

/**
 * Rows → scored groups, best first. Order of operations matters: rows are mapped to their group first,
 * then distinct reports/outlets are counted per group, then thresholds apply, so a bill split across
 * companions (NDAA 5 + 2 reports) counts as one.
 */
export function scoreGroups(rows: SignalRow[], groupOf: (billId: string) => string, mostViewedDay: Date | null, cfg = TRENDING): ScoredGroup[] {
	const groups = new Map<string, SignalRow[]>();
	for (const r of rows) {
		if (r.source === SRC.mostViewed && (!mostViewedDay || r.observedOn.getTime() !== mostViewedDay.getTime())) continue;
		const k = groupOf(r.billId);
		groups.set(k, [...(groups.get(k) ?? []), r]);
	}
	const out: ScoredGroup[] = [];
	for (const [key, rs] of groups) {
		const signals: Signals = {};
		let score = 0;
		const ranks = rs.filter((r) => r.source === SRC.mostViewed && r.rank).map((r) => r.rank!);
		if (ranks.length) {
			signals.mostViewedRank = Math.min(...ranks);
			score += Math.max(0, cfg.mostViewedBase - signals.mostViewedRank);
		}
		const reports = new Set(rs.filter((r) => r.source === SRC.report).map((r) => r.url)).size;
		if (reports >= cfg.minReports) {
			signals.reports = reports;
			score += cfg.pointsPerReport * reports;
		}
		const news = rs.filter((r) => r.source === SRC.news);
		const outlets = new Set(news.map((r) => r.outlet)).size;
		if (outlets >= cfg.minOutlets) {
			signals.outlets = outlets;
			score += cfg.pointsPerOutlet * outlets;
		} else if (outlets === 1 && news.some((r) => r.via === 'link')) {
			signals.outlets = 1;
			score += cfg.singleOutletExactLinkPoints;
		}
		if (score <= 0) continue;
		const lastMention = new Date(Math.max(...rs.map((r) => when(r).getTime())));
		out.push({ key, billIds: [...new Set(rs.map((r) => r.billId))], score, signals, lastMention, rows: rs });
	}
	return out.sort((a, b) => b.score - a.score || b.lastMention.getTime() - a.lastMention.getTime() || a.key.localeCompare(b.key));
}

/** "#2 most viewed on Congress.gov · Discussed in 4 TV and C-SPAN reports · Covered by 3 outlets this week." */
export function trendingLine(s: Signals): string {
	const parts: string[] = [];
	if (s.mostViewedRank) parts.push(`#${s.mostViewedRank} most viewed on Congress.gov`);
	if (s.reports) parts.push(`Discussed in ${s.reports} TV and C-SPAN report${s.reports === 1 ? '' : 's'}`);
	if (s.outlets) parts.push(`Covered by ${s.outlets} outlet${s.outlets === 1 ? '' : 's'}`);
	return parts.length ? `${parts.join(' · ')} this week.` : '';
}
