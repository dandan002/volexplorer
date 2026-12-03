import { getText, BROWSER_UA, type FetchFn } from './http';
import type { RateObs } from './types';

/**
 * Overnight risk-free rates from the central banks (research 02 B). Each source has its own format;
 * all parsers return decimal rates by fixing date. Publication lags differ (SARON ≈ 2–3 weeks on the
 * SNB cube), so consumers carry the last known value forward (`RateBook.at`).
 */
export type RateCcy = 'USD' | 'EUR' | 'GBP' | 'JPY' | 'CHF' | 'CAD' | 'AUD';

/** Money-market day-count denominator per currency (simple overnight rate convention). */
export const DAY_BASIS: Record<RateCcy, 360 | 365> = { USD: 360, EUR: 360, CHF: 360, GBP: 365, JPY: 365, CAD: 365, AUD: 365 };

export const RATE_NAMES: Record<RateCcy, string> = {
  USD: 'SOFR', EUR: '€STR', GBP: 'SONIA', JPY: 'TONA', CHF: 'SARON', CAD: 'CORRA', AUD: 'AONIA',
};

const MONTHS: Record<string, string> = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };
const pct = (s: string | number | null | undefined) => {
  const v = typeof s === 'number' ? s : Number(String(s ?? '').trim());
  return String(s ?? '').trim() === '' || !Number.isFinite(v) ? NaN : Number((v / 100).toPrecision(12));
};
const ok = (o: RateObs) => Number.isFinite(o.rate) && /^\d{4}-\d\d-\d\d$/.test(o.date);

// --- USD SOFR (NY Fed JSON) ---
export const sofrUrl = (n = 10) => `https://markets.newyorkfed.org/api/rates/secured/sofr/last/${n}.json`;
export function parseSofr(json: string): RateObs[] {
  const d = JSON.parse(json) as { refRates?: { effectiveDate: string; type: string; percentRate: number }[] };
  return (d.refRates ?? []).filter((r) => r.type === 'SOFR').map((r) => ({ ccy: 'USD', date: r.effectiveDate, rate: pct(r.percentRate), src: 'nyfed' })).filter(ok);
}

// --- EUR €STR (ECB data API CSV) ---
export const estrUrl = (n = 10) => `https://data-api.ecb.europa.eu/service/data/EST/B.EU000A2X2A25.WT?format=csvdata&lastNObservations=${n}`;
export function parseEstr(csv: string): RateObs[] {
  const lines = csv.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  const h = lines[0].split(',');
  const iT = h.indexOf('TIME_PERIOD');
  const iV = h.indexOf('OBS_VALUE');
  if (iT < 0 || iV < 0) throw new Error('ECB CSV: missing TIME_PERIOD/OBS_VALUE');
  // the first columns are unquoted; quoted text only appears after OBS_VALUE
  return lines.slice(1).map((l) => {
    const f = l.split(',');
    return { ccy: 'EUR', date: f[iT], rate: pct(f[iV]), src: 'ecb' };
  }).filter(ok);
}

// --- GBP SONIA (BoE IADB CSV; needs a browser user agent) ---
export function soniaUrl(fromDate: string): string {
  const [y, m, d] = fromDate.split('-');
  const mon = Object.keys(MONTHS)[Number(m) - 1];
  return `https://www.bankofengland.co.uk/boeapps/database/_iadb-fromshowcolumns.asp?csv.x=yes&Datefrom=${d}/${mon}/${y}&Dateto=now&SeriesCodes=IUDSOIA&CSVF=TN&UsingCodes=Y&VPD=Y&VFD=N`;
}
export function parseSonia(csv: string): RateObs[] {
  const out: RateObs[] = [];
  for (const l of csv.split(/\r?\n/)) {
    const m = /^(\d{1,2}) ([A-Z][a-z]{2}) (\d{4}),\s*([-\d.]+)/.exec(l.trim());
    if (!m || !MONTHS[m[2]]) continue;
    out.push({ ccy: 'GBP', date: `${m[3]}-${MONTHS[m[2]]}-${m[1].padStart(2, '0')}`, rate: pct(m[4]), src: 'boe' });
  }
  return out.filter(ok);
}

// --- JPY TONA (BoJ time-series API JSON; uncollateralized overnight call rate) ---
export function tonaUrl(fromDate: string, toDate: string): string {
  const ym = (s: string) => s.slice(0, 7).replace('-', '');
  return `https://www.stat-search.boj.or.jp/api/v1/getDataCode?format=json&lang=en&db=FM01&startDate=${ym(fromDate)}&endDate=${ym(toDate)}&code=STRDCLUCON`;
}
export function parseTona(json: string): RateObs[] {
  const d = JSON.parse(json) as { RESULTSET?: { VALUES?: { SURVEY_DATES: number[]; VALUES: (number | null)[] } }[] };
  const v = d.RESULTSET?.[0]?.VALUES;
  if (!v) return [];
  const out: RateObs[] = [];
  v.SURVEY_DATES.forEach((sd, i) => {
    const x = v.VALUES[i];
    if (x === null || x === undefined) return; // holidays and future dates
    const s = String(sd);
    out.push({ ccy: 'JPY', date: `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`, rate: pct(x), src: 'boj' });
  });
  return out.filter(ok);
}

// --- CHF SARON (SNB data portal cube `zirepo`, series H0; semicolon CSV with a preamble) ---
export const saronUrl = (fromMonth: string) => `https://data.snb.ch/api/cube/zirepo/data/csv/en?fromDate=${fromMonth.slice(0, 7)}`;
export function parseSaron(csv: string): RateObs[] {
  const out: RateObs[] = [];
  for (const l of csv.split(/\r?\n/)) {
    const f = l.split(';').map((x) => x.trim().replace(/^﻿/, '').replace(/^"|"$/g, ''));
    if (f.length < 3 || f[1] !== 'H0' || !/^\d{4}-\d\d-\d\d$/.test(f[0])) continue;
    out.push({ ccy: 'CHF', date: f[0], rate: pct(f[2]), src: 'snb' });
  }
  return out.filter(ok);
}

// --- CAD CORRA (Bank of Canada Valet JSON) ---
export const corraUrl = (n = 10) => `https://www.bankofcanada.ca/valet/observations/AVG.INTWO/json?recent=${n}`;
export function parseCorra(json: string): RateObs[] {
  const d = JSON.parse(json) as { observations?: { d: string; 'AVG.INTWO'?: { v: string } }[] };
  return (d.observations ?? []).map((o) => ({ ccy: 'CAD', date: o.d, rate: pct(o['AVG.INTWO']?.v), src: 'boc' })).filter(ok);
}

// --- AUD AONIA (RBA table F1, series FIRMMCRID "Interbank Overnight Cash Rate") ---
export const AONIA_URL = 'https://www.rba.gov.au/statistics/tables/csv/f1-data.csv';
export function parseAonia(csv: string, since?: string): RateObs[] {
  const lines = csv.split(/\r?\n/);
  const sid = lines.find((l) => l.startsWith('Series ID'));
  if (!sid) throw new Error('RBA F1: no Series ID row');
  const col = sid.split(',').indexOf('FIRMMCRID');
  if (col < 0) throw new Error('RBA F1: FIRMMCRID column not found');
  const out: RateObs[] = [];
  for (const l of lines) {
    const m = /^(\d{2})-([A-Z][a-z]{2})-(\d{4}),/.exec(l);
    if (!m || !MONTHS[m[2]]) continue;
    const date = `${m[3]}-${MONTHS[m[2]]}-${m[1]}`;
    if (since && date < since) continue;
    out.push({ ccy: 'AUD', date, rate: pct(l.split(',')[col]), src: 'rba' });
  }
  return out.filter(ok);
}

/** Fetch recent fixings for one currency. `fromDate` bounds the window for sources that take one. */
export async function fetchRates(ccy: RateCcy, fromDate: string, toDate: string, f: FetchFn = fetch): Promise<RateObs[]> {
  const days = Math.max(5, Math.ceil((Date.parse(toDate) - Date.parse(fromDate)) / 86400000) + 5);
  const n = Math.min(days, 1000);
  switch (ccy) {
    case 'USD': return parseSofr(await getText(sofrUrl(n), f));
    case 'EUR': return parseEstr(await getText(estrUrl(n), f));
    case 'GBP': return parseSonia(await getText(soniaUrl(fromDate), f, BROWSER_UA));
    case 'JPY': return parseTona(await getText(tonaUrl(fromDate, toDate), f));
    case 'CHF': return parseSaron(await getText(saronUrl(fromDate), f));
    case 'CAD': return parseCorra(await getText(corraUrl(n), f));
    case 'AUD': return parseAonia(await getText(AONIA_URL, f), fromDate);
  }
}

/** Continuously-compounded ACT/365 equivalent of a simple overnight rate rolled daily. */
export function toContinuous(rate: number, ccy: RateCcy): number {
  const B = DAY_BASIS[ccy];
  return 365 * Math.log1p(rate / B);
}

/** Last-known-value lookup over fixings for several currencies. */
export class RateBook {
  private byCcy = new Map<string, RateObs[]>();
  constructor(obs: RateObs[] = []) {
    this.add(obs);
  }
  add(obs: RateObs[]): void {
    for (const o of obs) {
      const a = this.byCcy.get(o.ccy) ?? [];
      a.push(o);
      this.byCcy.set(o.ccy, a);
    }
    for (const [k, a] of this.byCcy) {
      a.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
      // de-duplicate dates, later sources win
      const d: RateObs[] = [];
      for (const o of a) if (d.length && d[d.length - 1].date === o.date) d[d.length - 1] = o; else d.push(o);
      this.byCcy.set(k, d);
    }
  }
  /** The fixing in force on `date` (latest with fixing date ≤ date), or null with its staleness. */
  at(ccy: string, date: string): { obs: RateObs; staleDays: number } | null {
    const a = this.byCcy.get(ccy);
    if (!a?.length) return null;
    let lo = 0, hi = a.length - 1, best = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (a[m].date <= date) { best = m; lo = m + 1; } else hi = m - 1;
    }
    if (best < 0) return null;
    return { obs: a[best], staleDays: Math.round((Date.parse(date) - Date.parse(a[best].date)) / 86400000) };
  }
  /** Continuous ACT/365 rate on `date`, or NaN when there is no fixing yet. */
  cc(ccy: RateCcy, date: string): number {
    const r = this.at(ccy, date);
    return r ? toContinuous(r.obs.rate, ccy) : NaN;
  }
  all(): RateObs[] {
    return [...this.byCcy.values()].flat();
  }
}
