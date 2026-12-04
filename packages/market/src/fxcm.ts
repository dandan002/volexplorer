import { gunzipSync, strFromU8 } from 'fflate';
import { getBytes, type FetchFn } from './http';
import type { SpotBar } from './types';

/**
 * FXCM public weekly 1-minute candles (research 02 A6): bid and ask OHLC per minute, published after
 * the week closes. Week 1 starts on the first Sunday of the year (week 45 of 2026 = Sun 8 Nov).
 * Backfill fallback only; personal use.
 */
export function fxcmWeek(utcSec: number): { year: number; week: number } {
  const d = new Date(utcSec * 1000);
  // the Sunday on or before d
  const sunday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - d.getUTCDay()) / 1000;
  const y = new Date(sunday * 1000).getUTCFullYear();
  const jan1 = new Date(Date.UTC(y, 0, 1));
  const firstSunday = Date.UTC(y, 0, 1 + ((7 - jan1.getUTCDay()) % 7)) / 1000;
  if (sunday < firstSunday) return fxcmWeek(sunday - 86400); // belongs to last week of previous year
  return { year: y, week: Math.floor((sunday - firstSunday) / (7 * 86400)) + 1 };
}

export function fxcmUrl(pair: string, year: number, week: number): string {
  return `https://candledata.fxcorporate.com/m1/${pair}/${year}/${week}.csv.gz`;
}

/** `MM/DD/YYYY HH:MM:SS.000,BidOpen,BidHigh,BidLow,BidClose,AskOpen,AskHigh,AskLow,AskClose` → mid bars. */
export function parseFxcmCsv(csv: string, pair: string): SpotBar[] {
  const out: SpotBar[] = [];
  for (const line of csv.split(/\r?\n/)) {
    const m = /^(\d\d)\/(\d\d)\/(\d{4}) (\d\d):(\d\d):(\d\d)[^,]*,(.*)$/.exec(line.trim());
    if (!m) continue;
    const v = m[7].split(',').map(Number);
    if (v.length < 8 || v.some((x) => !Number.isFinite(x))) continue;
    const ts = Date.UTC(+m[3], +m[1] - 1, +m[2], +m[4], +m[5], +m[6]) / 1000;
    const mid = (i: number) => (v[i] + v[i + 4]) / 2;
    out.push({ pair, ts, o: mid(0), h: mid(1), l: mid(2), c: mid(3), spread: v[7] - v[3], src: 'fxcm' });
  }
  return out.sort((a, b) => a.ts - b.ts);
}

export async function fetchFxcmWeek(pair: string, year: number, week: number, f: FetchFn = fetch): Promise<SpotBar[] | null> {
  const gz = await getBytes(fxcmUrl(pair, year, week), f);
  if (!gz || gz[0] !== 0x1f) return null;
  return parseFxcmCsv(strFromU8(gunzipSync(gz)), pair);
}
