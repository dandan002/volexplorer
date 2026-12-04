import { ncdf, ninv } from './normal';

/**
 * FX delta conventions (research 03 §1.3). `spot` multiplies by DF_f; `premiumAdjusted`
 * uses K/F·N(ωd2) (premium paid in CCY1).
 */
export interface DeltaConv {
  premiumAdjusted: boolean;
  spot: boolean;
}

function d1d2(F: number, K: number, v: number, tau: number): [number, number] {
  const s = v * Math.sqrt(tau);
  const d1 = Math.log(F / K) / s + 0.5 * s;
  return [d1, d1 - s];
}

/** Signed delta (+ for calls, − for puts) in the given convention. DFf = foreign discount factor, used for spot delta. */
export function deltaIn(conv: DeltaConv, F: number, K: number, v: number, tau: number, isCall: boolean, DFf = 1): number {
  const w = isCall ? 1 : -1;
  const [d1, d2] = d1d2(F, K, v, tau);
  const base = conv.premiumAdjusted ? w * (K / F) * ncdf(w * d2) : w * ncdf(w * d1);
  return conv.spot ? base * DFf : base;
}

/** ATM delta-neutral straddle strike: F·e^{+σ²τ/2} (non-PA) or F·e^{−σ²τ/2} (PA). Same for spot and forward delta. */
export function atmDnsStrike(F: number, v: number, tau: number, premiumAdjusted: boolean): number {
  return F * Math.exp((premiumAdjusted ? -0.5 : 0.5) * v * v * tau);
}

/**
 * Strike for a given absolute delta on the OTM branch (call: K above ATM, put: K below).
 * Closed form for non-PA; bracketed bisection in ln K for PA, whose call delta is not monotone in K.
 */
export function strikeFromDelta(absDelta: number, isCall: boolean, F: number, v: number, tau: number, conv: DeltaConv, DFf = 1): number {
  const sq = v * Math.sqrt(tau);
  const df = conv.spot ? absDelta / DFf : absDelta; // forward-equivalent delta
  if (!conv.premiumAdjusted) {
    const d1 = isCall ? ninv(df) : -ninv(df);
    return F * Math.exp(-d1 * sq + 0.5 * sq * sq);
  }
  const target = df;
  const w = isCall ? 1 : -1;
  const f = (lnK: number) => {
    const K = Math.exp(lnK);
    const d2 = Math.log(F / K) / sq - 0.5 * sq;
    return (K / F) * ncdf(w * d2) - target;
  };
  const kAtm = Math.log(atmDnsStrike(F, v, tau, true));
  let lo: number, hi: number;
  if (isCall) {
    // PA call delta decreases on [K_atm, ∞); the non-PA strike for the same delta is an upper bound.
    lo = kAtm;
    const nonPa = strikeFromDelta(absDelta, true, F, v, tau, { premiumAdjusted: false, spot: conv.spot }, DFf);
    hi = Math.max(Math.log(nonPa), kAtm + 1e-9) + 1e-9;
    if (f(lo) < 0) return Math.exp(lo); // asked for more delta than the ATM strike carries
  } else {
    // PA put |delta| increases in K everywhere.
    lo = Math.log(F) - 12 * sq;
    hi = kAtm;
    if (f(hi) < 0) return Math.exp(hi);
  }
  for (let i = 0; i < 200; i++) {
    const mid = 0.5 * (lo + hi);
    const fm = f(mid);
    // call: f decreasing in K; put: f increasing in K
    if ((isCall && fm > 0) || (!isCall && fm < 0)) lo = mid;
    else hi = mid;
    if (hi - lo < 1e-14) break;
  }
  return Math.exp(0.5 * (lo + hi));
}

/**
 * The smile coordinate x used by the pillar smile (prototype convention: x = call delta − 0.5,
 * so 25Δ put → +0.25, ATM → 0, 25Δ call → −0.25). Built from OTM forward deltas in the pair's
 * PA/non-PA convention: put branch x = 0.5 − |Δp| for K below ATM, call branch x = Δc − 0.5 above.
 * For non-PA forward delta this is exactly N(d1) − 0.5 on both branches.
 */
export function deltaCoord(F: number, K: number, v: number, tau: number, premiumAdjusted: boolean, kAtm?: number): number {
  const s = v * Math.sqrt(tau);
  const d1 = Math.log(F / K) / s + 0.5 * s;
  if (!premiumAdjusted) return ncdf(d1) - 0.5;
  const d2 = d1 - s;
  const ka = kAtm ?? atmDnsStrike(F, v, tau, true);
  if (K >= ka) return (K / F) * ncdf(d2) - 0.5;
  return 0.5 - (K / F) * ncdf(-d2);
}

/** Inverse of deltaCoord: strike at smile coordinate x for vol v. */
export function strikeAtCoord(x: number, F: number, v: number, tau: number, premiumAdjusted: boolean): number {
  if (!premiumAdjusted) {
    const sq = v * Math.sqrt(tau);
    return F * Math.exp(-ninv(0.5 + x) * sq + 0.5 * sq * sq);
  }
  const conv = { premiumAdjusted: true, spot: false };
  if (Math.abs(x) < 1e-12) return atmDnsStrike(F, v, tau, true);
  return x < 0 ? strikeFromDelta(0.5 + x, true, F, v, tau, conv) : strikeFromDelta(0.5 - x, false, F, v, tau, conv);
}
