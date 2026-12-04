# volexplorer — build plan

Status: draft, 2026-12-03. This plan combines the four research docs in `docs/research/` with the stack decisions made since:
- Next.js on Vercel, with Supabase.
- Open-source charts.
- Data may run about an hour behind real time.
- Free data sources.
- The surface updates itself as new prints arrive.
- Hosted at the root of the user's domain, inferredintuition.com.

Where this plan disagrees with a research doc, this plan wins. §13 lists those overrides.

The UI reference is `prototype/volexplorer.html` ([published prototype](https://claude.ai/artifact/PovDota52oFEvKX3cD3j3o)). Its data is simulated; its pricing math is real and carries over to `packages/quant`.

---

## 1. What we're building

volexplorer is a TradingView-style workstation for OTC FX options. Its inputs are:
- every FX option print the CFTC swap data repositories publish, which in practice means DTCC;
- intraday spot;
- central-bank rates.

From each print it backs out an implied vol. Those vols drive a vol surface per currency pair that updates itself as prints arrive. Greeks are shown under four models. Everything can be replayed: a single "as-of" control drives every panel across the day or across two years of daily history.

It is deliberately **about an hour behind real time**. That buys three things:
- **Cheap infrastructure:** scheduled batch jobs instead of always-on processes.
- **Free data:** no paid live feeds.
- **A cleaner surface:** about 23% of option prints are legally published 30 minutes late (`01-sdr-data.md` §5.2). Waiting for them means the surface settles once instead of being revised.

## 2. Decisions

| Area | Decision | Notes |
|---|---|---|
| App | **Next.js (App Router) on Vercel** | Charts are client components. Route handlers run the ingest and compute jobs. |
| Database, realtime, storage | **Supabase**: Postgres, Realtime, Storage, Auth, Vault | New project, region `us-east-1`. That puts it next to Vercel's default region `iad1` and DTCC's S3 bucket. |
| Scheduler | **Supabase `pg_cron` + `pg_net`**, calling Vercel route handlers | Vercel Hobby schedules fire within a fixed 15-minute window. `pg_cron` runs every N seconds on any plan. Calls are authenticated with a secret stored in Vault. |
| Quant code | **TypeScript only**, in `packages/quant` | Shared by the server jobs and a browser web worker. It is the prototype's math (GK, IV solver, smile, VV, SABR + Bartlett, finite-difference greeks) plus a Kalman filter. Heston and local vol are deferred (§6). |
| Charts | **Apache ECharts 6.1 + echarts-gl 2.1** for everything | Apache-2.0 and MIT. Candles with linked panes, smile, term structure, heatmap and the 3D surface in one theme system, with no TradingView dependency. KLineChart 10.1 (Apache-2.0) is the fallback if drawing tools become important. |
| Latency | Surface **settles 45 minutes behind real time**. A provisional head updates every 5 minutes. | See §5.4. |
| Domain | **inferredintuition.com** (root), served by Vercel | DNS is on Cloudflare (free plan, no records yet). Add the domain to the Vercel project, then create the records Vercel asks for in Cloudflare as **DNS only (grey cloud)** so Vercel can issue TLS certificates. `www` redirects to the root. |
| Access | **Private, behind Supabase Auth**, until licensing is cleared | DTCC's site terms and the free data feeds' terms only cover personal use (§11). |

## 3. Data sources (all free for v1)

| Input | Source | Cadence | Use | Caveats |
|---|---|---|---|---|
| FX option prints | **DTCC PPD**, a public S3 bucket `kgc0418-tdw-data-0`. Slice files `cftc/slices/CFTC_SLICE_FOREX_{Y}_{M}_{D}_{n}.zip`; EOD files `cftc/eod/CFTC_CUMULATIVE_FOREX_{Y}_{M}_{D}.zip`. | Slices publish every ~20 s; we drain them every 5 min. EOD lands ~00:15 UTC. | All prints. About 480 a day for EURUSD, 380 for USDJPY, 155 for GBPUSD. | No API key, but the terms forbid automated scraping and redistribution without written consent. **History is a rolling ~2 years, so archive now** (§10, Phase 0). |
| Spot, primary | **TrueFX** unauthenticated snapshot (10 majors, ms timestamps) | Polled **every 10 s** | Spot at each print's execution time. 10-second resolution keeps 1W ATM IV error to about 0.05–0.08 vol. | No published data licence. Personal use. |
| Spot, refinement and backfill | **Dukascopy** hourly tick files | Hourly; backfill runs once, locally | Final-pass spot for prints, and history for the backfill | Throttled for scripts (HTTP 429/503), no published licence. Optional: the pipeline works without it. |
| Spot, fallback | **Twelve Data** free tier (1-minute bars, 800 requests a day) | Hourly | Filling gaps when TrueFX is down | Short-dated prints get a wider error budget (`03` §2.3). |
| Rates | **Central banks**: SOFR, €STR, SONIA, TONA, SARON, CORRA, AONIA | Daily | Discounting and forwards | Free, no key. The SNB publishes SARON about 10 days late. |
| Forwards | **Rate differential + a per-pair basis setting** | Daily | Forward = S·exp((r_d − r_f)τ), adjusted for basis | There is no free G10 forward-points source. The JPY basis biases 1Y IV by about 0.5 vol and creates a false RR if ignored (`02` §3.5). Upgrade path: CME FX futures via Databento. |
| Anchor vols (later) | CME options on FX futures (Databento), or CVOL or TFS-ICAP | Daily | Prior for tenors with no prints, and a validation check | Paid. Not in v1. |

## 4. Pipeline

### 4.1 Scheduled jobs (`pg_cron` → `pg_net` POST → `app/api/jobs/[job]/route.ts`)

| Job | Cadence | What it does |
|---|---|---|
| `spot-poll` | 10 s | Fetch the TrueFX snapshot and insert into `spot_ticks`. A per-minute rollup writes `spot_1m`. Ticks are kept for 7 days. |
| `sdr-slices` | 5 min | Download every new slice from `next_n` onward until S3 returns 403, about 15 slices per run. Store each raw zip in Storage, then parse, normalize and upsert the events. Every hour, check the listing endpoint for gaps. |
| `surface-step` | 5 min, right after `sdr-slices` | Advance the settled Kalman state to now − 45 min, rebuild the provisional head to now, and write snapshots. Realtime then pushes them to open dashboards. |
| `rates-daily` | Daily, 21:00 UTC | Fetch the seven overnight rates and recompute each pair's forward settings. |
| `sdr-eod` | 00:45 UTC, retried every 15 min until present | Ingest the EOD file, which is authoritative for the day. Reconcile slice-only and missing IDs, then run the RTS-smoothed EOD surface. |
| `sdr-reposts` | Daily | Send conditional GETs (by ETag) for the last 30 EOD files. If one changed, re-ingest that day and log the difference. |
| `retention-watch` | Weekly | Probe the oldest available EOD and slice dates, and check the bucket name. |

Each run handles at most a few minutes of data, so it stays small against Vercel function limits. Every job is **idempotent**: keys come from the dissemination ID and the file name plus ETag, and each run writes a row to `ingest_runs`.

### 4.2 From SDR row to usable print (`01` §4, §5, §9.5; `03` §1–2)

1. **Lifecycle.** Dedupe on `dissemination_id`. Resolve corrections, cancels and terminations to the original trade through the original-ID column.
2. **Filter to vanillas.** Keep European and American vanilla calls and puts. Barriers and digitals arrive without their terms, so they are excluded. NDOs are kept and flagged.
3. **Orient the trade.**
   - Read the pair from the two notional legs, not from the pair labels, which are unreliable.
   - When a print is reported from the other currency's side, invert the strike and swap call and put.
   - About 8% of rows have contradictory put/call labels. Fix them using leg2 ÷ leg1 ≈ strike, or drop them.
4. **Caps.** A notional ending in `+` is capped, but the premium never is, so premium ÷ notional is wrong. Keep these prints for flow analytics only, and **exclude them from IV**.
5. **Packages.** About 60% of prints carry the package flag, and there is no package ID.
   - Group legs on `(exec_ts, pair, expiry)` and store the key, but don't fully trust it.
   - Single-leg packages are delta-exchanged trades, and their IV is fine.
   - Legs with **identical premiums** were split 50/50 from one package price (common in MXN). Give them a very wide error band.
6. **Implied vol.**
   - Spot = TrueFX mid at the execution time, interpolated between 10-second snapshots.
   - Forward from rates plus basis, using two clocks: option expiry for vol and spot-to-delivery for discounting.
   - Solve with bounds checks, using the prototype's Newton-bisection solver.
   - Store the IV and a **per-print error budget** `s_σ`, built from notional rounding, the spot timing window, rates uncertainty and a bid/offer term (`03` §2.3).
7. **Status.** A print starts as `provisional`. It becomes `final` once its hour's Dukascopy ticks have refined the spot (when available) and the EOD file has confirmed it.

## 5. Self-updating surface (`03` §3)

### 5.1 State
For each pair, the filter tracks five quoted values at each of 8 tenors (1W, 2W, 1M, 2M, 3M, 6M, 9M, 1Y):
- **ATM** vol;
- **RR25** and **RR10**, the 25Δ and 10Δ risk reversals;
- **BF25** and **BF10**, the 25Δ and 10Δ butterflies.

That makes a 40-number state x, quoted in the pair's market delta convention, plus a 40×40 covariance P. The prototype's smile (a quartic in call delta through those five points) is **linear in x**. Interpolation across tenors is linear in total variance, so it is linearized once per print (EKF). At these sizes, each print's update costs microseconds in TypeScript.

### 5.2 How each print moves the surface
- **Prediction step.** Between prints, x evolves as `x ← x + B·Δln S`, so the surface follows spot through the spot–vol coupling B. Uncertainty grows as `P ← P + Q·Δt_business`.
  - Tenors that haven't traded drift toward wider uncertainty, so the next print moves them more. That is the recency effect.
  - Q is scaled up overnight, at weekends and on event days.
- **Measurement step.** Each accepted print is one scalar update with observation noise R = `s_σ²`.
  - Large tickets on longer tenors are trusted more; small tickets, 50/50-split legs and 1W prints with uncertain spot are trusted less. **No ad-hoc notional weights.**
  - The update uses the Joseph form for numerical stability.
- **Outlier gate.** A print whose innovation is more than 4σ is logged but not applied. Running innovation statistics re-estimate the spread term in R over time.
- **Neighbouring tenors.** A 7-week print moves 1M and 2M through the interpolation weights in H, and the cross-tenor correlations in Q carry it further.

### 5.3 Outputs
- **Event log.** For every applied print, store (x⁺, diag P, innovation). This makes exact replay possible, and lets the UI animate "this print moved the 1M 25Δ put up 0.18".
- **Snapshots.**
  - Every 5 minutes: pillars, ±1σ and a staleness flag per tenor. The UI greys out stale tenors and draws bands on the RR and BF lines.
  - **EOD at 17:00 New York**, in two versions: *filtered* (what was known at the time) and *RTS-smoothed* (the best estimate, used for long history).
- **Arbitrage checks** on every snapshot (`03` §3.7):
  - butterfly: density ≥ 0;
  - calendar: total variance non-decreasing in T.

  A failing snapshot is flagged rather than hidden.

### 5.4 Late prints: the settle window
Prints are processed in **execution order**, but they **arrive** up to ~30 minutes late, and a few arrive 24 hours late. Each `surface-step` run therefore:
1. advances the **settled** state up to now − 45 min and saves it;
2. replays from that settled state to now to build a **provisional** head, discarded on the next run.

The UI shows the settled surface by default and the provisional head as a lighter overlay. Prints more than 45 minutes late update the EOD smoothing pass only.

## 6. Models and greeks (`03` §4)

| Model | Spot dynamics | Role |
|---|---|---|
| GK, sticky strike (R=1) | Smile vol fixed at strike | Baseline |
| GK, sticky delta (R=0) | Smile moves with spot | The FX market convention |
| SABR β=1, Bartlett delta (R≈2) | Stochastic vol; α moves with F through ρν | Smile-consistent model, closed form. ρ and ν become regime time series. |
| Vanna–volga pillar view | — | Shows any option or flow as ATM, RR and BF vega per tenor |

- **R slider, 0 to 2:** blends the three dynamics using one delta formula, Δ = Δ_BS + (𝒱/S)(R−1)∂σ/∂ln K. A marker shows the empirical R estimated from our own EOD history (`03` §5.9). Flat-ATM GK stays as a reference line.
- **Greeks:** delta (spot, forward, premium-adjusted), gamma, vega, vanna, volga, theta, charm. All are finite differences on each model's own pricer, checked against GK closed forms in tests.
- **Conventions table per pair** (`03` §1.7):
  - Premium-adjusted delta where the premium is paid in CCY1 (USDJPY, USDCAD, USDCHF).
  - Delta switches to forward delta beyond 1Y.
  - ATM is delta-neutral (ATM-DNS).
- **Deferred:**
  - Heston: it fit a 1W–1Y smile only to 0.28 vol RMS in testing. Keep it as a daily parameter-history panel later.
  - Dupire local vol: for barriers later.

  Either can run later as a Vercel Python function or a small worker.
- **Aggregates without direction** (`03` §5):
  - notional heatmaps;
  - an open-interest proxy from the lifecycle-resolved outstanding notional;
  - "big expiries";
  - RR/BF time series;
  - realised vs implied;
  - term-structure slope.

  Gamma and vega exposure profiles appear only behind an explicit "assume clients are long" switch, labelled as an assumption.

## 7. Supabase schema (first migration, sketch)

```sql
-- raw provenance
sdr_files(file_name text pk, kind text check (kind in ('slice','eod')), day date, n int,
          etag text, sha256 text, row_count int, storage_path text, fetched_at timestamptz)
-- one row per disseminated record (key columns only; raw zip lives in Storage)
sdr_events(dissemination_id text pk, original_id text, root_id text, action text, event_type text,
           exec_ts timestamptz, dissem_ts timestamptz, file_name text references sdr_files,
           product text, row_sha256 text)
-- normalized options, the analytic unit
option_prints(dissemination_id text pk references sdr_events, root_id text, pair text,
              is_call bool, strike numeric, expiry_ts timestamptz, delivery_date date,
              notional_base numeric, capped bool, premium numeric, premium_ccy text,
              package_flag bool, package_key text, split_premium bool, flags int,
              spot_exec numeric, spot_src text, fwd numeric, iv real, iv_err real,
              surf_vol real, innovation_z real, applied bool, status text)   -- provisional|final
spot_ticks(pair text, ts timestamptz, bid numeric, ask numeric, src text, primary key (pair, ts))  -- 7-day TTL
spot_1m(pair text, ts timestamptz, o numeric, h numeric, l numeric, c numeric, src text, primary key (pair, ts))
rates_daily(ccy text, d date, rate real, src text, primary key (ccy, d))
kf_state(pair text pk, settled_through timestamptz, x real[], p real[], model_version text)
surface_snapshots(pair text, ts timestamptz, kind text,              -- intraday|eod_filtered|eod_smoothed
                  settled bool, x real[], sd real[], stale bool[], arb_flags int, model_version text,
                  primary key (pair, ts, kind))
kf_events(pair text, exec_ts timestamptz, dissemination_id text, dx real[], z real, primary key (pair, exec_ts, dissemination_id))
ingest_runs(id bigserial pk, job text, started timestamptz, finished timestamptz, ok bool, stats jsonb)
```

- **RLS** on every table. Signed-in users can read; only the service role, used by the route handlers, can write.
- **Realtime:** an insert trigger on `surface_snapshots` and `option_prints` broadcasts on the channel `pair:{PAIR}`.
- **Size**, for 6 G10 pairs live: about 3 MB a day, roughly 1.1 GB a year. The 2-year options backfill adds about 0.5–1 GB, and the raw zip archive about 2 GB. **The free tier (500 MB database, 1 GB storage) is enough for development. History needs Supabase Pro ($25/month: 8 GB database, 100 GB storage)**, or the raw archive can go to Cloudflare R2's free 10 GB.

## 8. Frontend

The screen keeps the prototype's layout, rebuilt in Next.js with ECharts:

- **Main chart:** linked ECharts grids for candles with SDR print markers, SDR notional, ATM vol, RR/BF with ±1σ bands, and the focus option's greek by model. All panes share one cursor (`axisPointer.link`).
- **As-of control:** a global store (Zustand) holds the as-of time. Replay reads `surface_snapshots` and `kf_events` for the day, so scrubbing never refetches per frame.
- **Lower panels:**
  - echarts-gl surface (plus a change view against a reference time) and a flow heatmap;
  - smile with SABR and VV fits;
  - term structure, greeks table and spot ladder.
- **Right rail:** watchlist, focus option (click a print to load it) and the SDR tape with a provisional/final badge.
- **Live updates:** a Supabase Realtime subscription per pair. A new snapshot animates the surface from the old shape to the new one over about 400 ms.
- **Client-side greeks:** a web worker runs `packages/quant` for the R slider, ladder and what-if edits. The research measured 1,000 options × 200 spot points at about 12 ms.
- **Auth:** Supabase Auth, email + password (originally magic link; switched because the built-in mailer only reaches org members). One allow-listed email until licensing is settled; a trigger on `auth.users` refuses other sign-ups.

## 9. Repo layout

```
apps/web/                 Next.js app (App Router)
  app/(dash)/[pair]/      dashboard route
  app/api/jobs/[job]/     cron-invoked job handlers (secret-checked)
  components/charts/      ECharts wrappers (candles+panes, surface, smile, term, heatmap)
  workers/greeks.worker.ts
packages/quant/           GK, IV, smile, VV, SABR, greeks, Kalman, conventions (+ tests with golden values)
packages/sdr/             DTCC fetch, parse (110-column CSV), normalize, lifecycle
supabase/migrations/      schema, RLS, cron schedules, realtime triggers
scripts/backfill/         one-off local scripts: DTCC EOD archive, Dukascopy history
prototype/                the HTML design prototype (reference only)
docs/                     PLAN.md, research/
```

## 10. Roadmap

**Phase 0: archive and scaffold (this week).**
- **Urgent, because DTCC drops a day of history every day:** run `scripts/backfill/dtcc-eod` locally and mirror every EOD zip from 2024-12-01 to today. That is about 735 files and about 2 GB, fetched with 4 or fewer concurrent requests.
- Set up the Next.js + Supabase monorepo, the Supabase project, Vault secrets, and the domain on Vercel.
- Move the prototype's math into `packages/quant`, with the textbook golden tests already run for this plan: GK, put-call parity, IV round-trip, finite-difference vs closed-form greeks, VV pillar repricing.
- *Done when* the archive is complete with checksums, `pnpm test` passes, and the empty app deploys to the domain behind auth.

**Phase 1: EOD MVP, EURUSD.**
- `sdr-eod` ingest plus normalization.
- IVs from the backfilled spot.
- The daily Kalman filter + RTS-smoothed EOD surfaces for the 2-year history.
- Pages: smile, term structure, history charts (ATM, RR, BF), tape.
- *Done when:*
  - at least 85% of eligible (uncapped, non-split) EURUSD vanillas get an IV;
  - EOD surface RMSE against applied prints is under 0.3 vol;
  - there are no calendar or butterfly arbitrage flags on 95% of days.

**Phase 2: intraday, about an hour behind.**
- `spot-poll`, `sdr-slices` and `surface-step` with the settle window.
- Realtime push and the replay scrubber.
- *Done when* the settled surface is never more than 50 minutes behind during market hours, and replay of any past hour shows only prints that had been disseminated by then. That second check is tested automatically.

**Phase 3: models and breadth.**
- Six G10 pairs.
- The four models and the R slider, greeks over time, spot ladder, flow map and big expiries.
- *Done when:*
  - the model deltas match `03` §4.2's reference table to within 0.5 delta;
  - the client worker recomputes the ladder in under 50 ms.

**Phase 4: hardening.**
- Repost and retention watchers, alerts (for example, a stale tenor or an RR move greater than Nσ), and a status page from `ingest_runs`.
- Optional anchor vols from Databento.
- Decide whether to go public (§11).

## 11. Licensing (read before making anything public)

- **DTCC's site terms** allow personal use. They forbid automated scraping and redistribution "without written consent", even though CFTC §43.3(c)(2) requires the data to be free.
  - The plan polls DTCC's public S3 bucket, which other open-source projects also do, and keeps the app private.
  - **Before any public launch on inferredintuition.com:** email `marketingcommunications@dtcc.com` for written permission, or get a legal review. Showing derived analytics only (surfaces, aggregates) rather than raw prints lowers the risk but doesn't remove it.
- **TrueFX, Dukascopy and Twelve Data:** personal-use terms or no published licence. A public site needs a display-licensed spot feed. Massive (formerly Polygon.io) business tiers are about $2–4k a month and up (`02` §5.3).
- **Vercel Hobby** is for non-commercial use only.

## 12. Open questions

1. ~~Domain~~ **Decided:** inferredintuition.com, at the root, with DNS on Cloudflare. A Supabase custom domain (for example `api.inferredintuition.com`) needs Supabase Pro plus the custom-domain add-on. It isn't needed, because the app can call the default Supabase URL.
2. **Private or public?** This drives §11, plus the data and hosting costs.
3. **Supabase Pro ($25/month)** when the history backfill starts, or Cloudflare R2 for the raw archive and the free tier for now?
4. **ICE Trade Vault:** reading its share needs a token that counts as accepting ICE's terms. It is probably unnecessary, since DTCC carries nearly all FX options.
5. **Pairs:** G10 six for v1. EM pairs (MXN, BRL) are popular in the SDR data, but premiums split 50/50 across package legs are common there.
6. **Exercise style:** register for the free ANNA DSB UPI lookup to get it?

## 13. Where this overrides the research docs

| Research recommendation | Plan | Why |
|---|---|---|
| Python, FastAPI, DuckDB/Parquet on a VPS (`04`) | Next.js, Vercel, Supabase Postgres, TypeScript quant | User's stack choice. An hour of latency means scheduled jobs, so no always-on process is needed. |
| Lightweight Charts, ECharts and Plotly (`04` §3) | ECharts + echarts-gl only | User asked for an open-source alternative to TradingView. One library, one theme system. |
| Poll slices every 15 s (`01` §9.1) | Every 5 min, draining the backlog | An hour of latency is acceptable, and late reports run to 30 minutes anyway. |
| Spot at ≤1 s (`03` §2.3) | TrueFX every 10 s, with Dukascopy ticks as an optional final pass | Free. The error budget absorbs the residual (≈0.05–0.08 vol on 1W ATM). |
| Python Kalman/SSVI fitting (`03` §3) | TypeScript Kalman on pillars. SSVI, Heston and local vol deferred. | Keeps one language. The pillar filter is what drives the dashboard. |
