import { Router } from 'express';
import 'express-async-errors';
import { Prisma } from '@prisma/client';
import { validateRequest } from 'zod-express-middleware';
import prisma from '../../prisma/prisma';
import { authenticate, getDataFromToken, requireVerified, sessionUserWhere, tokenFromRequest } from '../utils/auth-utils';
import type { JwtPayload } from 'jsonwebtoken';
import { commentSchema } from '../zodSchema';
import { getFullBill, getBillSummaries, getBillSubjects, getBillTextVersions, getBillActions } from '../services/congressGovClient';
import { gate, MIN_GROUP_SIZE } from '../services/privacy';
import { firstQuery, intQuery } from '../utils/query';
import { resolveState } from '../services/seatHistory';
import { errSummary } from '../utils/safeError';
import { pendingWhere } from '../services/pending';
import { getBillText } from '../services/billText';
import { rateLimit } from '../utils/rateLimit';
import { gzipSync } from 'zlib';
import { subjectBillIds, normalizeSubject } from '../services/subjectSearch';
import { normalizeText, textMatches, textSearchRanks } from '../services/textSearch';

const billController = Router();

/** What both bill endpoints load: the sponsor, plus a cheap comment count so the
 *  feed can show a 💬 badge without ever shipping the comments themselves. */
const BILL_INCLUDE = { sponsor: true, _count: { select: { comments: true } } } as const;
type BillWithSponsor = Prisma.BillGetPayload<{ include: typeof BILL_INCLUDE }>;

/** Leadership reserves low numbers each Congress ("Reserved for the Speaker.",
 *  "...Minority Leader.") — title-only placeholders with no summary, actions or
 *  text. Hidden from the browse feed and its counts only — the rows stay in the DB,
 *  so bill-number lookup (/bills/:id) and text search (?q=) still return them. */
const NOT_RESERVED: Prisma.BillWhereInput = {
	NOT: { title: { startsWith: 'Reserved for the', mode: 'insensitive' } },
};

/** aiChanges as stored, plus toDate for ones written before it existed (from the stored version list). */
function withToDate(changes: Prisma.JsonValue | null, list: Prisma.JsonValue | null) {
	if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return null;
	const c = changes as Record<string, unknown>;
	if (c.toDate !== undefined) return c;
	const v = Array.isArray(list) ? (list as { version?: string; date?: string | null }[]).find((x) => x?.version === c.toVersion) : undefined;
	return { ...c, toDate: v?.date ? String(v.date).slice(0, 10) : null };
}

/**
 * Map a stored Bill row into the congress.gov-ish shape the frontend already
 * consumes, so the app can read pre-assembled bills from our DB instead of
 * fanning out to the live proxy per bill.
 */
function serializeBill(row: BillWithSponsor) {
	const subjectNames: string[] = Array.isArray(row.subjects) ? (row.subjects as string[]) : [];
	return {
		id: row.id,
		type: row.billType,
		number: row.billNumber,
		congress: row.congress,
		title: row.title,
		summary: row.summary ?? 'No Summary Available',
		aiSummary: row.aiSummary ?? null, // structured AI summary (services/aiSummary.ts), null until generated
		aiChanges: withToDate(row.aiChanges, row.textVersionList), // "what changed in this version" (services/aiChanges), null until written
		stage: row.stage ?? null,
		introducedDate: row.introducedDate ?? null,
		originChamber: row.originChamber ?? row.chamber ?? null,
		originChamberCode: row.chamber === 'Senate' ? 'S' : row.chamber === 'House' ? 'H' : null,
		url: row.congressGovUrl ?? null,
		latestAction: {
			text: row.latestActionText ?? row.status ?? '',
			actionDate: row.latestActionDate ?? null,
		},
		// Frontend reads bill.subjects.legislativeSubjects (BillCollection.tsx).
		subjects: { legislativeSubjects: subjectNames.map((name) => ({ name })) },
		// Stored raw from congress.gov — already carries recordedVotes for vote-alignment.
		actions: Array.isArray(row.actions) ? row.actions : [],
		policyArea: row.policyArea ? { name: row.policyArea } : null,
		commentCount: row._count?.comments ?? 0,
		cosponsors: { count: row.cosponsorCount ?? 0 },
		sponsors: row.sponsor ? [row.sponsor] : [],
		textVersions: row.textVersionUrl ? { count: 1, url: row.textVersionUrl } : undefined,
	};
}

/**
 * Single source of bills for the frontend — served from our DB (populated by the
 * daily ingest), pre-assembled so there's no per-bill congress.gov fan-out.
 *
 * GET /bills?congress=119&billType=hr&policyArea=Energy&q=energy&limit=20&offset=0
 *   &sort=introduced (default; newest introduced first) | updated (latest action first)
 *   &pending=true (leave out finished bills; ignored when stage= is given)
 *   &subject=artificial intelligence (whole words, case-insensitive; titles, summaries, subjects)
 *   &text=veterans "health care" -mental (full text incl. the bill's text, stemmed; websearch syntax;
 *     sort=relevance is the default with it; each bill gets textMatch { snippet, marks } or null)
 */
// The stage vocabulary deriveStage (ingestion/normalizeBill) can produce —
// requests naming anything else are ignored rather than erroring.
const BILL_STAGES = new Set([
	'Introduced',
	'In Committee',
	'Passed House',
	'Passed Senate',
	'Passed Both Chambers',
	'To President',
	'Became Law',
	'Failed',
	'Vetoed',
]);

/** Facet counts for the filter menu: server truth about which facets are
 *  non-empty and how big, so the client never gates options on loaded pages.
 *  With a valid JWT the counts answer "how many are left for YOU" (unvoted),
 *  matching what the personalized feed will actually show — the menu and the
 *  feed must be answers to the same question. Guests get corpus counts. */
billController.get('/bills/facets', async (req, res) => {
	const congress = intQuery(req.query.congress, { def: 119, min: 1 });
	if (congress === null) return res.status(400).json({ message: 'congress must be an integer' });
	try {
		const token = tokenFromRequest(req);
		const payload = getDataFromToken(token) as JwtPayload | null;
		const caller = payload?.username
			? await prisma.user.findUnique({ where: sessionUserWhere(payload) })
			: null;
		const where: Prisma.BillWhereInput = { congress, ...NOT_RESERVED };
		if (caller) where.userVotes = { none: { userId: caller.id } };
		const [total, pendingTotal, rollCall, stageGroups] = await Promise.all([
			prisma.bill.count({ where }),
			prisma.bill.count({ where: { AND: [where, await pendingWhere()] } }),
			prisma.bill.count({ where: { ...where, rollCalls: { some: {} } } }),
			prisma.bill.groupBy({ by: ['stage'], where, _count: { _all: true } }),
		]);
		const stages: Record<string, number> = {};
		for (const group of stageGroups) {
			if (group.stage) stages[group.stage] = group._count._all;
		}
		return res.status(200).json({ total, pendingTotal, rollCall, stages });
	} catch (error) {
		console.error('Error fetching bill facets:', errSummary(error));
		return res.status(500).json({ message: 'Internal server error' });
	}
});

billController.get('/bills', async (req, res) => {
	const billType = firstQuery(req.query.billType);
	const policyArea = firstQuery(req.query.policyArea);
	const q = firstQuery(req.query.q);
	const filter = firstQuery(req.query.filter);
	// Repeated params use the first value; malformed numbers are a 400 (not a NaN → 500).
	const congress = intQuery(req.query.congress, { def: 0, min: 1 });
	const limit = intQuery(req.query.limit, { def: 20, min: 1 });
	const skip = intQuery(req.query.offset, { def: 0, min: 0 });
	if (congress === null || limit === null || skip === null) {
		return res.status(400).json({ message: 'congress, limit and offset must be integers (limit ≥ 1, offset ≥ 0)' });
	}
	const take = Math.min(limit, 100);

	// Browsing hides reserved placeholders; an explicit text search still finds them.
	const where: Prisma.BillWhereInput = q ? {} : { ...NOT_RESERVED };
	if (congress) where.congress = congress;
	if (billType) where.billType = billType.toLowerCase();
	if (policyArea) where.policyArea = policyArea;
	if (q) where.title = { contains: q, mode: 'insensitive' }; // PG contains is case-sensitive (SQLite's wasn't)

	// ?subject=: whole-word match over titles, summaries and subjects (services/subjectSearch).
	const subjectRaw = firstQuery(req.query.subject);
	if (subjectRaw !== undefined) {
		const subject = normalizeSubject(subjectRaw);
		if (!subject) return res.status(400).json({ message: 'subject must be 2–60 characters' });
		where.id = { in: await subjectBillIds(subject, congress || undefined) };
	}

	// Facet filters are DB queries, not client-side subsets of loaded pages —
	// each facet paginates over the full corpus independently. Dimensions are
	// orthogonal params so they compose (stage + roll call + voted) for free.
	const stages = (firstQuery(req.query.stage) ?? '')
		.split(',')
		.filter((s) => BILL_STAGES.has(s));
	if (stages.length > 0) where.stage = { in: stages };
	else if (firstQuery(req.query.pending) === 'true') where.AND = [await pendingWhere()];
	if (firstQuery(req.query.hasRollCall) === 'true') where.rollCalls = { some: {} };

	// Legacy aliases (pre-facet frontend) — keep one deploy cycle, then remove.
	if (filter === 'passed') where.stage = 'Became Law';
	if (filter === 'roll-call') where.rollCalls = { some: {} };

	// Per-user facets: the server owns the votes, so it can exclude (discover
	// feed) or select (My Bills) the caller's voted bills exactly — no reliance
	// on client-side vote logs. Requires a valid JWT; 401 lets the client fall
	// back to an unpersonalized query rather than a broken feed.
	const voted = firstQuery(req.query.voted);
	if (voted === 'exclude' || voted === 'only') {
		const token = tokenFromRequest(req);
		const payload = getDataFromToken(token) as JwtPayload | null;
		const caller = payload?.username
			? await prisma.user.findUnique({ where: sessionUserWhere(payload) })
			: null;
		if (!caller) return res.status(401).json({ message: 'Sign in required for voted filters' });
		where.userVotes = voted === 'exclude' ? { none: { userId: caller.id } } : { some: { userId: caller.id } };
	}

	// ?text=: full-text search (services/textSearch). Composes with every filter above.
	const textRaw = firstQuery(req.query.text);
	const text = textRaw === undefined ? null : normalizeText(textRaw);
	if (textRaw !== undefined && !text) return res.status(400).json({ message: 'text must be 2–200 characters' });
	const ranks = text ? await textSearchRanks(text, congress || undefined) : null;
	if (ranks) where.AND = [...(Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : []), { id: { in: [...ranks.keys()] } }];
	const sort = firstQuery(req.query.sort) ?? (ranks ? 'relevance' : 'introduced');

	try {
		// Relevance: rank every matching bill (ids only), then load just the page.
		if (ranks && sort === 'relevance') {
			const ids = (await prisma.bill.findMany({ where, select: { id: true } }))
				.map((b) => b.id)
				.sort((a, b) => ranks.get(b)! - ranks.get(a)! || a.localeCompare(b));
			const page = ids.slice(skip, skip + take);
			const [rows, matches] = await Promise.all([
				prisma.bill.findMany({ where: { id: { in: page } }, include: BILL_INCLUDE }),
				textMatches(text!, page),
			]);
			const byId = new Map(rows.map((r) => [r.id, r]));
			const bills = page.flatMap((id) => (byId.has(id) ? [{ ...serializeBill(byId.get(id)!), textMatch: matches.get(id) ?? null }] : []));
			return res.status(200).json({ total: ids.length, limit: take, offset: skip, bills });
		}

		const [bills, total] = await Promise.all([
			prisma.bill.findMany({
				where,
				// id tiebreaker: many bills share a date, and Postgres gives no stable
				// order among ties — without it, offset pages overlap and the client's
				// dedup starves the infinite scroll.
				orderBy:
					sort === 'updated'
						? [{ latestActionDate: 'desc' }, { id: 'asc' }]
						: [{ introducedDate: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
				take,
				skip,
				include: BILL_INCLUDE,
			}),
			prisma.bill.count({ where }),
		]);

		const matches = text ? await textMatches(text, bills.map((b) => b.id)) : null;
		return res.status(200).json({
			total,
			limit: take,
			offset: skip,
			bills: bills.map((b) => (matches ? { ...serializeBill(b), textMatch: matches.get(b.id) ?? null } : serializeBill(b))),
		});
	} catch (error) {
		console.error('Error fetching bills:', errSummary(error));
		return res.status(500).json({ message: 'Internal server error' });
	}
});

/** Assemble a bill from congress.gov when it isn't in our DB yet (coverage gap). */
async function assembleFromCongress(id: string) {
	const m = id.match(/^(\d+)-([a-z]+)-(\w+)$/i);
	if (!m) return null;
	const [, congress, billType, billNumber] = m;
	const ref = { congress, billType: billType.toLowerCase(), billNumber };

	let detail: any;
	try {
		detail = await getFullBill(ref);
	} catch {
		return null; // congress.gov 404/error — bill not found
	}
	const bill = detail.bill;
	if (!bill) return null;

	const [summaries, subjects, , actions] = await Promise.all([
		getBillSummaries(ref).catch(() => []),
		getBillSubjects(ref).catch(() => ({ legislativeSubjects: [] })),
		getBillTextVersions(ref).catch(() => []),
		getBillActions(ref).catch(() => []),
	]);
	const latestSummary = summaries[summaries.length - 1];

	return {
		id,
		type: bill.type,
		number: bill.number,
		congress: Number(bill.congress),
		title: bill.title,
		summary: latestSummary?.text ?? 'No Summary Available',
		aiSummary: null, // live congress.gov fallback: not in our DB, so never summarized
		stage: null,
		introducedDate: bill.introducedDate ?? null,
		originChamber: bill.originChamber ?? null,
		url: bill.legislationUrl ?? null,
		latestAction: bill.latestAction ?? { text: '', actionDate: null },
		subjects: { legislativeSubjects: subjects.legislativeSubjects ?? [] },
		actions,
		policyArea: bill.policyArea ?? null,
		commentCount: 0, // not in our DB yet → no discussion thread yet
		cosponsors: bill.cosponsors ?? { count: 0 },
		sponsors: bill.sponsors ?? [],
		textVersions: bill.textVersions ?? undefined,
	};
}

billController.get('/bills/:id', async (req, res) => {
	try {
		const row = await prisma.bill.findUnique({
			where: { id: req.params.id },
			include: BILL_INCLUDE,
		});
		if (row) {
			return res.status(200).json(serializeBill(row));
		}

		// Not ingested yet — fall back to the live proxy so arbitrary lookups work.
		const assembled = await assembleFromCongress(req.params.id);
		if (!assembled) {
			return res.status(404).json({ message: 'Bill not found' });
		}
		return res.status(200).json(assembled);
	} catch (error) {
		console.error('Error fetching bill:', errSummary(error));
		return res.status(500).json({ message: 'Internal server error' });
	}
});

/**
 * Discussion thread for a bill — newest first, cursor-paginated so the panel
 * can "load older" without offsets drifting as new comments arrive.
 *
 * GET /bills/:id/comments?cursor=<commentId>&limit=20
 */
// Opening a text can make us download it from govinfo, so a generous per-IP cap (a reader opens far fewer).
const textLimit = rateLimit({ max: 60, windowMs: 60_000, message: 'rate_limited', counts: () => true });

// GET /bills/:id/text → { billId, version, text, fetchedAt } for the bill's current text version, saved on first
// request (services/billText). 404 { message: 'no_text' } when the bill has no usable text yet. Plain text, can be
// several MB for omnibus bills, so it's gzipped here when the client accepts it (the server has no compression).
billController.get('/bills/:id/text', textLimit, async (req, res) => {
	const bill = await prisma.bill.findUnique({ where: { id: req.params.id }, select: { id: true, textVersionUrl: true } });
	if (!bill) return res.status(404).json({ message: 'Bill not found' });
	const saved = await getBillText(bill);
	if (!saved) return res.status(404).json({ message: 'no_text' });

	const body = JSON.stringify({ billId: bill.id, version: saved.version, text: saved.text, fetchedAt: saved.fetchedAt });
	res.setHeader('Cache-Control', 'public, max-age=3600'); // short: a new text version keeps this URL
	res.setHeader('Content-Type', 'application/json; charset=utf-8');
	res.setHeader('Vary', 'Accept-Encoding');
	if (/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? '')) && body.length > 2048) {
		res.setHeader('Content-Encoding', 'gzip');
		return res.end(gzipSync(body));
	}
	res.end(body);
});

billController.get('/bills/:id/comments', async (req, res) => {
	const limit = intQuery(req.query.limit, { def: 20, min: 1 });
	const cursor = intQuery(req.query.cursor, { def: 0, min: 1 });
	if (limit === null || cursor === null) return res.status(400).json({ message: 'limit and cursor must be positive integers' });
	const take = Math.min(limit, 100);
	const cursorId = cursor || undefined;

	const comments = await prisma.billComment.findMany({
		where: { billId: req.params.id },
		orderBy: { id: 'desc' }, // autoincrement id ≈ createdAt order, and it's a stable cursor
		take,
		...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
		include: { user: { select: { username: true } } },
	});

	return res.status(200).json({
		comments: comments.map((c) => ({
			id: c.id,
			body: c.body,
			username: c.user.username,
			createdAt: c.createdAt,
		})),
		// Pass this back as ?cursor= to fetch the next (older) page.
		nextCursor: comments.length === take ? comments[comments.length - 1].id : null,
	});
});

billController.post('/bills/:id/comments', authenticate, requireVerified, validateRequest({ body: commentSchema }), async (req, res) => {
	const bill = await prisma.bill.findUnique({ where: { id: req.params.id }, select: { id: true } });
	if (!bill) return res.status(404).json({ message: 'Bill not found' });

	const comment = await prisma.billComment.create({
		data: { billId: bill.id, userId: req.user!.id, body: req.body.body },
		include: { user: { select: { username: true } } },
	});

	return res.status(201).json({
		id: comment.id,
		body: comment.body,
		username: comment.user.username,
		createdAt: comment.createdAt,
	});
});

/**
 * How app users voted on this bill in the CALLER's state and congressional
 * district. Location comes only from the caller's stored, Census-derived
 * address, never from the query. Each group goes through the privacy gate
 * (fewer than MIN_GROUP_SIZE voters → { label, suppressed: true }).
 *
 * GET /bills/:id/constituent-votes/mine
 * → { billId, minGroupSize, state: Group | null, district: Group | null }
 *   state is null when the caller has no Census match; district is null when
 *   unresolved, or for at-large seats / delegates
 *   (Census 0 / 98), where the district would duplicate the state row.
 */
billController.get('/bills/:id/constituent-votes/mine', authenticate, async (req, res) => {
	const billId = req.params.id;
	const me = await prisma.user.findUnique({
		where: { id: req.user!.id },
		select: { derivedState: true, district: true },
	});
	if (!me) return res.status(404).json({ message: 'User not found' });

	// Census-matched users only (product decision): typed state is unverified, so a
	// caller without a derivedState gets no rows, and such users are never counted.
	const state = resolveState(me.derivedState);

	const tally = async (label: string, users: Prisma.UserWhereInput) => {
		const rows = await prisma.vote.groupBy({ by: ['vote'], where: { billId, user: users }, _count: { _all: true } });
		const total = rows.reduce((n, r) => n + r._count._all, 0);
		const yes = rows.find((r) => r.vote === 'Yes')?._count._all ?? 0;
		return gate({ label }, total, { yes, no: total - yes, total });
	};

	// 0 = at-large, 98 = non-voting delegate: the district would repeat the state row.
	const hasDistrict = Boolean(state && me.district !== null && me.district !== 0 && me.district !== 98);

	const [stateGroup, districtGroup] = await Promise.all([
		// Match the stored Census string exactly, as every user's derivedState comes from the same resolver.
		// Only email-verified users are counted; the caller sees their rows either way.
		state ? tally(state.name, { emailVerified: true, derivedState: me.derivedState }) : null,
		hasDistrict
			? tally(`${state!.code}-${me.district}`, { emailVerified: true, derivedState: me.derivedState, district: me.district })
			: null,
	]);

	return res.status(200).json({ billId, minGroupSize: MIN_GROUP_SIZE, state: stateGroup, district: districtGroup });
});

export { billController };
