import { getText, type FetchFn } from './http';
import type { SpotBar } from './types';

/** Twelve Data 1-minute bars (free tier: 800 requests/day; up to 5000 bars per call). Times are UTC. */
export function twelveDataUrl(symbol: string, startUtc: string, endUtc: string, apikey: string): string {
  const q = new URLSearchParams({ symbol, interval: '1min', outputsize: '5000', timezone: 'UTC', start_date: startUtc, end_date: endUtc, apikey, order: 'ASC' });
  return `https://api.twelvedata.com/time_series?${q}`;
}

export function parseTwelveData(json: string, pair: string): SpotBar[] {
  const d = JSON.parse(json) as { status?: string; message?: string; values?: { datetime: string; open: string; high: string; low: string; close: string }[] };
  if (d.status === 'error' || !d.values) throw new Error(`twelvedata: ${d.message ?? 'no values'}`);
  return d.values
    .map((v) => ({ pair, ts: Date.parse(v.datetime.replace(' ', 'T') + 'Z') / 1000, o: +v.open, h: +v.high, l: +v.low, c: +v.close, src: 'twelvedata' }))
    .filter((b) => Number.isFinite(b.ts) && b.c > 0)
    .sort((a, b) => a.ts - b.ts);
}

export async function fetchTwelveData(pair: string, symbol: string, startUtc: string, endUtc: string, apikey: string, f: FetchFn = fetch): Promise<SpotBar[]> {
  return parseTwelveData(await getText(twelveDataUrl(symbol, startUtc, endUtc, apikey), f), pair);
}
