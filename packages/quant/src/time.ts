// Time conventions. Epoch seconds (UTC) everywhere; vol time is ACT/365F calendar time (v1).

export const DAY_SEC = 86400;
export const YEAR_SEC = 365 * DAY_SEC;

export function volTime(t0: number, t1: number): number {
  return (t1 - t0) / YEAR_SEC;
}

/** Second Sunday of March 07:00 UTC to first Sunday of November 06:00 UTC (US rules since 2007). */
export function isNyDst(utcSec: number): boolean {
  const d = new Date(utcSec * 1000);
  const y = d.getUTCFullYear();
  const start = nthSundayUtc(y, 2, 2) + 7 * 3600;
  const end = nthSundayUtc(y, 10, 1) + 6 * 3600;
  return utcSec >= start && utcSec < end;
}

function nthSundayUtc(year: number, month0: number, n: number): number {
  const first = new Date(Date.UTC(year, month0, 1));
  const dow = first.getUTCDay();
  const day = 1 + ((7 - dow) % 7) + 7 * (n - 1);
  return Date.UTC(year, month0, day) / 1000;
}

export function nyOffsetHours(utcSec: number): number {
  return isNyDst(utcSec) ? -4 : -5;
}

/** UTC epoch seconds for a New York wall-clock time on a YYYY-MM-DD date. */
export function nyWallToUtc(date: string, hh: number, mm = 0): number {
  const [y, m, d] = date.split('-').map(Number);
  let t = Date.UTC(y, m - 1, d, hh + 5, mm) / 1000;
  if (isNyDst(t - 3600)) t -= 3600;
  return t;
}

export type Cut = 'NY' | 'TOK';

/** Expiry timestamp at the cut: NY 10:00 New York, TOK 15:00 Tokyo (06:00 UTC, no DST). */
export function expiryTs(date: string, cut: Cut = 'NY'): number {
  if (cut === 'TOK') {
    const [y, m, d] = date.split('-').map(Number);
    return Date.UTC(y, m - 1, d, 6, 0) / 1000;
  }
  return nyWallToUtc(date, 10, 0);
}

export function isoDate(utcSec: number): string {
  return new Date(utcSec * 1000).toISOString().slice(0, 10);
}

export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

function isWeekend(date: string): boolean {
  const [y, m, d] = date.split('-').map(Number);
  const w = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return w === 0 || w === 6;
}

/** Add n good business days (weekends only; holiday calendars are not modelled in v1). */
export function addBusinessDays(date: string, n: number): string {
  let d = date;
  let k = 0;
  while (k < n) {
    d = addDays(d, 1);
    if (!isWeekend(d)) k++;
  }
  return d;
}

/** Spot date for a trade at utcSec (T+2, or T+1 for USDCAD). Trade date rolls at 17:00 New York. */
export function spotDate(utcSec: number, lag: number): string {
  return addBusinessDays(fxTradeDate(utcSec), lag);
}

/** The FX trade date: the New York date, rolled forward after 17:00 New York, and off weekends. */
export function fxTradeDate(utcSec: number): string {
  const local = utcSec + nyOffsetHours(utcSec) * 3600;
  let d = isoDate(local);
  const hh = new Date(local * 1000).getUTCHours();
  if (hh >= 17) d = addDays(d, 1);
  while (isWeekend(d)) d = addDays(d, 1);
  return d;
}

/** 17:00 New York on the given date (the FX day close, where EOD snapshots are taken). */
export function nyClose(date: string): number {
  return nyWallToUtc(date, 17, 0);
}

/**
 * Business time between two instants, in days: weekdays count 1 per day, Saturday and Sunday
 * count `weekendWeight` per day (the FX weekend runs from Friday 17:00 to Sunday 17:00 NY, but
 * UTC calendar days are a close-enough proxy for variance accrual).
 */
export function businessDays(t0: number, t1: number, weekendWeight = 0.25): number {
  if (t1 <= t0) return 0;
  let acc = 0;
  let t = t0;
  while (t < t1) {
    const dayEnd = (Math.floor(t / DAY_SEC) + 1) * DAY_SEC;
    const seg = Math.min(dayEnd, t1) - t;
    const w = new Date(t * 1000).getUTCDay();
    acc += (seg / DAY_SEC) * (w === 0 || w === 6 ? weekendWeight : 1);
    t += seg;
  }
  return acc;
}

/** Tenor label for a number of days (prototype formatting). */
export function tenorLabel(days: number): string {
  if (days <= 10) return `${Math.round(days)}D`;
  if (days <= 25) return `${Math.round(days / 7)}W`;
  if (days <= 330) return `${Math.round(days / 30.4)}M`;
  return `${(days / 365).toFixed(1).replace('.0', '')}Y`;
}
