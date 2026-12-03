import {
  bracketTenor,
  makeSlice,
  NQ,
  pillarsAt,
  pillarsToNodes,
  smileAtX,
  strikeAtX,
  tenorPillars,
  TENORS,
  type Pillars,
} from '@volexplorer/quant';
import type { Bar, Rates, Snap } from './types';

export const YEAR = 365 * 86400;
export const QN = ['atm', 'rr25', 'bf25', 'rr10', 'bf10'] as const;
/** Smile coordinate nodes, put wing → call wing (x > 0 is the put side). */
export const NODES = [
  { x: 0.4, k: '10P' },
  { x: 0.25, k: '25P' },
  { x: 0, k: 'ATM' },
  { x: -0.25, k: '25C' },
  { x: -0.4, k: '10C' },
] as const;

export function fwd(S: number, r: Rates, tau: number): number {
  return S * Math.exp((r.rd - r.rf) * tau);
}

/** Last element with t ≤ target (binary search); null when none. */
export function lastAtOrBefore<T extends { t: number }>(xs: T[], target: number): T | null {
  let lo = 0;
  let hi = xs.length - 1;
  if (hi < 0 || xs[0].t > target) return null;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (xs[mid].t <= target) lo = mid;
    else hi = mid - 1;
  }
  return xs[lo];
}

export function indexAtOrBefore(ts: number[], target: number): number {
  let lo = 0;
  let hi = ts.length - 1;
  if (hi < 0 || ts[0] > target) return -1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ts[mid] <= target) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Pillar 1σ at vol time tau: linear between the bracketing tenors. */
export function sdAt(sd: ArrayLike<number>, tau: number): Pillars {
  const { a, b, lambda } = bracketTenor(tau);
  const g = (q: number) => (1 - lambda) * sd[a * NQ + q] + lambda * sd[b * NQ + q];
  return { atm: g(0), rr25: g(1), bf25: g(2), rr10: g(3), bf10: g(4) };
}

export function tenorSd(sd: ArrayLike<number>, tenor: number): Pillars {
  const o = tenor * NQ;
  return { atm: sd[o], rr25: sd[o + 1], bf25: sd[o + 2], rr10: sd[o + 3], bf10: sd[o + 4] };
}

export function spotOf(snap: Snap | null, bars: Bar[], t: number): number | null {
  if (snap?.spot) return snap.spot;
  const b = lastAtOrBefore(bars, t);
  return b ? b.c : null;
}

export interface SmilePoint {
  x: number;
  K: number;
  v: number;
  sd: number;
}

/**
 * Smile at a pillar tenor over the delta coordinate, with a 1σ band from the pillar
 * uncertainties (bumped one at a time, root-sum-square; pillar errors treated as independent).
 */
export function smileCurve(snap: Snap, S: number, rates: Rates, tenor: number, pa: boolean, n = 37): SmilePoint[] {
  const tau = TENORS[tenor].T;
  const p = tenorPillars(snap.x, tenor);
  const sd = tenorSd(snap.sd, tenor);
  const F = fwd(S, rates, tau);
  const slice = makeSlice(p, F, tau, pa);
  const bumped = QN.map((q) => makeSlice({ ...p, [q]: p[q] + sd[q] }, F, tau, pa).c);
  const out: SmilePoint[] = [];
  for (let i = 0; i < n; i++) {
    const x = 0.45 - (0.9 * i) / (n - 1);
    const v = smileAtX(slice.c, x);
    let var_ = 0;
    for (const c of bumped) var_ += (smileAtX(c, x) - v) ** 2;
    out.push({ x, K: strikeAtX(slice, x), v, sd: Math.sqrt(var_) });
  }
  return out;
}

export function nodesAt(snap: Snap, tenor: number): number[] {
  // pillarsToNodes order: ATM, 25C, 25P, 10C, 10P → reorder to NODES (10P, 25P, ATM, 25C, 10C)
  const n = pillarsToNodes(tenorPillars(snap.x, tenor));
  return [n[4], n[2], n[0], n[1], n[3]];
}

export function pillarsAtTau(snap: Snap, tau: number): Pillars {
  return pillarsAt(snap.x, tau);
}

/** Bucket a print's smile coordinate into the five node columns. */
export function nodeBucket(xc: number): number {
  if (xc >= 0.32) return 0;
  if (xc >= 0.12) return 1;
  if (xc > -0.12) return 2;
  if (xc > -0.32) return 3;
  return 4;
}
