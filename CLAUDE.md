# Delegator backend

API and data pipeline for Delegator (civic app: bills, members of Congress, user votes on bills, contacting reps). Frontend is the sibling repo `../DelegatorFrontEnd` (React/Vite at delegatorus.org). This API is at api.delegatorus.org, hosted on Railway.

## Stack
Node 24, Express 4 + TypeScript (CommonJS), Prisma 6 on **PostgreSQL**, zod, node-cron, JWT + bcrypt, Anthropic SDK (AI bill summaries), Resend (email), Cloudflare Turnstile.

## Commands
- `npm run dev` — `ts-node server.ts` (port 8080)
- `npm run build` — `tsc && prisma generate` (use this to typecheck)
- `npm start` — runs `prisma migrate deploy`, then `dist/server.js` (production)
- `npm run migrate:dev` — create and apply a migration locally
- Workers you can run by hand: `ingest:bills[:dev]`, `ingest:members[:dev]`, `ingest:backfill`, `reconcile:delegations`, `wire:sync[:dev]`, `wire:ingest[:dev]`, `backfill:rollcalls`, `backfill:titles`, `backfill:gdelt`, `backfill:gdelt:shows` (one-time: broadcasts for reports stored before 2026-12-11), `purge:unverified` (one-time: dry run by default; `--confirm` deletes accounts with no verified email), `backfill:member-terms` (one-time: `Member.chamberTerms` for current and past reps), `backfill:cosponsors` (fills `BillCosponsor`; resumable, ~4.5 h for a Congress; `--voted-only` is quick), `backfill:member-votes` (one-time: member votes from every bill's final roll call), `rollcall:votes -- --all --recheck-all` (one-time: votes for every stored roll call, and re-check partial ones), `backfill:bill-text` (one-time: current text of every current-Congress bill, ~3 h, resumable; `--dry-run` sizes it, `--docs-only` rebuilds search documents), `ai:version-changes` (process the "what changed" queue now; `--backfill` dry run, `--backfill --confirm` queues bills still in Congress), `ai:clear-stale` (one-time: dry run by default; `--confirm` erases AI summaries built from an older text version)
- No test suite.

## Layout
- `server.ts` — app setup (CORS, cookies, routers), the `/api/roll-call` XML proxy, all cron jobs, and first-boot backfills
- `src/router/` — one file per area: auth, bill, vote, rep, contact, wire, log, prefs, location; `external/` proxies (5Calls, translate)
- `src/services/` — business logic and external clients: congress.gov, FEC/donors, district resolution, AI summaries, email, Turnstile, privacy, and Trending (most-viewed, GDELT reports, news feeds, `billMatch`, `trending` scoring)
- `src/ingestion/` — fetch → normalize → upsert pipeline for bills, members and roll calls
- `src/workers/` — scheduled or manual jobs (daily ingest, backfills, delegation reconcile, Wire sync/ingest)
- `src/wire/` — "the Wire" social feed (Bluesky + YouTube RSS sources)
- `src/utils/` — auth (JWT, middleware), rate limiting, `safeError` (`errSummary`)
- `src/zodSchema.ts` — request validation schemas
- `prisma/schema.prisma` — models; `prisma/migrations/` is the live Postgres history. `migrations_sqlite_archive/` and `dev.db` are legacy SQLite leftovers, not in use.

## Scheduled jobs (America/New_York, in `server.ts`)
- 07:00 most-viewed snapshot (also on boot if today's is missing)
- 07:00 and 17:00 news feeds (Trending; free outlets only, crawl delays respected; also on boot if none ran in 6 h), then related-bills refresh (CRS, weekly per bill) and news-link verification
- 08:00–12:00 hourly GDELT reports for yesterday (Trending; only missing channels, so retries never re-bill Claude; gives up after noon), then related-bills refresh (CRS, weekly per bill) and news-link verification
- 12:30 stale-source warning (any Trending source with no success in 3 days)
- 08:00 daily bill ingest (also refreshes a bill's cosponsors when congress.gov's count changes, and erases an AI summary when the bill's text version changes; it is not regenerated until someone asks or the backfill runs) → "what changed in this version" for bills whose text version changed (Claude, $1 cap per run; the rest wait a day) → bill text for bills with recent actions, then stale full-text search documents → member ingest → roll-call vote sync (adds roll calls from the chambers' own vote lists that congress.gov doesn't attach to bills, nominations excluded; fills roll calls from the last 14 days, re-checks partial ones from the last 30 against the cached XML, fills departed members' names and service years from congress.gov, matches senators by LIS id from congress-legislators, logs anyone it can't match; also writes `MemberVote` from each bill's final roll call: passage, failed passage, veto override, resolving differences; these replace frontend-posted rows) → delegation reconcile (each step independent)
- Hourly at :15 Wire ingest; 09:30 Wire source sync
- Every 10 min: delete expired pending signups and password resets
- Each job has an in-process overlap guard. Add one to any new job.

## Bill text and search
Full text (govinfo, public domain) is saved per version in `BillText`: when someone opens it (`GET /bills/:id/text`), for an AI summary or comparison, by the daily job for bills with recent actions, or by `backfill:bill-text`. Never in list payloads (omnibus bills are several MB).
`GET /bills?text=` is full-text search (`services/textSearch`): one weighted tsvector per bill in `BillSearch` (titles and subjects A, summaries B, text D), English stemming, websearch syntax, `sort=relevance`. `?subject=` stays whole-word and unstemmed for the dashboard cards. Neither logs queries.

## Auth and privacy rules
- Signup is by emailed 6-digit code: `/auth/register` stores a `PendingSignup` (15 min, code stored only as an HMAC), `/auth/register/verify` creates the User with `emailVerified` and signs in. No User exists without a verified email; votes, comments and messages require it.
- Password reset is by emailed 6-digit code too (`/auth/password/forgot`, `/auth/password/reset`); neither reveals whether an email has an account.
- Session JWT goes in an httpOnly cookie. Without "keep me signed in" (`remember` on login, register/verify and password/reset) it is a browser-session cookie and the JWT lasts 1 day; with it, 7 days idle and 30 days at most from sign-in (`rem`, `at` claims; `authenticate` renews it at most once a day). `GET /me` returns `{userInfo}` or 401; the frontend checks it on load. The privacy policy's cookie section states these durations. The token signs only `{id, username, sv}`; `sv` is the user's `sessionVersion`, which a password reset bumps to end older sessions. Look up a token's user with `sessionUserWhere`, never by username alone. Client-facing user data is `{id, username, emailVerified}` (`createUnsecuredInfo`).
- PII (address, zip, district, email) stays server-side behind authenticated routes. Never return it in public responses.
- Votes and messages are political opinions: public output is aggregates only, with a minimum group size.
- Followed topics, followed bills and dashboard cards (saved subjects) are private: never returned for another user, never counted. Any new per-user table goes in `deleteUserData` (`src/services/accounts.ts`).
- Log errors with `errSummary(err)`, never the raw error. Never send `err.message` to clients, since Prisma messages include query data.
- CORS allows `CLIENT_ORIGIN` and its `www.` variant, with credentials.

## Code style
Trending: nothing quoted on the site, ever. Report text, AI quotes and news headlines are stored for review and never served; `/log?tab=trending` returns outlet + article link, or channel + show + air date for TV (plain text, never a video or GDELT PDF link), only.

Tabs, single quotes, print width 120. Comments explain *why*. Add a Prisma migration for every schema change. Never edit an applied migration.

## Env (names only, see `.env`)
`DATABASE_URL`, `JWT_SECRET`, `CLIENT_ORIGIN`, `CONGRESS_GOV_API_KEY`, `CURRENT_CONGRESS`, `FEC_API_KEY`, `FIVECALLS_API_KEY`, `YOUTUBE_API_KEY`, `ANTHROPIC_API_KEY`, `RESEND_API_KEY`, `EMAIL_FROM`, `TURNSTILE_SECRET_KEY`, `PORT`, `TRENDING_SHOW_VERIFIED_LINKS` (default off: serve verified news links in Trending only after `npm run links:review` has been hand-checked)
