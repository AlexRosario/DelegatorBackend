import 'dotenv/config'; // load env before any module that reads process.env at import time
import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import cron from 'node-cron';
import { authController, purgeExpiredCodes } from './src/router/auth.router';
import { voteController } from './src/router/vote.router';
import { repController } from './src/router/rep.router';
import { billController } from './src/router/bill.router';
import { contactController } from './src/router/contact.router';
import { wireController } from './src/router/wire.router';
import { logController } from './src/router/log.router';
import { runDailyBillIngest } from './src/workers/dailyBillIngest';
import { runDailyMemberIngest } from './src/workers/dailyMemberIngest';
import { runDelegationReconcile } from './src/workers/reconcileDelegations';
import { runWireSync } from './src/workers/wireSync';
import { runWireIngest } from './src/workers/wireIngest';
import { syncRollCallVotes } from './src/workers/syncRollCallVotes';
import { runVersionChanges } from './src/workers/versionChanges';
import { syncBillTexts } from './src/workers/billTexts';
import { prefsController } from './src/router/prefs.router';
import { backfillBillEvents } from './src/workers/backfillBillEvents';
import { congressStart } from './src/services/congress';
import { hasMostViewedSnapshot, snapshotMostViewed } from './src/services/mostViewed';
import { gdeltDayComplete, runGdeltReports } from './src/services/gdeltReports';
import { NEWS_SOURCE, runNewsFeeds } from './src/services/newsFeeds';
import { warnStaleSources } from './src/services/sourceStatus';
import { runLinkVerification } from './src/services/linkVerify';
import prisma from './prisma/prisma';

import locationRoutes from './src/router/location.router';
import fiveCallsRoutes from './src/router/external/fivecalls.router';
import translateRoutes from './src/router/external/translate.router';
import { errSummary } from './src/utils/safeError';
import { getRollCallXml, isAllowedRollCallUrl } from './src/services/rollCallXml';

const app = express();
// Railway terminates TLS at one proxy hop and appends the client IP to
// X-Forwarded-For; trusting exactly one hop makes req.ip the real client IP
// (for rate limits and Turnstile) without trusting client-sent XFF entries.
app.set('trust proxy', 1);

// CLIENT_ORIGIN is the canonical frontend URL; its www. variant is accepted too
// so www visitors aren't silently CORS-blocked.
const clientOrigin = process.env.CLIENT_ORIGIN ?? 'http://localhost:5173';
const allowedOrigins = [clientOrigin, clientOrigin.replace('://', '://www.')];
app.use(
	cors({
		origin: allowedOrigins,
		credentials: true,
	})
);
app.use(express.json());
app.use(cookieParser()); // session JWT rides in an httpOnly cookie

app.get('/', (_req, res) => {
	res.send('API is live');
});

// Proxy for clerk.house.gov / senate.gov roll-call XML (browsers can't fetch them
// directly — no CORS). Takes the recordedVote `url` and fetches it, with a strict
// host allowlist so this can't be used as an open proxy.
app.get('/api/roll-call', async (req, res) => {
	const target = req.query.url as string;
	if (!target) return res.status(400).send('Missing url');

	try {
		new URL(target);
	} catch {
		return res.status(400).send('Invalid url');
	}
	if (!isAllowedRollCallUrl(target)) {
		return res.status(403).send('Host not allowed');
	}

	// A published roll call never changes: browsers may keep it, and we fetch each
	// URL upstream once ever (DB cache), so traffic never multiplies upstream calls.
	try {
		const result = await getRollCallXml(target);
		if (!result.ok) return res.status(result.status).send(`Failed: ${result.statusText}`);
		res.setHeader('Content-Type', 'application/xml');
		res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
		res.setHeader('X-Cache', result.cache);
		res.send(result.xml);
	} catch (error) {
		console.error('Error fetching roll call:', errSummary(error));
		res.status(500).send('Internal Server Error');
	}
});

app.use('/location', locationRoutes);
app.use('/fiveCallsRoutes', fiveCallsRoutes);
app.use('/translate', translateRoutes);

app.use(authController);
app.use(voteController);
app.use(repController);
app.use(billController);
app.use(contactController);
app.use(wireController);
app.use(logController);
app.use(prefsController);
app.use((err: Error, _req: any, res: any, _next: any) => {
	console.error('Unhandled error:', errSummary(err));
	// Never echo err.message to the client: Prisma messages include query arguments.
	res.status(500).json({ message: 'Something went wrong' });
});

// Daily bill ingest at 08:00 America/New_York. The worker is also runnable
// standalone (`npm run ingest:bills`) so an external scheduler can drive it in
// production instead of the in-process job. The guard prevents overlapping runs.
let ingestRunning = false;
cron.schedule(
	'0 8 * * *',
	async () => {
		if (ingestRunning) {
			console.log('[cron] daily-bills still running from a previous trigger — skipping');
			return;
		}
		ingestRunning = true;
		console.log('[cron] starting daily ingest (bills + members)');
		// Independent jobs: a bill failure must not skip the member roster.
		try {
			const billResult = await runDailyBillIngest();
			console.log('[cron] daily bill ingest complete', billResult);
		} catch (err) {
			console.error('[cron] daily bill ingest failed', errSummary(err));
		}
		// After the bill ingest, which queues bills whose text version changed. Spends money: capped at $1 a run.
		try {
			console.log('[cron] version changes complete', (await runVersionChanges({ maxDollars: 1 })).message);
		} catch (err) {
			console.error('[cron] version changes failed', errSummary(err));
		}
		// Current text of bills with recent actions (BillText), then stale full-text search documents.
		try {
			console.log('[cron] bill text complete', (await syncBillTexts()).message);
		} catch (err) {
			console.error('[cron] bill text failed', errSummary(err));
		}
		try {
			const memberResult = await runDailyMemberIngest();
			console.log('[cron] daily member ingest complete', memberResult);
		} catch (err) {
			console.error('[cron] daily member ingest failed', errSummary(err));
		}
		// How each member voted on recent roll calls (feeds "your rep voted" on /log).
		try {
			console.log('[cron] roll-call vote sync complete', await syncRollCallVotes());
		} catch (err) {
			console.error('[cron] roll-call vote sync failed', errSummary(err));
		}
		// After the roster refresh: re-verify user→delegation mappings against it.
		try {
			const reconcileResult = await runDelegationReconcile();
			console.log('[cron] delegation reconcile complete', reconcileResult);
		} catch (err) {
			console.error('[cron] delegation reconcile failed', errSummary(err));
		} finally {
			ingestRunning = false;
		}
	},
	{ timezone: 'America/New_York' }
);

// The Wire: hourly post pull (Bluesky + YouTube RSS are free and unmetered at this
// volume) and a daily source-list refresh after the member roster updates.
// Each job has its own overlap guard.
let wireIngestRunning = false;
cron.schedule('15 * * * *', async () => {
	if (wireIngestRunning) {
		console.log('[cron] wire-ingest still running — skipping');
		return;
	}
	wireIngestRunning = true;
	try {
		console.log('[cron] wire ingest complete', await runWireIngest());
	} catch (err) {
		console.error('[cron] wire ingest failed', errSummary(err));
	} finally {
		wireIngestRunning = false;
	}
});

let wireSyncRunning = false;
cron.schedule(
	'30 9 * * *',
	async () => {
		if (wireSyncRunning) return;
		wireSyncRunning = true;
		try {
			console.log('[cron] wire source sync complete', await runWireSync());
		} catch (err) {
			console.error('[cron] wire source sync failed', errSummary(err));
		} finally {
			wireSyncRunning = false;
		}
	},
	{ timezone: 'America/New_York' }
);

// Trending: congress.gov's most-viewed list (weekly, RSS only, no archive) saved as
// a dated snapshot every day. Also on boot when today's snapshot is missing, so a
// restart or a missed run never leaves a gap. Feed problems log and return.
let mostViewedRunning = false;
async function runMostViewed(why: string) {
	if (mostViewedRunning) return;
	mostViewedRunning = true;
	try {
		if (why === 'boot' && (await hasMostViewedSnapshot())) return;
		console.log(`[trending] most-viewed snapshot (${why})`, (await snapshotMostViewed()).message);
	} catch (err) {
		console.error('[trending] most-viewed snapshot failed', errSummary(err));
	} finally {
		mostViewedRunning = false;
	}
}
cron.schedule('0 7 * * *', () => runMostViewed('cron'), { timezone: 'America/New_York' });
void runMostViewed('boot');

// Trending: GDELT's daily TV/C-SPAN analyses (posted ~6:40 AM ET for the previous day). Try at 8 AM ET and
// retry hourly through noon for any channel still missing; after that, give up for the day (the 7-day
// window just has a gap). Each run only processes reports not yet stored, so retries never re-bill Claude.
const etHour = () => Number(new Date().toLocaleString('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }));
let gdeltRunning = false;
async function runGdelt(why: string) {
	if (gdeltRunning) return;
	gdeltRunning = true;
	try {
		if (await gdeltDayComplete()) return;
		if (why === 'boot' && (etHour() < 8 || etHour() > 12)) return;
		console.log(`[trending] gdelt reports (${why})`, await runGdeltReports());
		console.log('[trending] link verification', await runLinkVerification());
	} catch (err) {
		console.error('[trending] gdelt reports failed', errSummary(err));
	} finally {
		gdeltRunning = false;
	}
}
cron.schedule('0 8-12 * * *', () => runGdelt('cron'), { timezone: 'America/New_York' });
void runGdelt('boot');

// Trending: free outlets' RSS feeds, twice a day (sequential, crawl delays respected; ~1 min per run).
let newsRunning = false;
async function runNews(why: string) {
	if (newsRunning) return;
	newsRunning = true;
	try {
		if (why === 'boot') {
			const last = await prisma.sourceStatus.findFirst({ where: { name: { startsWith: `${NEWS_SOURCE}:` } }, orderBy: { lastAttemptAt: 'desc' } });
			if (last?.lastAttemptAt && Date.now() - last.lastAttemptAt.getTime() < 6 * 3600_000) return;
		}
		console.log(`[trending] news feeds (${why})`, await runNewsFeeds());
		console.log('[trending] link verification', await runLinkVerification());
	} catch (err) {
		console.error('[trending] news feeds failed', errSummary(err));
	} finally {
		newsRunning = false;
	}
}
cron.schedule('0 7,17 * * *', () => runNews('cron'), { timezone: 'America/New_York' });
void runNews('boot');
// The most-viewed job has its own status; warn daily if it (or anything else) has gone 3+ days without a success.
cron.schedule('30 12 * * *', () => void warnStaleSources('').catch(() => {}), { timezone: 'America/New_York' });

// Expired signups hold an address and email for an account that never existed, and expired password resets
// are dead codes: delete both every 10 minutes.
let signupCleanupRunning = false;
cron.schedule('*/10 * * * *', async () => {
	if (signupCleanupRunning) return;
	signupCleanupRunning = true;
	try {
		const { signups, resets } = await purgeExpiredCodes();
		if (signups || resets) console.log(`[codes] deleted ${signups} expired pending signups, ${resets} expired password resets`);
	} catch (err) {
		console.error('[codes] expired code cleanup failed', errSummary(err));
	} finally {
		signupCleanupRunning = false;
	}
});

// First boot after deploy: the Wire has no sources until the 09:30 sync, so
// seed it now in the background (never blocks listen).
void (async () => {
	try {
		if ((await prisma.feedSource.count()) > 0) return;
		wireSyncRunning = wireIngestRunning = true;
		console.log('[wire] no sources yet — running first sync + ingest');
		console.log('[wire] first sync', await runWireSync());
		console.log('[wire] first ingest', await runWireIngest());
	} catch (err) {
		console.error('[wire] first-boot seed failed', errSummary(err));
	} finally {
		wireSyncRunning = wireIngestRunning = false;
	}
})();

// First boot after the bill_events migration: What's Moving reads BillEvent, which
// the daily ingest only fills going forward — backfill the whole current Congress
// now in the background (its "cleared committee" tier needs every past report;
// also fills recent RollCallVote). Every write is skipDuplicates, so a concurrent
// cron run or a second boot before this finishes is harmless.
void (async () => {
	try {
		if ((await prisma.billEvent.count()) > 0) return;
		const days = Math.ceil((Date.now() - congressStart().getTime()) / 864e5) + 1;
		console.log(`[log] no bill events yet — backfilling this Congress (${days} days)`);
		const r = await backfillBillEvents({ days, dryRun: false });
		console.log('[log] first-boot backfill', r.message);
	} catch (err) {
		console.error('[log] first-boot backfill failed', errSummary(err));
	}
})();

const PORT = Number(process.env.PORT ?? 8080);
app.listen(PORT, () => {
	console.log(`🚀 Server is running on port ${PORT}`);
	console.log('⏰ Daily ingest (bills + members) scheduled for 08:00 America/New_York');
});
