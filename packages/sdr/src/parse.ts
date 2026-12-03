import { createHash } from 'node:crypto';
import { parseCsv } from './csv';

/** The DTCC CFTC FX columns the pipeline reads (exact headers, research 01 §3.1 / Appendix B). */
export const COL = {
  id: 'Dissemination Identifier',
  odid: 'Original Dissemination Identifier',
  action: 'Action type',
  event: 'Event type',
  eventTs: 'Event timestamp',
  amendment: 'Amendment indicator',
  cleared: 'Cleared',
  execTs: 'Execution Timestamp',
  effective: 'Effective Date',
  expiration: 'Expiration Date',
  maturity: 'Maturity date of the underlier',
  nonStd: 'Non-standardized term indicator',
  platform: 'Platform identifier',
  pb: 'Prime brokerage transaction indicator',
  block: 'Block trade election indicator',
  lnofs: 'Large notional off-facility swap election indicator',
  notional1: 'Notional amount-Leg 1',
  notional2: 'Notional amount-Leg 2',
  ccy1: 'Notional currency-Leg 1',
  ccy2: 'Notional currency-Leg 2',
  callAmt: 'Call amount',
  callCcy: 'Call currency',
  putAmt: 'Put amount',
  putCcy: 'Put currency',
  xr: 'Exchange rate',
  xrBasis: 'Exchange rate basis',
  firstExercise: 'First exercise date',
  premium: 'Option Premium Amount',
  premiumCcy: 'Option Premium Currency',
  strike: 'Strike Price',
  strikePair: 'Strike price currency/currency pair',
  strikeNotation: 'Strike price notation',
  settleCcy1: 'Settlement currency-Leg 1',
  pkg: 'Package indicator',
  pkgPrice: 'Package transaction price',
  pkgPriceCcy: 'Package transaction price currency',
  pkgPriceNotation: 'Package transaction price notation',
  upi: 'Unique Product Identifier',
  fisn: 'UPI FISN',
  underlier: 'UPI Underlier Name',
} as const;

export interface Amount {
  value: number; // NaN when blank
  /** Trailing '+' = capped; the value is a lower bound. */
  capped: boolean;
}

/** One disseminated record, key fields typed. `raw` keeps all 110 columns verbatim for provenance. */
export interface SdrRecord {
  disseminationId: string;
  originalId: string | null;
  action: string;
  eventType: string | null;
  eventTs: number | null; // epoch seconds
  execTs: number | null;
  amendment: boolean | null;
  cleared: string | null;
  expirationDate: string | null; // YYYY-MM-DD
  maturityDate: string | null;
  firstExerciseDate: string | null;
  platform: string | null;
  primeBrokerage: boolean | null;
  block: boolean | null;
  lnofs: boolean | null;
  nonStd: boolean | null;
  notional1: Amount;
  notional2: Amount;
  ccy1: string | null;
  ccy2: string | null;
  callAmount: Amount;
  callCcy: string | null;
  putAmount: Amount;
  putCcy: string | null;
  exchangeRate: number;
  exchangeRateBasis: string | null;
  premium: Amount;
  premiumCcy: string | null;
  strike: number;
  strikePair: string | null;
  strikeNotation: string | null;
  settleCcy1: string | null;
  packageFlag: boolean | null;
  /** NULL when blank or the 9.9999999999 placeholder. */
  packagePrice: number | null;
  packagePriceCcy: string | null;
  packagePriceNotation: string | null;
  upi: string | null;
  fisn: string | null;
  underlier: string | null;
  fileRow: number;
  /** sha256 of the verbatim row (repost detection). */
  rowHash: string;
}

const blank = (s: string | undefined) => (s === undefined || s.trim() === '' ? null : s.trim());

export function parseAmount(s: string | undefined): Amount {
  const t = blank(s);
  if (t === null) return { value: NaN, capped: false };
  const capped = t.endsWith('+');
  const v = Number((capped ? t.slice(0, -1) : t).replace(/,/g, ''));
  return { value: Number.isFinite(v) ? v : NaN, capped };
}

export function parseNum(s: string | undefined): number {
  const t = blank(s);
  if (t === null) return NaN;
  const v = Number(t.replace(/,/g, '').replace(/\+$/, ''));
  return Number.isFinite(v) ? v : NaN;
}

export function parseBool(s: string | undefined): boolean | null {
  const t = blank(s);
  if (t === null) return null;
  const u = t.toUpperCase();
  if (u === 'TRUE' || u === 'Y' || u === 'YES') return true;
  if (u === 'FALSE' || u === 'N' || u === 'NO') return false;
  return null;
}

export function parseTs(s: string | undefined): number | null {
  const t = blank(s);
  if (t === null) return null;
  const ms = Date.parse(t.endsWith('Z') || /[+-]\d\d:?\d\d$/.test(t) ? t : t + 'Z');
  return Number.isFinite(ms) ? Math.round(ms / 1000) : null;
}

export function parseDate(s: string | undefined): string | null {
  const t = blank(s);
  if (t === null) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

const PLACEHOLDER = 9.9999999999;

/** Parse a DTCC CFTC FX CSV (slice or cumulative) into typed records. */
export function parseSdrCsv(text: string): { records: SdrRecord[]; header: string[] } {
  const { header, rows } = parseCsv(text);
  const ix: Record<string, number> = {};
  for (const [k, name] of Object.entries(COL)) {
    const i = header.indexOf(name);
    if (i === -1) throw new Error(`DTCC file is missing column "${name}" (format drift?)`);
    ix[k] = i;
  }
  const records: SdrRecord[] = [];
  rows.forEach((r, n) => {
    const g = (k: keyof typeof COL) => r[ix[k]];
    const id = blank(g('id'));
    if (!id) return;
    const pkgPx = parseNum(g('pkgPrice'));
    records.push({
      disseminationId: id,
      originalId: blank(g('odid')),
      action: (blank(g('action')) ?? '').toUpperCase(),
      eventType: blank(g('event'))?.toUpperCase() ?? null,
      eventTs: parseTs(g('eventTs')),
      execTs: parseTs(g('execTs')),
      amendment: parseBool(g('amendment')),
      cleared: blank(g('cleared')),
      expirationDate: parseDate(g('expiration')),
      maturityDate: parseDate(g('maturity')),
      firstExerciseDate: parseDate(g('firstExercise')),
      platform: blank(g('platform')),
      primeBrokerage: parseBool(g('pb')),
      block: parseBool(g('block')),
      lnofs: parseBool(g('lnofs')),
      nonStd: parseBool(g('nonStd')),
      notional1: parseAmount(g('notional1')),
      notional2: parseAmount(g('notional2')),
      ccy1: blank(g('ccy1'))?.toUpperCase() ?? null,
      ccy2: blank(g('ccy2'))?.toUpperCase() ?? null,
      callAmount: parseAmount(g('callAmt')),
      callCcy: blank(g('callCcy'))?.toUpperCase() ?? null,
      putAmount: parseAmount(g('putAmt')),
      putCcy: blank(g('putCcy'))?.toUpperCase() ?? null,
      exchangeRate: parseNum(g('xr')),
      exchangeRateBasis: blank(g('xrBasis')),
      premium: parseAmount(g('premium')),
      premiumCcy: blank(g('premiumCcy'))?.toUpperCase() ?? null,
      strike: parseNum(g('strike')),
      strikePair: blank(g('strikePair')),
      strikeNotation: blank(g('strikeNotation')),
      settleCcy1: blank(g('settleCcy1'))?.toUpperCase() ?? null,
      packageFlag: parseBool(g('pkg')),
      packagePrice: Number.isFinite(pkgPx) && Math.abs(pkgPx - PLACEHOLDER) > 1e-12 ? pkgPx : null,
      packagePriceCcy: blank(g('pkgPriceCcy')),
      packagePriceNotation: blank(g('pkgPriceNotation')),
      upi: blank(g('upi')),
      fisn: blank(g('fisn')),
      underlier: blank(g('underlier')),
      fileRow: n + 1,
      rowHash: createHash('sha256').update(r.join('\u001f')).digest('hex'),
    });
  });
  return { records, header };
}
