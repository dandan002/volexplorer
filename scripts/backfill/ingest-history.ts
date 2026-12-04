/**
 * Load the mirrored DTCC EOD archive into the database and build the daily surface history
 * (plan §10, Phase 1). Run after `backfill:eod` and `backfill:spot`. Every step is idempotent, so
 * re-running after an interruption picks up where it stopped.
 *
 *   DATABASE_URL=... pnpm backfill:history [--from 2024-12-01] [--to yesterday] [--dir data/dtcc/eod]
 *        [--pairs EURUSD,...] [--archive none|fs:<dir>|supabase] [--window 10]
 *        [--skip-rates] [--skip-ingest] [--skip-pricing] [--skip-surfaces]
 *
 * Steps, in order:
 *   1. central-bank overnight fixings for the range (SOFR, €STR, SONIA, TONA, SARON, CORRA, AONIA);
 *   2. ingest each EOD file in date order (lifecycle events across days need that order);
 *   3. price every print (IV, error budget, eligibility);
 *   4. daily Kalman filter + RTS smoother per trade date → kf_daily and EOD surface snapshots.
 * --archive supabase also uploads each raw zip to the private sdr-raw bucket
 * (needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  connect,
  eodSurfaces,
  fsStore,
  getCursor,
  ingestSdrFile,
  nullStore,
  pricePending,
  setCursor,
  supabaseStore,
  supportedPairs,
  tradeDates,
  upsertRates,
  type BlobStore,
} from '@volexplorer/engine';
import { fetchRates, type RateCcy } from '@volexplorer/market';
import { addDays } from '@volexplorer/quant';
import { eodFileName } from '@volexplorer/sdr';
import { args, dates, log, need, retry, yesterday } from './common';

const a = args();
const sql = connect(need(process.env.DATABASE_URL ?? a.db, 'DATABASE_URL'), 3);
const dir = resolve(a.dir ?? 'data/dtcc/eod');
const pairs = supportedPairs(a.pairs?.split(','));
const to = a.to ?? yesterday();
const from = a.from ?? addDays(to, -730);
const window = Number(a.window ?? 10);
const RATE_CCYS: RateCcy[] = ['USD', 'EUR', 'GBP', 'JPY', 'CHF', 'CAD', 'AUD'];

function store(): BlobStore {
  const s = a.archive ?? 'none';
  if (s === 'none') return nullStore;
  if (s === 'supabase') return supabaseStore(need(process.env.NEXT_PUBLIC_SUPABASE_URL, 'NEXT_PUBLIC_SUPABASE_URL'), need(process.env.SUPABASE_SERVICE_ROLE_KEY, 'SUPABASE_SERVICE_ROLE_KEY'));
  if (s.startsWith('fs:')) return fsStore(resolve(s.slice(3)));
  throw new Error(`unknown --archive ${s}`);
}

const manifest = new Map<string, { etag: string | null; lastModified: string | null }>();
if (existsSync(join(dir, 'manifest.jsonl'))) {
  for (const line of readFileSync(join(dir, 'manifest.jsonl'), 'utf8').split('\n')) {
    if (line.trim()) {
      const e = JSON.parse(line);
      manifest.set(e.file, { etag: e.etag, lastModified: e.lastModified });
    }
  }
}

// 1 · rates
if (!a['skip-rates']) {
  for (const ccy of RATE_CCYS) {
    try {
      const obs = await retry(() => fetchRates(ccy, addDays(from, -45), to));
      log(`rates ${ccy}: ${await upsertRates(sql, obs)} fixings (${obs[0]?.date ?? '—'} → ${obs[obs.length - 1]?.date ?? '—'})`);
    } catch (e) {
      log(`rates ${ccy} FAILED: ${(e as Error).message} — prints needing it stay unpriced until the rates-daily job fills it`);
    }
  }
}

// 2 · ingest
if (!a['skip-ingest']) {
  const st = store();
  let n = 0;
  let missing = 0;
  for (const date of dates(from, to)) {
    const file = eodFileName(date);
    const path = join(dir, file);
    if (!existsSync(path)) {
      missing++;
      continue;
    }
    const m = manifest.get(file);
    const r = await ingestSdrFile(sql, st, { fileName: file, kind: 'eod', day: date, n: null, bytes: new Uint8Array(readFileSync(path)), etag: m?.etag ?? null, lastModified: m?.lastModified ?? null });
    const cur = (await getCursor<{ ingested?: boolean; surfaces?: boolean }>(sql, `eod:${date}`)) ?? {};
    await setCursor(sql, `eod:${date}`, { ...cur, ingested: true });
    n++;
    if (!r.skipped) log(`ingest ${date}: ${r.prints} prints, ${r.corrections} corrections, ${r.lifecycle} lifecycle`);
  }
  log(`ingested ${n} files (${missing} days without a local file)`);
}

// 3 · pricing
if (!a['skip-pricing']) {
  // prints that found no spot on an earlier run get another try (spot history may have been added since)
  const t0 = new Date(from + 'T00:00:00Z');
  const t1 = new Date(addDays(to, 1) + 'T00:00:00Z');
  const re = await sql`update option_prints set priced_at = null
                       where pair in ${sql(pairs)} and reason = 'NO_SPOT' and exec_ts >= ${t0} and exec_ts < ${t1}`;
  if (re.count) log(`re-pricing ${re.count} prints that had no spot`);
  for (const pair of pairs) {
    let total = 0;
    const reasons: Record<string, number> = {};
    for (;;) {
      const s = await pricePending(sql, pair, Date.now() / 1000, 0, 20000);
      total += s.priced;
      for (const [k, v] of Object.entries(s.reasons)) reasons[k] = (reasons[k] ?? 0) + v;
      if (s.priced === 0) break;
    }
    log(`priced ${pair}: ${total}`, JSON.stringify(reasons));
  }
}

// 4 · daily surfaces
if (!a['skip-surfaces']) {
  const days = dates(from, to).filter((d) => tradeDates(d, 1)[0] === d);
  for (const pair of pairs) {
    let rmse = 0;
    let rN = 0;
    let arbFree = 0;
    for (const [i, date] of days.entries()) {
      const e = await eodSurfaces(sql, pair, date, window);
      if (Number.isFinite(e.rmse)) (rmse += e.rmse), rN++;
      if (e.arbFree) arbFree++;
      const cur = await getCursor<{ ingested?: boolean; surfaces?: boolean }>(sql, `eod:${date}`);
      if (cur?.ingested) await setCursor(sql, `eod:${date}`, { ...cur, surfaces: true });
      if (i % 20 === 0 || i === days.length - 1) log(`${pair} ${date}: rmse ${e.rmse.toFixed(3)} arbFree ${e.arbFree} (${i + 1}/${days.length})`);
    }
    log(`${pair}: mean EOD RMSE ${(rmse / Math.max(1, rN)).toFixed(3)} vol, arbitrage-free on ${arbFree}/${days.length} days`);
  }
}
await sql.end();
