import { black76, black76Vega } from './gk';

export type IvCode = 'OK' | 'BELOW_INTRINSIC' | 'ABOVE_MAX' | 'NO_TIME_VALUE' | 'NOT_CONVERGED' | 'BAD_INPUT';

export interface IvResult {
  vol: number; // NaN unless code === 'OK'
  code: IvCode;
}

const VOL_LO = 1e-6;
const VOL_HI = 5;

/**
 * Implied vol from an undiscounted Black-76 price c (DOM per 1 FOR, paid at delivery).
 * Research 03 §2.1–2.2: bounds check, convert to the OTM option via parity, require time value,
 * then safeguarded Newton on the OTM price with a bisection fallback inside [1e-6, 5].
 */
export function impliedVolBlack(c: number, F: number, K: number, tau: number, omega: 1 | -1): IvResult {
  if (!(c >= 0) || !(F > 0) || !(K > 0) || !(tau > 0) || !Number.isFinite(c)) return { vol: NaN, code: 'BAD_INPUT' };
  const intrinsic = Math.max(omega * (F - K), 0);
  const upper = omega === 1 ? F : K;
  if (c < intrinsic - 1e-14 * F) return { vol: NaN, code: 'BELOW_INTRINSIC' };
  if (c >= upper) return { vol: NaN, code: 'ABOVE_MAX' };
  // OTM option via parity
  let w: 1 | -1 = omega;
  let p = c;
  if (omega * (F - K) > 0) {
    p = c - omega * (F - K);
    w = omega === 1 ? -1 : 1;
  }
  if (!(p > 1e-7 * F)) return { vol: NaN, code: 'NO_TIME_VALUE' };

  let lo = VOL_LO;
  let hi = VOL_HI;
  if (black76(F, K, tau, hi, w) < p) return { vol: NaN, code: 'ABOVE_MAX' };
  // Brenner–Subrahmanyam-style seed on the ATM-equivalent price, clamped into the bracket
  let v = Math.min(Math.max(Math.sqrt((2 * Math.PI) / tau) * (p / F) * 1.0 + 0.5 * Math.abs(Math.log(F / K)) / Math.sqrt(tau), 0.01), 1.5);
  for (let i = 0; i < 200; i++) {
    const diff = black76(F, K, tau, v, w) - p;
    if (diff === 0) return { vol: v, code: 'OK' };
    if (diff > 0) hi = v;
    else lo = v;
    const vg = black76Vega(F, K, tau, v);
    const step = vg > 1e-300 ? diff / vg : NaN;
    if (Number.isFinite(step) && Math.abs(step) < 1e-13 * v) return { vol: v - step, code: 'OK' };
    let nv = v - step;
    if (!(nv > lo && nv < hi)) nv = 0.5 * (lo + hi);
    if (hi - lo < 1e-14 * v) return { vol: nv, code: 'OK' };
    v = nv;
  }
  const diff = black76(F, K, tau, v, w) - p;
  return Math.abs(diff) < 1e-10 * F ? { vol: v, code: 'OK' } : { vol: NaN, code: 'NOT_CONVERGED' };
}

/** Prototype-compatible GK wrapper (single clock). Price in DOM per unit FOR, discounted to today. */
export function impliedVolGK(P: number, S: number, K: number, T: number, rd: number, rf: number, call: boolean): number {
  const F = S * Math.exp((rd - rf) * T);
  const c = P * Math.exp(rd * T);
  return impliedVolBlack(c, F, K, T, call ? 1 : -1).vol;
}
