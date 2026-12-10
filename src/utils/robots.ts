/**
 * Minimal robots.txt reader (RFC 9309): picks the group for our user agent (else `*`), applies the
 * longest matching Allow/Disallow rule (Allow wins ties; `*` and `$` wildcards), and reads Crawl-delay.
 */
export type RobotsRules = { allow: string[]; disallow: string[]; crawlDelayMs: number | null };

export function parseRobots(txt: string, agent: string): RobotsRules {
	const groups: { agents: string[]; allow: string[]; disallow: string[]; delay: number | null }[] = [];
	let cur: (typeof groups)[number] | null = null;
	let lastWasAgent = false;
	for (const rawLine of txt.split(/\r?\n/)) {
		const line = rawLine.replace(/#.*$/, '').trim();
		const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
		if (!m) continue;
		const key = m[1].toLowerCase();
		const val = m[2].trim();
		if (key === 'user-agent') {
			if (!cur || !lastWasAgent) groups.push((cur = { agents: [], allow: [], disallow: [], delay: null }));
			cur.agents.push(val.toLowerCase());
			lastWasAgent = true;
			continue;
		}
		lastWasAgent = false;
		if (!cur) continue;
		if (key === 'allow' && val) cur.allow.push(val);
		else if (key === 'disallow' && val) cur.disallow.push(val);
		else if (key === 'crawl-delay' && !Number.isNaN(Number(val))) cur.delay = Number(val);
	}
	const me = agent.toLowerCase();
	const mine = groups.filter((g) => g.agents.some((a) => a !== '*' && me.includes(a)));
	const chosen = mine.length ? mine : groups.filter((g) => g.agents.includes('*'));
	const delays = chosen.map((g) => g.delay).filter((d): d is number => d !== null);
	return {
		allow: chosen.flatMap((g) => g.allow),
		disallow: chosen.flatMap((g) => g.disallow),
		crawlDelayMs: delays.length ? Math.max(...delays) * 1000 : null,
	};
}

function ruleRegex(rule: string): RegExp {
	const anchored = rule.endsWith('$');
	const body = (anchored ? rule.slice(0, -1) : rule)
		.split('*')
		.map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
		.join('.*');
	return new RegExp(`^${body}${anchored ? '$' : ''}`);
}

/** May `pathAndQuery` ("/2026/12/09/story?x=1") be fetched under these rules? */
export function robotsAllows(rules: RobotsRules, pathAndQuery: string): boolean {
	const best = (list: string[]) => Math.max(-1, ...list.filter((r) => ruleRegex(r).test(pathAndQuery)).map((r) => r.length));
	const allow = best(rules.allow);
	const disallow = best(rules.disallow);
	return disallow < 0 || allow >= disallow;
}
