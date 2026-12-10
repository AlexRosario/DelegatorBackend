# Delegator — backend

The API and data pipeline behind [Delegator](https://delegatorus.org), a civic app where people follow federal bills, see their members of Congress, vote on bills and contact their reps.

The backend ingests bills, members and roll-call votes from congress.gov, resolves users to their congressional district, stores user votes and comments, and serves the frontend (repo **DelegatorFrontEnd**). Production runs on Railway at `api.delegatorus.org`.

## Tech stack

Node 24 · Express 4 · TypeScript · Prisma 6 · PostgreSQL · node-cron · zod · JWT (httpOnly cookie) · Anthropic SDK · Resend · Cloudflare Turnstile

## Getting started

Requirements: Node 24 and a PostgreSQL database.

```bash
npm install
# create .env (see below)
npm run migrate:dev    # apply migrations to your database
npm run dev            # http://localhost:8080
```

The server seeds itself on first boot. If the Wire has no sources, it runs a source sync and ingest. If there are no bill events, it backfills the current Congress. Both run in the background. The daily cron fills in bills and members, or you can run `npm run ingest:bills:dev` and `npm run ingest:members:dev`.

### Environment variables

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string |
| `JWT_SECRET` | Signs session tokens |
| `CLIENT_ORIGIN` | Frontend URL for CORS (default `http://localhost:5173`; its `www.` variant is also allowed) |
| `APP_ORIGIN` | Base URL for links in emails, i.e. this API's public URL (default `http://localhost:8080`) |
| `PORT` | Defaults to `8080` |
| `CONGRESS_GOV_API_KEY` | congress.gov API |
| `CURRENT_CONGRESS` | Congress number to ingest (default `119`) |
| `FEC_API_KEY` | Campaign finance / donor data |
| `FIVECALLS_API_KEY` | 5 Calls rep lookup |
| `YOUTUBE_API_KEY` | Optional: resolves legacy YouTube usernames to channel ids during Wire sync |
| `ANTHROPIC_API_KEY` | AI bill summaries |
| `RESEND_API_KEY`, `EMAIL_FROM` | Verification email |
| `TURNSTILE_SECRET_KEY` | Sign-up bot check |

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Run the server with ts-node |
| `npm run build` | Compile TypeScript and generate the Prisma client |
| `npm start` | Apply migrations, then run the compiled server (production) |
| `npm run migrate:dev` | Create and apply a new migration |
| `npm run migrate:deploy` | Apply pending migrations |
| `npm run ingest:bills` / `ingest:members` | One-off bill or member ingest (`:dev` variants use ts-node) |
| `npm run ingest:backfill` | Backfill older bills |
| `npm run reconcile:delegations` | Re-check each user's reps against the current roster |
| `npm run backfill:rollcalls` / `backfill:titles` | Backfill roll calls or bill titles |
| `npm run wire:sync` / `wire:ingest` | Refresh Wire sources or pull new posts |

## Scheduled jobs

Every job runs inside the server process (Eastern time), and each has a guard that skips a run if the previous one is still going.

| When | Job |
|---|---|
| Daily 07:00 | Snapshot of congress.gov most-viewed bills (also on boot if today's is missing) |
| Daily 08:00 | Bill ingest → member ingest → roll-call vote sync → delegation reconcile |
| Daily 09:30 | Wire source sync |
| Hourly :15 | Wire post ingest |

## Project structure

```
server.ts           app setup, roll-call XML proxy, cron jobs, first-boot seeding
src/
  router/           routes by area: auth, bill, vote, rep, contact, wire, log, prefs, location, external/
  services/         business logic and API clients (congress.gov, FEC, districts, AI summaries, email…)
  ingestion/        fetch → normalize → upsert for bills, members, roll calls
  workers/          scheduled and manual jobs
  wire/             social feed sources and ingest
  utils/            auth, rate limiting, safe error logging
  zodSchema.ts      request validation
prisma/
  schema.prisma     data model
  migrations/       PostgreSQL migration history
```

## Privacy and security

- The session JWT lives in an httpOnly cookie and signs only `{id, username}`.
- Personal data (address, district, email) stays on the server behind authenticated routes.
- Votes and messages count as political opinions. They're only ever shown publicly as aggregates.
- Errors are logged in redacted form (`errSummary`) and never echoed back to clients.
- Sign-up and sign-in are rate-limited, and sign-up uses Turnstile.
