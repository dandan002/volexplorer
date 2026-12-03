import { atmDnsStrike, deltaCoord, strikeAtCoord } from './delta';

/** The five quoted values at one tenor, as decimals (0.07 = 7 vol). RR = call − put; BF is the smile butterfly. */
export interface Pillars {
  atm: number;
  rr25: number;
  bf25: number;
  rr10: number;
  bf10: number;
}

export const QUOTES = ['atm', 'rr25', 'bf25', 'rr10', 'bf10'] as const;
export type Quote = (typeof QUOTES)[number];
export type Coeffs = [number, number, number, number, number];

/** Smile coordinate clamp: beyond ~3Δ the quartic is held flat. */
export const X_CLAMP = 0.47;
const VOL_FLOOR = 0.005;

const D1 = 0.25 * 0.064 - 0.015625 * 0.4; // 0.00975
const D2 = 0.0625 * 0.0256 - 0.00390625 * 0.16; // 0.000975

/**
 * Quartic in x = (call delta − 0.5) through ATM and the 25Δ/10Δ RR and BF (prototype math).
 * σ(x) = c0 + c1 x + c2 x² + c3 x³ + c4 x⁴, with σ(∓0.25) = ATM + BF25 ± RR25/2, σ(∓0.40) = ATM + BF10 ± RR10/2.
 */
export function smileCoeffs(p: Pillars): Coeffs {
  const r1 = -p.rr25 / 2;
  const r2 = -p.rr10 / 2;
  const a1 = (r1 * 0.064 - 0.015625 * r2) / D1;
  const a3 = (0.25 * r2 - 0.4 * r1) / D1;
  const a2 = (p.bf25 * 0.0256 - 0.00390625 * p.bf10) / D2;
  const a4 = (0.0625 * p.bf10 - 0.16 * p.bf25) / D2;
  return [p.atm, a1, a2, a3, a4];
}

export function clampX(x: number): number {
  return Math.max(-X_CLAMP, Math.min(X_CLAMP, x));
}

export function smileAtX(c: Coeffs, x: number): number {
  x = clampX(x);
  return Math.max(VOL_FLOOR, c[0] + x * (c[1] + x * (c[2] + x * (c[3] + x * c[4]))));
}

/**
 * The smile is linear in the pillars: σ(x) = Σ_q w_q(x)·pillar_q. Returns w in QUOTES order.
 * This is what makes the Kalman observation linear within a tenor.
 */
export function smileBasis(x: number): Coeffs {
  x = clampX(x);
  const x2 = x * x;
  const x3 = x2 * x;
  const x4 = x2 * x2;
  return [1, (-0.032 * x + 0.2 * x3) / D1, (0.0256 * x2 - 0.16 * x4) / D2, (0.0078125 * x - 0.125 * x3) / D1, (-0.00390625 * x2 + 0.0625 * x4) / D2];
}

/** One expiry's smile in strike space. tau = vol time; F = outright forward; pa = premium-adjusted delta coordinate. */
export interface Slice {
  tau: number;
  F: number;
  pa: boolean;
  p: Pillars;
  c: Coeffs;
  kAtm: number;
}

export function makeSlice(p: Pillars, F: number, tau: number, pa: boolean): Slice {
  return { tau, F, pa, p, c: smileCoeffs(p), kAtm: atmDnsStrike(F, p.atm, tau, pa) };
}

/** Smile coordinate of strike K under vol v. */
export function coordOf(s: Slice, K: number, v: number): number {
  return deltaCoord(s.F, K, v, s.tau, s.pa, s.kAtm);
}

/** Vol at strike: fixed point σ = smile(x(K, σ)). */
export function volAtStrike(s: Slice, K: number): number {
  let v = s.p.atm;
  for (let i = 0; i < 40; i++) {
    const nv = smileAtX(s.c, coordOf(s, K, v));
    if (Math.abs(nv - v) < 1e-11) return nv;
    v = 0.5 * (v + nv);
  }
  return v;
}

/** Strike at smile coordinate x (x = +0.25 is the 25Δ put, −0.25 the 25Δ call). */
export function strikeAtX(s: Slice, x: number): number {
  if (Math.abs(x) < 1e-12) return s.kAtm;
  return strikeAtCoord(x, s.F, smileAtX(s.c, x), s.tau, s.pa);
}

/** Node vols at x = 0, −0.25 (25C), +0.25 (25P), −0.40 (10C), +0.40 (10P). */
export const NODE_X = [0, -0.25, 0.25, -0.4, 0.4] as const;

export function pillarsToNodes(p: Pillars): Coeffs {
  return [p.atm, p.atm + p.rr25 / 2 + p.bf25, p.atm - p.rr25 / 2 + p.bf25, p.atm + p.rr10 / 2 + p.bf10, p.atm - p.rr10 / 2 + p.bf10];
}

export function nodesToPillars(v: ArrayLike<number>): Pillars {
  return { atm: v[0], rr25: v[1] - v[2], bf25: (v[1] + v[2]) / 2 - v[0], rr10: v[3] - v[4], bf10: (v[3] + v[4]) / 2 - v[0] };
}

/** ∂node_k/∂pillar_q (rows nodes, cols QUOTES) and its inverse. */
export const NODE_FROM_PILLAR: number[][] = [
  [1, 0, 0, 0, 0],
  [1, 0.5, 1, 0, 0],
  [1, -0.5, 1, 0, 0],
  [1, 0, 0, 0.5, 1],
  [1, 0, 0, -0.5, 1],
];
export const PILLAR_FROM_NODE: number[][] = [
  [1, 0, 0, 0, 0],
  [0, 1, -1, 0, 0],
  [-1, 0.5, 0.5, 0, 0],
  [0, 0, 0, 1, -1],
  [-1, 0, 0, 0.5, 0.5],
];

export function pillarsToArray(p: Pillars): Coeffs {
  return [p.atm, p.rr25, p.bf25, p.rr10, p.bf10];
}
export function arrayToPillars(a: ArrayLike<number>, off = 0): Pillars {
  return { atm: a[off], rr25: a[off + 1], bf25: a[off + 2], rr10: a[off + 3], bf10: a[off + 4] };
}
