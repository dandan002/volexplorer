/**
 * One-minute spot history for pricing backfilled prints. FXCM's public weekly candle files are the
 * default (fast: one file per pair-week); Dukascopy hourly ticks are the alternative for weeks FXCM
 * lacks (slow and throttled: one request at a time). Both are personal-use sources (plan §11).
 *
 *   DATABASE_URL=... pnpm backfill:spot [--pairs EURUSD,USDJPY] [--from 2024-11-25] [--to today]
 *                                        [--source fxcm|dukascopy] [--cache data/spot] [--overwrite]
 *
 * Bars go into spot_1m (existing minutes are kept unless --overwrite), then spot_daily is rolled up.
 * Downloads are cached under --cache so re-runs only touch the database.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { connect, rollupDaily, supportedPairs, upsertBars } from '@volexplorer/engine';
import { decodeBi5, dukascopyUrl, fxcmUrl, fxcmWeek, getBytes, lzmaDecompress, parseFxcmCsv, type SpotBar, type SpotTick } from '@volexplorer/market';
import { addDays, isoDate } from '@volexplorer/quant';
import { args, log, need, retry, sleep, today } from './common';

const a = args();
const sql = connect(need(process.env.DATABASE_URL ?? a.db, 'DATABASE_URL'), 2);
const pairs = supportedPairs(a.pairs?.split(','));
const from = a.from ?? addDays(today(), -740);
const to = a.to ?? today();
const source = a.source ?? 'fxcm';
const cache = resolve(a.cache ?? 'data/spot');
const overwrite = a.overwrite === 'true';
const t0 = Date.parse(from + 'T00:00:00Z') / 1000;
const t1 = Date.parse(to + 'T00:00:00Z') / 1000 + 86400;

async function cached(path: string, url: string, tries = 4, baseMs = 1500): Promise<Uint8Array | null> {
  if (existsSync(path)) return new Uint8Array(readFileSync(path));
  const b = await retry(() => getBytes(url), tries, baseMs);
  if (b) {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, b);
  }
  return b;
}

/** Ticks → one-minute mid bars. */
function ticksToBars(ticks: SpotTick[], pair: string): SpotBar[] {
  const out: SpotBar[] = [];
  let cur: SpotBar | null = null;
  let n = 0;
  let spread = 0;
  for (const t of ticks) {
    const m = Math.floor(t.ts / 60000) * 60;
    const mid = (t.bid + t.ask) / 2;
    if (!cur || cur.ts !== m) {
      if (cur) out.push({ ...cur, spread: spread / n });
      cur = { pair, ts: m, o: mid, h: mid, l: mid, c: mid, src: 'dukascopy' };
      n = 0;
      spread = 0;
    }
    cur.h = Math.max(cur.h, mid);
    cur.l = Math.min(cur.l, mid);
    cur.c = mid;
    spread += t.ask - t.bid;
    n++;
  }
  if (cur) out.push({ ...cur, spread: spread / n });
  return out;
}

async function fxcm(pair: string): Promise<number> {
  let total = 0;
  const seen = new Set<string>();
  for (let t = t0; t < t1 + 7 * 86400; t += 7 * 86400) {
    const { year, week } = fxcmWeek(Math.min(t, t1 - 1));
    const k = `${year}_${week}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const gz = await cached(join(cache, 'fxcm', pair, `${k}.csv.gz`), fxcmUrl(pair, year, week));
    if (!gz || gz[0] !== 0x1f) {
      log(pair, `FXCM week ${k} not available`);
      continue;
    }
    const bars = parseFxcmCsv(gunzipSync(gz).toString('utf8'), pair).filter((b) => b.ts >= t0 && b.ts < t1);
    total += await upsertBars(sql, bars, overwrite);
    log(pair, `week ${k}: ${bars.length} bars`);
  }
  return total;
}

const failedHours: string[] = [];

async function dukascopy(pair: string): Promise<number> {
  let total = 0;
  let day: SpotBar[] = [];
  for (let h = t0; h < t1; h += 3600) {
    const d = new Date(h * 1000);
    const dow = d.getUTCDay();
    const hr = d.getUTCHours();
    const closed = dow === 6 || (dow === 5 && hr >= 22) || (dow === 0 && hr < 21);
    if (!closed) {
      try {
        const raw = await cached(join(cache, 'dukascopy', pair, `${isoDate(h)}_${String(hr).padStart(2, '0')}.bi5`), dukascopyUrl(pair, h), 5, 4000);
        if (raw && raw.byteLength) day.push(...ticksToBars(decodeBi5(lzmaDecompress(raw), pair, h), pair));
      } catch (e) {
        // throttled (429/503) or timed out: skip the hour; a re-run fetches only what is not cached
        failedHours.push(`${pair} ${new Date(h * 1000).toISOString().slice(0, 13)}h`);
        log(pair, `hour ${new Date(h * 1000).toISOString().slice(0, 13)} skipped: ${(e as Error).message}`);
      }
      await sleep(1000); // Dukascopy throttles scripted downloads
    }
    if (hr === 23 || h + 3600 >= t1) {
      if (day.length) {
        total += await upsertBars(sql, day, overwrite);
        log(pair, isoDate(h), `${day.length} bars`);
      }
      day = [];
    }
  }
  return total;
}

for (const pair of pairs) {
  const n = source === 'dukascopy' ? await dukascopy(pair) : await fxcm(pair);
  const days = await rollupDaily(sql, pair, from);
  log(pair, `${n} one-minute bars written, ${days} daily bars rolled up`);
}
if (failedHours.length) log(`${failedHours.length} hours skipped (throttled); re-run the same command to fill them`);
await sql.end();
