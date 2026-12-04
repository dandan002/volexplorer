# volexplorer

A private, TradingView-style workstation for FX OTC option volatility. Public swap-data-repository
prints (DTCC, CFTC FX) are turned into implied vols, then a Kalman filter keeps a pillar surface
per pair up to date, about an hour behind the market. Greeks are computed under several models,
and a replay scrubber shows the surface as it was known at any past time.

Design and reasoning: [`docs/PLAN.md`](docs/PLAN.md) and `docs/research/`. The visual reference is `prototype/volexplorer.html`.

> **Licensing.** DTCC's site terms allow personal use only. Keep the app private, and never commit
> raw SDR files (`data/` is git-ignored). Read plan §11 before making anything public.

## Layout

```
apps/web/            Next.js 16 app: dashboard, data API, email + password auth, /api/jobs/<job> for pg_cron
packages/quant/      Garman–Kohlhagen, IV, delta conventions, smile, Kalman, SABR, vanna–volga, greeks
packages/sdr/        DTCC fetch, CSV parse, normalization, lifecycle folding
packages/market/     spot (TrueFX, Twelve Data, FXCM, Dukascopy), overnight rates, forwards
packages/engine/     print pricing, intraday/EOD surface steps, Postgres I/O, the scheduled jobs
supabase/migrations/ schema, RLS + Realtime, pg_cron schedules, storage bucket
scripts/backfill/    one-off local scripts: DTCC EOD archive, spot history, history load
```

## Local development

Needs Node ≥ 22.12, pnpm 10 and a local PostgreSQL 16+ (`initdb`/`pg_ctl` on the PATH).

```sh
pnpm install
pnpm test                 # quant, sdr, market and engine tests (DB tests run when the local DB is up)
pnpm typecheck
pnpm db:local             # Postgres on :54329 with a Supabase stand-in (roles, auth.jwt, realtime) + migrations
```

Run the app without Supabase Auth (local only; `AUTH_MODE=none` is ignored on Vercel):

```sh
cd apps/web
AUTH_MODE=none DATABASE_URL=postgres://postgres@127.0.0.1:54329/volexplorer pnpm dev
```

Jobs can be run by hand against any database:

```sh
JOBS_SECRET=dev ... pnpm dev
curl -X POST -H 'authorization: Bearer dev' localhost:3000/api/jobs/rates-daily
curl -X POST -H 'authorization: Bearer dev' 'localhost:3000/api/jobs/sdr-eod?date=2026-12-02'
```

## Jobs

pg_cron calls `POST /api/jobs/<job>` through pg_net, with a bearer secret taken from Vault. All jobs are idempotent and log to `ingest_runs`.

| Job | Schedule (UTC) | What it does |
|---|---|---|
| `spot-poll` | every 10 s | TrueFX snapshot → `spot_ticks`, rolled into `spot_1m` |
| `sdr-slices` | every 5 min | new DTCC intraday slices → prints, corrections, lifecycle; hourly gap check against the listing |
| `surface-step` | every 5 min (+2) | prices new prints, advances the settled filter to now − 45 min and writes a provisional head; broadcasts on `pair:{PAIR}` |
| `spot-gapfill` | hourly | Twelve Data minutes TrueFX missed (optional key) |
| `rates-daily` | 21:00 | SOFR, €STR, SONIA, TONA, SARON, CORRA, AONIA; daily spot bars; tick retention |
| `sdr-eod` | 00:45, retried to 05:45 | authoritative EOD file, final pricing, daily filter + RTS smoother |
| `sdr-reposts` | 06:30 | conditional GETs on the last 30 EOD files; re-ingests any DTCC regenerated |
| `retention-watch` | Mondays 07:00 | checks how far back DTCC still serves files, and the bucket name |

## Deploy: Supabase + Vercel + Cloudflare

### 1. Supabase project
1. Create the project in **us-east-1**, close to DTCC's bucket and Vercel's `iad1`.
2. Apply the migrations in order. Either:
   - run `supabase link` then `supabase db push`, or
   - paste each file from `supabase/migrations/` into the SQL editor.

   The migrations create the schema and RLS, the `sdr-raw` private bucket, and the pg_cron schedules. pg_cron and pg_net are enabled by the migration.
3. Create the two Vault secrets in the SQL editor. They are not stored in git:
   ```sql
   select vault.create_secret('https://inferredintuition.com', 'app_url');
   select vault.create_secret('<random 32+ chars>', 'jobs_secret');   -- same value as JOBS_SECRET on Vercel
   ```
   Give the app's login role (created by the migrations, RLS-bypassing but limited to the `public` tables) a password:
   ```sql
   alter role volexplorer_app with login password '<random>';
   ```
4. Allow-list your email. RLS, the app and the sign-up trigger all check this table:
   ```sql
   insert into public.allowed_users (email) values ('<your email>');
   ```
5. Set up Auth (email + password):
   1. **Authentication → Sign In / Providers:** leave "Allow new users to sign up" on. A database trigger (migration `20261204000001`) refuses any sign-up whose email is not in `allowed_users`, even when the Auth API is called directly.
   2. **Authentication → Sign In / Providers → Email:** turn off "Confirm email". Supabase's built-in mailer only delivers to members of your Supabase organization, so a confirmation email to any other address fails. Leave it on only if you set up custom SMTP.
   3. **URL Configuration** (only used for confirmation links): Site URL `https://inferredintuition.com`, Redirect URL `https://inferredintuition.com/auth/callback`.
   4. Open the site, choose **Create account**, and sign up with the allow-listed email.
6. **Realtime:** the migration already adds the private-channel policy. Optionally, under Realtime settings, turn off public channel access.

Free-tier limits are enough for live data. The two-year history needs Supabase Pro (plan §6).

### 2. Vercel project
1. Import the GitHub repository and set **Root Directory** to `apps/web`. The framework is detected as Next.js and the install uses pnpm.
2. Set the environment variables listed in [`apps/web/.env.example`](apps/web/.env.example) for Production:
   - `DATABASE_URL`: the transaction pooler URL, port 6543, as the app role: `postgres://volexplorer_app.<project-ref>:<password>@<pooler-host>:6543/postgres`. The pooler host is under **Connect** in the Supabase dashboard. Copy it rather than guessing: the shard number in `aws-N-<region>` varies by project, and the wrong shard answers `tenant/user <role>.<ref> not found`.
   - `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`
   - `SUPABASE_SERVICE_ROLE_KEY`
   - `JOBS_SECRET`
   - optionally `TWELVEDATA_API_KEY`
3. Set the function region to `iad1`. Job routes run up to 60 s.
4. Watch **Usage** on the Hobby plan: `spot-poll` runs every 10 s (≈260k invocations a month). If active CPU gets tight, slow it down in the SQL editor:
   ```sql
   select cron.alter_job((select jobid from cron.job where jobname = 'spot-poll'), schedule := '30 seconds');
   ```

### 3. Domain (Cloudflare DNS)
1. Add `inferredintuition.com` and `www.inferredintuition.com` to the Vercel project.
2. In Cloudflare DNS, create the records Vercel shows for the project (its domain settings list them). In December 2026 these were:
   - `A @ 216.198.79.1` and `A @ 64.29.17.1`
   - `CNAME www <project-specific>.vercel-dns-017.com` (the older `cname.vercel-dns.com` also works)

   Both must be **DNS only (grey cloud)**, so Vercel issues and renews the certificate.
3. Set SSL/TLS mode to "Full (strict)" if any record is ever proxied.

### 4. History backfill (run locally, once)
DTCC keeps about two years online and drops a day every day, so mirror the EOD archive first:

```sh
pnpm backfill:eod                                 # → data/dtcc/eod/*.zip + manifest.jsonl + SHA256SUMS (≈2 GB)
DATABASE_URL=<direct or session-pooler URL> pnpm backfill:spot     # FXCM weekly 1m candles (add --source dukascopy for gaps)
DATABASE_URL=<...> pnpm backfill:history          # rates → ingest → pricing → daily filter + RTS per trade date
```

- Re-run `pnpm backfill:eod` at any time to top up; it skips files it already has, and `--verify` re-checks checksums.
- `backfill:history --archive supabase` also uploads the raw zips to the private bucket.
- Each step has a `--skip-*` flag. Re-runs are idempotent.

## Data sources

| Data | Source | Notes |
|---|---|---|
| Option prints | DTCC PPD, CFTC FX slices and EOD files | public S3 bucket; personal use |
| Spot, live | TrueFX | gap-filled from Twelve Data |
| Spot, history | FXCM weekly candles, Dukascopy ticks | Dukascopy throttles scripted downloads; the script skips and re-tries hours |
| Overnight rates | NY Fed, ECB, BoE, BoJ, SNB, BoC, RBA | fixing in force the day before the trade (no look-ahead) |

No personal details are sent to any provider; requests use a generic client name.
