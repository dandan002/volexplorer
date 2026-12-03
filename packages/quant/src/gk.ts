import { ncdf, npdf } from './normal';

/**
 * Garman–Kohlhagen. Prices are in DOM (quote ccy) per 1 unit of FOR (base ccy).
 * Single-clock helpers take T for both vol and discounting (the prototype's form,
 * used by the finite-difference greeks). Two-clock pricing goes through black76()
 * with F and DF_d computed over the settlement clock.
 */
export function gkPrice(S: number, K: number, T: number, rd: number, rf: number, v: number, call: boolean): number {
  if (T <= 1e-12) return call ? Math.max(S - K, 0) : Math.max(K - S, 0);
  const sq = Math.sqrt(T);
  const F = S * Math.exp((rd - rf) * T);
  const dd = Math.exp(-rd * T);
  const d1 = (Math.log(F / K) + 0.5 * v * v * T) / (v * sq);
  const d2 = d1 - v * sq;
  return call ? dd * (F * ncdf(d1) - K * ncdf(d2)) : dd * (K * ncdf(-d2) - F * ncdf(-d1));
}

export function gkVega(S: number, K: number, T: number, rd: number, rf: number, v: number): number {
  if (T <= 1e-12) return 0;
  const sq = Math.sqrt(T);
  const F = S * Math.exp((rd - rf) * T);
  const d1 = (Math.log(F / K) + 0.5 * v * v * T) / (v * sq);
  return S * Math.exp(-rf * T) * npdf(d1) * sq;
}

/** Undiscounted Black-76 price for omega = +1 (call) / -1 (put). */
export function black76(F: number, K: number, tau: number, v: number, omega: 1 | -1): number {
  if (tau <= 0 || v <= 0) return Math.max(omega * (F - K), 0);
  const s = v * Math.sqrt(tau);
  const d1 = Math.log(F / K) / s + 0.5 * s;
  const d2 = d1 - s;
  return omega * (F * ncdf(omega * d1) - K * ncdf(omega * d2));
}

/** Undiscounted Black-76 vega (per 1.00 of vol). */
export function black76Vega(F: number, K: number, tau: number, v: number): number {
  if (tau <= 0 || v <= 0) return 0;
  const s = v * Math.sqrt(tau);
  const d1 = Math.log(F / K) / s + 0.5 * s;
  return F * npdf(d1) * Math.sqrt(tau);
}

export interface GkGreeks {
  value: number;
  deltaSpot: number;
  deltaFwd: number;
  deltaSpotPA: number;
  deltaFwdPA: number;
  gamma: number;
  vega: number;
  theta: number; // per year
  rhoD: number;
  rhoF: number;
  vanna: number;
  volga: number;
  charm: number; // per year
  speed: number;
  dualDelta: number;
}

/** Closed-form GK greeks (single clock), research doc 03 §4.1. Used to cross-check the FD greeks. */
export function gkGreeks(S: number, K: number, T: number, rd: number, rf: number, v: number, call: boolean): GkGreeks {
  const w = call ? 1 : -1;
  const sq = Math.sqrt(T);
  const Dd = Math.exp(-rd * T);
  const Df = Math.exp(-rf * T);
  const F = (S * Df) / Dd;
  const d1 = (Math.log(F / K) + 0.5 * v * v * T) / (v * sq);
  const d2 = d1 - v * sq;
  const nd1 = npdf(d1);
  const Nw1 = ncdf(w * d1);
  const Nw2 = ncdf(w * d2);
  const value = w * (S * Df * Nw1 - K * Dd * Nw2);
  const deltaSpot = w * Df * Nw1;
  const deltaFwd = w * Nw1;
  const deltaSpotPA = w * Df * (K / F) * Nw2;
  const deltaFwdPA = w * (K / F) * Nw2;
  const gamma = (Df * nd1) / (S * v * sq);
  const vega = S * Df * nd1 * sq;
  const theta = (-S * Df * nd1 * v) / (2 * sq) + w * (rf * S * Df * Nw1 - rd * K * Dd * Nw2);
  const rhoD = w * K * T * Dd * Nw2;
  const rhoF = -w * S * T * Df * Nw1;
  const vanna = (-Df * nd1 * d2) / v;
  const volga = (vega * d1 * d2) / v;
  const charm = w * rf * Df * Nw1 - (Df * nd1 * (2 * (rd - rf) * T - d2 * v * sq)) / (2 * T * v * sq);
  const speed = (-gamma / S) * (1 + d1 / (v * sq));
  const dualDelta = -w * Dd * Nw2;
  return { value, deltaSpot, deltaFwd, deltaSpotPA, deltaFwdPA, gamma, vega, theta, rhoD, rhoF, vanna, volga, charm, speed, dualDelta };
}
