import {
  BUCKET_NAME_URL, eodFileName, fetchEod, fetchSlice, fetchSliceListing, parseSliceName, sliceFileName,
} from '@volexplorer/sdr';
import { fetchRates, fetchTrueFx, fetchTwelveData, type RateCcy } from '@volexplorer/market';
import { addDays, isoDate, pairConfig, PAIRS, type PairId } from '@volexplorer/quant';
import {
  finishRun, getCursor, insertTicks, iso, rollupDaily, rollupTicks, setCursor, startRun, upsertBars, upsertRates, type Sql,
} from './db';
import { ingestSdrFile, type IngestStats } from './ingest';
import { pricePending } from './pricing';
import { eodSurfaces, surfaceStep, supportedPairs, tradeDates } from './steps';
import type { BlobStore } from './store';

export interface JobCtx {
  sql: Sql;
  store: BlobStore | null;
  fetch: typeof fetch;
  /** Current time, epoch seconds (injectable for replay tests). */
  now: () => number;
  env: { twelveDataKey?: string };
  pairs?: PairId[];
  /** Stop starting new work after this many seconds (Vercel function limits). */
  budgetSec?: number;
  log?: (msg: string) => void;
  /** Optional explicit date for date-driven jobs (sdr-eod). */
  date?: string;
}

export type JobName =
  | 'spot-poll' | 'sdr-slices' | 'surface-step' | 'spot-gapfill' | 'rates-daily' | 'sdr-eod' | 'sdr-reposts' | 'retention-watch';

export const JOB_NAMES: JobName[] = ['spot-poll', 'sdr-slices', 'surface-step', 'spot-gapfill', 'rates-daily', 'sdr-eod', 'sdr-reposts', 'retention-watch'];

type JobFn = (ctx: JobCtx) => Promise<Record<string, unknown>>;

const RATE_CCYS: RateCcy[] = ['USD', 'EUR', 'GBP', 'JPY', 'CHF', 'CAD', 'AUD'];

function deadline(ctx: JobCtx): () => boolean {
  const t0 = Date.now();
  const budget = (ctx.budgetSec ?? 50) * 1000;
  return () => Date.now() - t0 > budget;
}

/** TrueFX snapshot → spot_ticks, then roll the last two minutes into spot_1m. */
const spotPoll: JobFn = async (ctx) => {
  const ticks = await fetchTrueFx(ctx.fetch);
  const want = new Set<string>(supportedPairs(ctx.pairs));
  const mine = ticks.filter((t) => want.has(t.pair));
  const inserted = await insertTicks(ctx.sql, mine);
  const rolled = await rollupTicks(ctx.sql, ctx.now() - 120);
  return { received: ticks.length, inserted, rolled };
};

/** Twelve Data one-minute bars for minutes TrueFX missed in the last two hours (hourly). */
const spotGapfill: JobFn = async (ctx) => {
  const key = ctx.env.twelveDataKey;
  if (!key) return { skipped: 'no TWELVEDATA_API_KEY' };
  const t1 = Math.floor(ctx.now() / 60) * 60 - 120;
  const t0 = t1 - 2 * 3600;
  const out: Record<string, number> = {};
  for (const pair of supportedPairs(ctx.pairs)) {
    const [r] = await ctx.sql`select count(*)::int as n from spot_1m where pair = ${pair} and ts >= ${iso(t0)} and ts < ${iso(t1)}`;
    if (Number(r.n) > 110) continue; // ≥ ~92% of minutes present
    const cfg = pairConfig(pair);
    const bars = await fetchTwelveData(pair, cfg.twelvedata, iso(t0).slice(0, 19).replace('T', ' '), iso(t1).slice(0, 19).replace('T', ' '), key, ctx.fetch);
    out[pair] = await upsertBars(ctx.sql, bars);
  }
  return out;
};

/** Drain new slice files from the per-day cursor until S3 says "not yet" (plan §4.1). */
const sdrSlices: JobFn = async (ctx) => {
  const over = deadline(ctx);
  const now = ctx.now();
  const today = isoDate(now);
  const days = new Date(now * 1000).getUTCHours() < 1 ? [addDays(today, -1), today] : [today];
  const files: IngestStats[] = [];
  const missing: number[] = [];
  for (const day of days) {
    const key = `slices:${day}`;
    let cur = await getCursor<{ next: number }>(ctx.sql, key);
    if (!cur) {
      // first run of the day (or a cold deploy): start about an hour back; the EOD file fills the rest
      let start = 1;
      if (day === today && new Date(now * 1000).getUTCHours() >= 2) {
        const listing = await fetchSliceListing(ctx.fetch).catch(() => []);
        const ns = listing.map((e) => parseSliceName(e.fileName)).filter((x) => x && x.date === day).map((x) => x!.n);
        if (ns.length) start = Math.max(1, Math.max(...ns) - 180);
      }
      cur = { next: start };
    }
    while (!over() && files.length < 80) {
      const r = await fetchSlice(day, cur.next, ctx.fetch);
      if (r === 'missing' || r === 'unchanged') break;
      files.push(await ingestSdrFile(ctx.sql, ctx.store, { fileName: r.fileName, kind: 'slice', day, n: cur.next, bytes: r.bytes, etag: r.etag, lastModified: r.lastModified }));
      cur.next++;
      await setCursor(ctx.sql, key, cur);
    }
    await setCursor(ctx.sql, key, cur);
    // hourly gap check against the listing
    if (day === today && new Date(now * 1000).getUTCMinutes() < 5 && !over()) {
      const listing = await fetchSliceListing(ctx.fetch).catch(() => []);
      const have = new Set((await ctx.sql`select n from sdr_files where kind = 'slice' and day = ${day}`).map((r) => Number(r.n)));
      for (const e of listing) {
        const p = parseSliceName(e.fileName);
        if (!p || p.date !== day || p.n >= cur.next || have.has(p.n) || over()) continue;
        const r = await fetchSlice(day, p.n, ctx.fetch);
        if (typeof r === 'string') continue;
        missing.push(p.n);
        files.push(await ingestSdrFile(ctx.sql, ctx.store, { fileName: sliceFileName(day, p.n), kind: 'slice', day, n: p.n, bytes: r.bytes, etag: r.etag, lastModified: e.dissemDTM ?? r.lastModified }));
      }
    }
  }
  return {
    files: files.length,
    prints: files.reduce((a, f) => a + f.prints, 0),
    corrections: files.reduce((a, f) => a + f.corrections, 0),
    lifecycle: files.reduce((a, f) => a + f.lifecycle, 0),
    gapFilled: missing,
  };
};

/** Price new prints, then advance each pair's settled state and rebuild its provisional head. */
const surfaceStepJob: JobFn = async (ctx) => {
  const out: Record<string, unknown> = {};
  for (const pair of supportedPairs(ctx.pairs)) {
    const pricing = await pricePending(ctx.sql, pair, ctx.now());
    const step = await surfaceStep(ctx.sql, pair, ctx.now());
    out[pair] = { priced: pricing.priced, eligible: pricing.eligible, waiting: pricing.waiting, ...step };
  }
  return out;
};

/** Overnight rates (last 30 days, so publication lags and revisions are picked up) + housekeeping. */
const ratesDaily: JobFn = async (ctx) => {
  const today = isoDate(ctx.now());
  const from = addDays(today, -30);
  const out: Record<string, unknown> = {};
  for (const ccy of RATE_CCYS) {
    try {
      const obs = await fetchRates(ccy, from, today, ctx.fetch);
      out[ccy] = { n: await upsertRates(ctx.sql, obs), last: obs.map((o) => o.date).sort().pop() ?? null };
    } catch (e) {
      out[ccy] = { error: String((e as Error).message ?? e) };
    }
  }
  const del = await ctx.sql`delete from spot_ticks where ts < now() - interval '7 days'`;
  out.ticksDeleted = del.count;
  for (const pair of supportedPairs(ctx.pairs)) await rollupDaily(ctx.sql, pair, addDays(today, -5));
  if (Object.values(out).filter((v) => typeof v === 'object' && v && 'error' in v).length === RATE_CCYS.length) throw new Error('all rate sources failed');
  return out;
};

async function ingestEod(ctx: JobCtx, date: string, etag?: string | null): Promise<IngestStats | 'missing' | 'unchanged'> {
  const r = await fetchEod(date, ctx.fetch, etag);
  if (typeof r === 'string') return r;
  return ingestSdrFile(ctx.sql, ctx.store, { fileName: r.fileName, kind: 'eod', day: date, n: null, bytes: r.bytes, etag: r.etag, lastModified: r.lastModified });
}

/**
 * EOD (00:45 UTC, retried): ingest the authoritative file for yesterday (UTC), price everything,
 * then the EOD surfaces for trade date = yesterday. Idempotent; a no-op once done.
 */
const sdrEod: JobFn = async (ctx) => {
  const date = ctx.date ?? addDays(isoDate(ctx.now()), -1);
  const done = await getCursor<{ ingested?: boolean; surfaces?: boolean }>(ctx.sql, `eod:${date}`) ?? {};
  const out: Record<string, unknown> = { date };
  if (!done.ingested) {
    const r = await ingestEod(ctx, date);
    if (r === 'missing') return { date, pending: true };
    if (r !== 'unchanged') out.ingest = r;
    done.ingested = true;
    await setCursor(ctx.sql, `eod:${date}`, done);
  }
  const isTradeDate = tradeDates(date, 1)[0] === date;
  if (!done.surfaces && isTradeDate) {
    const surf: Record<string, unknown> = {};
    for (const pair of supportedPairs(ctx.pairs)) {
      const pricing = await pricePending(ctx.sql, pair, ctx.now(), 0);
      const eod = await eodSurfaces(ctx.sql, pair, date);
      surf[pair] = { priced: pricing.priced, rmse: eod.rmse, arbFree: eod.arbFree, applied: eod.days[eod.days.length - 1].nApplied };
    }
    out.surfaces = surf;
    done.surfaces = true;
    await setCursor(ctx.sql, `eod:${date}`, done);
  }
  return out;
};

/** Conditional GETs on the last 30 EOD files; re-ingest any DTCC regenerated (research 01 §9). */
const sdrReposts: JobFn = async (ctx) => {
  const over = deadline(ctx);
  const today = isoDate(ctx.now());
  const rows = await ctx.sql`select file_name, to_char(day, 'YYYY-MM-DD') as day, etag from sdr_files
                             where kind = 'eod' and day >= ${addDays(today, -31)} order by day desc`;
  const changed: string[] = [];
  for (const r of rows) {
    if (over()) break;
    const res = await ingestEod(ctx, String(r.day), r.etag as string | null);
    if (typeof res === 'object' && !res.skipped) {
      changed.push(String(r.day));
      await setCursor(ctx.sql, `eod:${r.day}`, { ingested: true, surfaces: false });
    }
  }
  // re-run the surfaces for regenerated days (oldest first; the window carries changes forward)
  for (const d of changed.sort()) if (!over()) await sdrEod({ ...ctx, date: d });
  return { checked: rows.length, changed };
};

/** Weekly: the oldest EOD still on S3 and the bucket name (alerts when DTCC changes either). */
const retentionWatch: JobFn = async (ctx) => {
  const today = isoDate(ctx.now());
  const probes: Record<string, string> = {};
  for (const back of [700, 730, 760]) {
    const d = addDays(today, -back);
    const res = await ctx.fetch(`https://kgc0418-tdw-data-0.s3.amazonaws.com/cftc/eod/${eodFileName(d)}`, { method: 'HEAD' });
    probes[d] = String(res.status);
  }
  let bucket = '';
  try {
    bucket = (await (await ctx.fetch(BUCKET_NAME_URL)).text()).trim();
  } catch (e) {
    bucket = `error: ${(e as Error).message}`;
  }
  return { probes, bucket, bucketChanged: !!bucket && !bucket.includes('kgc0418-tdw-data-0') };
};

export const JOBS: Record<JobName, JobFn> = {
  'spot-poll': spotPoll,
  'spot-gapfill': spotGapfill,
  'sdr-slices': sdrSlices,
  'surface-step': surfaceStepJob,
  'rates-daily': ratesDaily,
  'sdr-eod': sdrEod,
  'sdr-reposts': sdrReposts,
  'retention-watch': retentionWatch,
};

export function isJobName(s: string): s is JobName {
  return (JOB_NAMES as string[]).includes(s);
}

/** Run a job with an ingest_runs record. spot-poll is not logged (it runs every 10 s). */
export async function runJob(name: JobName, ctx: JobCtx): Promise<{ ok: boolean; stats: Record<string, unknown>; error?: string }> {
  const log = name !== 'spot-poll';
  const id = log ? await startRun(ctx.sql, name) : 0;
  try {
    const stats = await JOBS[name](ctx);
    if (log) await finishRun(ctx.sql, id, true, stats);
    return { ok: true, stats };
  } catch (e) {
    const msg = String((e as Error)?.stack ?? e);
    if (log) await finishRun(ctx.sql, id, false, {}, msg).catch(() => {});
    else await ctx.sql`insert into ingest_runs (job, finished, ok, error) values (${name}, now(), false, ${msg})`.catch(() => {});
    return { ok: false, stats: {}, error: msg };
  }
}

export { PAIRS };
