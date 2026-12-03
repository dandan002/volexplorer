import { looksRounded, orientPair, roundingHalfWidth } from '@volexplorer/quant';
import type { SdrRecord } from './parse';

export type Product = 'VANILLA' | 'NDO' | 'BARRIER' | 'DIGITAL' | 'DIGITAL_BARRIER' | 'TARF' | 'FWD_VOL' | 'NONSTD' | 'OTHER';

/** Quality flags (bitmask), stored on option_prints.flags. */
export const FLAG = {
  CAPPED: 1 << 0,
  ZERO_PREMIUM: 1 << 1,
  SIDE_CONFLICT: 1 << 2,
  SIDE_FROM_FISN: 1 << 3,
  STRIKE_INVERTED: 1 << 4,
  STRIKE_RATIO_MISMATCH: 1 << 5,
  PREMIUM_CCY_OUTSIDE_PAIR: 1 << 6,
  SPLIT_PREMIUM: 1 << 7,
  NDO: 1 << 8,
  LATE_REPORT: 1 << 9,
  EXOTIC: 1 << 10,
  MISSING_FIELDS: 1 << 11,
  PREMIUM_IN_BASE: 1 << 12,
  NONSTD_TERMS: 1 << 13,
  LNOFS: 1 << 14,
  BLOCK: 1 << 15,
  CALLPUT_AMT_INCONSISTENT: 1 << 16,
} as const;

export function flagNames(flags: number): string[] {
  return Object.entries(FLAG)
    .filter(([, b]) => (flags & b) !== 0)
    .map(([k]) => k);
}

/** Option rows are identified by UPI FISN (research 01 §3.2): NA/O …, NA/FX O …, NA/FX Op …. */
export function isOptionFisn(fisn: string | null): boolean {
  return !!fisn && (fisn.startsWith('NA/O ') || fisn.startsWith('NA/FX O ') || fisn.startsWith('NA/FX Op '));
}

export interface FisnInfo {
  product: Product;
  side: 'Call' | 'Put' | null;
  ccy1: string | null;
  ccy2: string | null;
}

/** Parse `NA/O {Type} {Put|Call|O} {CCY1} {CCY2}`; CCY1/CCY2 are alphabetical and Put/Call refers to CCY1. */
export function parseFisn(fisn: string | null): FisnInfo | null {
  if (!isOptionFisn(fisn)) return null;
  const f = fisn!;
  if (f.startsWith('NA/FX O Nstd')) {
    const m = /([A-Z]{3}) ([A-Z]{3})\s*$/.exec(f);
    return { product: 'NONSTD', side: null, ccy1: m?.[1] ?? null, ccy2: m?.[2] ?? null };
  }
  if (f.startsWith('NA/FX ')) return { product: 'OTHER', side: null, ccy1: null, ccy2: null };
  const m = /^NA\/O (.+?) (Call|Put|O) ([A-Z]{3}) ([A-Z]{3})\s*$/.exec(f);
  if (!m) return { product: 'OTHER', side: null, ccy1: null, ccy2: null };
  const t = m[1];
  const product: Product =
    t === 'Van' ? 'VANILLA' : t === 'NDO' ? 'NDO' : t === 'Bar' ? 'BARRIER' : t === 'Dig' ? 'DIGITAL' : t === 'DigBar' ? 'DIGITAL_BARRIER' : t === 'Targ' ? 'TARF' : t.startsWith('Fwd') ? 'FWD_VOL' : 'OTHER';
  return { product, side: m[2] === 'O' ? null : (m[2] as 'Call' | 'Put'), ccy1: m[3], ccy2: m[4] };
}

/** A normalized option leg, oriented to the market-convention pair. Amounts are in the stated currency. */
export interface OptionLeg {
  disseminationId: string;
  originalId: string | null;
  action: string;
  eventType: string | null;
  execTs: number;
  eventTs: number | null;
  pair: string; // e.g. EURUSD (market convention)
  base: string;
  quote: string;
  product: Product;
  isCall: boolean;
  /** The other side, when the labels conflict (resolve by pricing both ways). */
  altIsCall: boolean | null;
  strike: number; // quote per 1 base
  strikeRaw: number;
  expiryDate: string;
  deliveryDate: string | null;
  /** FOR-notional amounts and DOM-notional amounts as disseminated (for interval intersection). */
  baseAmounts: number[];
  quoteAmounts: number[];
  /** Best single estimate of the base notional (lower bound if capped). */
  notionalBase: number;
  capped: boolean;
  premium: number;
  premiumCcy: string;
  packageFlag: boolean;
  packageKey: string | null;
  platform: string | null;
  cleared: string | null;
  flags: number;
  upi: string | null;
  fisn: string | null;
}

export interface NormalizeResult {
  leg: OptionLeg | null;
  /** Why the row was not normalized (non-option, lifecycle-only, missing fields…). */
  skip?: string;
}

const logDist = (a: number, b: number) => Math.abs(Math.log(a / b));

/**
 * SDR record → option leg (plan §4.2 steps 2–5, research 01 §5.4, §9.5).
 * Pair comes from the two notional-leg currencies, not the pair labels. The strike is oriented by
 * comparing K and 1/K with leg ratio N_quote/N_base. Side prefers the call/put currency fields and
 * falls back to the FISN (side refers to the alphabetically-first currency).
 */
export function normalizeRecord(r: SdrRecord): NormalizeResult {
  const fi = parseFisn(r.fisn);
  if (!fi) return { leg: null, skip: r.fisn ? 'NOT_OPTION' : 'NO_PRODUCT' };
  if (r.execTs === null) return { leg: null, skip: 'NO_EXEC_TS' };
  let flags = 0;

  // pair from notional legs (fallback: FISN currencies, then underlier name)
  let c1 = r.ccy1;
  let c2 = r.ccy2;
  if (!c1 || !c2 || c1 === c2) {
    c1 = fi.ccy1;
    c2 = fi.ccy2;
  }
  if ((!c1 || !c2) && r.underlier) {
    const m = /([A-Z]{3}) ([A-Z]{3})/.exec(r.underlier);
    if (m) {
      c1 = m[1];
      c2 = m[2];
    }
  }
  if (!c1 || !c2 || c1 === c2) return { leg: null, skip: 'NO_PAIR' };
  const [base, quote] = orientPair(c1, c2);
  const pair = base + quote;

  // amounts by currency. Leg 2 ÷ Leg 1 ≈ strike on 99.7% of vanillas (research 01 §3.1); the call/put
  // amounts are sometimes inconsistent with the legs, so they are only used when they agree.
  let capped = r.notional1.capped || r.notional2.capped || r.callAmount.capped || r.putAmount.capped;
  if (capped) flags |= FLAG.CAPPED;
  const ok = (a: { value: number; capped: boolean }) => Number.isFinite(a.value) && a.value > 0 && !a.capped;
  let legBase = NaN;
  let legQuote = NaN;
  if (r.ccy1 === base && ok(r.notional1)) legBase = r.notional1.value;
  if (r.ccy2 === base && ok(r.notional2)) legBase = r.notional2.value;
  if (r.ccy1 === quote && ok(r.notional1)) legQuote = r.notional1.value;
  if (r.ccy2 === quote && ok(r.notional2)) legQuote = r.notional2.value;
  const cp: { ccy: string | null; a: { value: number; capped: boolean } }[] = [
    { ccy: r.callCcy, a: r.callAmount },
    { ccy: r.putCcy, a: r.putAmount },
  ];

  // strike orientation
  const kRaw = r.strike;
  if (!(kRaw > 0)) return { leg: null, skip: 'NO_STRIKE' };
  let strike = kRaw;
  const orient = (ratio: number) => {
    const dK = logDist(kRaw, ratio);
    const dInv = logDist(1 / kRaw, ratio);
    if (dInv < dK) {
      strike = 1 / kRaw;
      flags |= FLAG.STRIKE_INVERTED;
    }
    if (Math.min(dK, dInv) > 0.02) flags |= FLAG.STRIKE_RATIO_MISMATCH;
  };
  if (Number.isFinite(legBase) && Number.isFinite(legQuote)) orient(legQuote / legBase);
  else {
    const cb = cp.find((x) => x.ccy === base && ok(x.a));
    const cq = cp.find((x) => x.ccy === quote && ok(x.a));
    if (cb && cq) orient(cq.a.value / cb.a.value);
    // otherwise the strike is left as reported; the engine re-checks K vs 1/K against spot
  }

  const baseAmounts: number[] = [];
  const quoteAmounts: number[] = [];
  if (Number.isFinite(legBase)) baseAmounts.push(legBase);
  if (Number.isFinite(legQuote)) quoteAmounts.push(legQuote);
  const refBase = Number.isFinite(legBase) ? legBase : Number.isFinite(legQuote) ? legQuote / strike : NaN;
  let cpInconsistent = false;
  for (const { ccy, a } of cp) {
    if (!ok(a) || (ccy !== base && ccy !== quote)) continue;
    const asBase = ccy === base ? a.value : a.value / strike;
    // legs may be rounded per §43.4(f): allow the rounding half-width plus strike rounding
    const tol = Number.isFinite(refBase) ? (looksRounded(refBase) ? roundingHalfWidth(refBase) : 0) + 0.002 * refBase : 0;
    if (Number.isFinite(refBase) && Math.abs(asBase - refBase) > tol) {
      cpInconsistent = true;
      continue;
    }
    (ccy === base ? baseAmounts : quoteAmounts).push(a.value);
  }
  if (cpInconsistent) flags |= FLAG.CALLPUT_AMT_INCONSISTENT;
  const nb = baseAmounts.length ? Math.max(...baseAmounts) : NaN;
  const nq = quoteAmounts.length ? Math.max(...quoteAmounts) : NaN;

  // notional estimate: unrounded base amounts preferred, else quote/strike
  let notionalBase = NaN;
  const unrounded = baseAmounts.find((a) => Math.abs(a / 1e5 - Math.round(a / 1e5)) > 1e-9);
  if (unrounded !== undefined) notionalBase = unrounded;
  else if (Number.isFinite(nb)) notionalBase = nb;
  else if (Number.isFinite(nq)) notionalBase = nq / strike;
  if (capped && !Number.isFinite(notionalBase)) {
    // lower bound from the capped amount
    const lb = [r.notional1, r.notional2, r.callAmount, r.putAmount].find((a) => a.capped && Number.isFinite(a.value));
    const lbCcy = lb === r.notional1 ? r.ccy1 : lb === r.notional2 ? r.ccy2 : lb === r.callAmount ? r.callCcy : r.putCcy;
    if (lb) notionalBase = lbCcy === base ? lb.value : lb.value / strike;
  }

  // side
  let fromFields: boolean | null = null;
  if (r.callCcy === base || r.putCcy === quote) fromFields = true;
  else if (r.callCcy === quote || r.putCcy === base) fromFields = false;
  if (r.callCcy && r.putCcy && r.callCcy === r.putCcy) fromFields = null;
  let fromFisn: boolean | null = null;
  if (fi.side && fi.ccy1) fromFisn = fi.ccy1 === base ? fi.side === 'Call' : fi.side === 'Put';
  let isCall: boolean;
  let altIsCall: boolean | null = null;
  if (fromFields !== null) {
    isCall = fromFields;
    if (fromFisn !== null && fromFisn !== fromFields) {
      flags |= FLAG.SIDE_CONFLICT;
      altIsCall = fromFisn;
    }
  } else if (fromFisn !== null) {
    isCall = fromFisn;
    flags |= FLAG.SIDE_FROM_FISN;
  } else return { leg: null, skip: 'NO_SIDE' };

  // premium
  const premium = r.premium.value;
  const premiumCcy = r.premiumCcy ?? '';
  if (!(premium > 0)) flags |= FLAG.ZERO_PREMIUM;
  if (premiumCcy && premiumCcy !== base && premiumCcy !== quote) flags |= FLAG.PREMIUM_CCY_OUTSIDE_PAIR;
  if (premiumCcy === base) flags |= FLAG.PREMIUM_IN_BASE;

  if (fi.product === 'NDO' || (r.settleCcy1 && fi.product === 'VANILLA' && r.settleCcy1 !== '' && r.settleCcy1 !== base && r.settleCcy1 !== quote)) flags |= FLAG.NDO;
  if (fi.product !== 'VANILLA' && fi.product !== 'NDO') flags |= FLAG.EXOTIC;
  if (r.nonStd) flags |= FLAG.NONSTD_TERMS;
  if (r.lnofs) flags |= FLAG.LNOFS;
  if (r.block) flags |= FLAG.BLOCK;
  if (!r.expirationDate) return { leg: null, skip: 'NO_EXPIRY' };
  if (!Number.isFinite(notionalBase) || !premiumCcy) flags |= FLAG.MISSING_FIELDS;

  const packageFlag = r.packageFlag === true;
  return {
    leg: {
      disseminationId: r.disseminationId,
      originalId: r.originalId,
      action: r.action,
      eventType: r.eventType,
      execTs: r.execTs,
      eventTs: r.eventTs,
      pair,
      base,
      quote,
      product: fi.product,
      isCall,
      altIsCall,
      strike,
      strikeRaw: kRaw,
      expiryDate: r.expirationDate,
      deliveryDate: r.maturityDate,
      baseAmounts,
      quoteAmounts,
      notionalBase,
      capped,
      premium,
      premiumCcy,
      packageFlag,
      packageKey: packageFlag ? `${r.execTs}|${pair}|${r.expirationDate}` : null,
      platform: r.platform,
      cleared: r.cleared,
      flags,
      upi: r.upi,
      fisn: r.fisn,
    },
  };
}

/**
 * Package legs whose premiums are identical were split 50/50 from one package price (common in MXN;
 * research 01 §5.7). Marks SPLIT_PREMIUM on every such leg in place.
 */
export function markSplitPremiums(legs: OptionLeg[]): void {
  const groups = new Map<string, OptionLeg[]>();
  for (const l of legs) {
    if (!l.packageKey || l.action !== 'NEWT') continue;
    const g = groups.get(l.packageKey);
    if (g) g.push(l);
    else groups.set(l.packageKey, [l]);
  }
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const byPrem = new Map<string, OptionLeg[]>();
    for (const l of g) {
      const k = `${l.premiumCcy}|${l.premium}`;
      const arr = byPrem.get(k);
      if (arr) arr.push(l);
      else byPrem.set(k, [l]);
    }
    for (const arr of byPrem.values()) if (arr.length >= 2 && arr[0].premium > 0) for (const l of arr) l.flags |= FLAG.SPLIT_PREMIUM;
  }
}
