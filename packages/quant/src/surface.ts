import { arrayToPillars, makeSlice, NODE_FROM_PILLAR, nodesToPillars, PILLAR_FROM_NODE, pillarsToNodes, smileBasis, volAtStrike, type Pillars, type Slice } from './smile';

/** Standard pillar tenors. T is ACT/365F years. */
export const TENORS = [
  { k: '1W', d: 7 },
  { k: '2W', d: 14 },
  { k: '1M', d: 30 },
  { k: '2M', d: 61 },
  { k: '3M', d: 91 },
  { k: '6M', d: 182 },
  { k: '9M', d: 273 },
  { k: '1Y', d: 365 },
].map((t) => ({ ...t, T: t.d / 365 }));

export type TenorKey = '1W' | '2W' | '1M' | '2M' | '3M' | '6M' | '9M' | '1Y';
export const NT = TENORS.length; // 8
export const NQ = 5; // atm, rr25, bf25, rr10, bf10
export const NX = NT * NQ; // 40

export const idx = (tenor: number, q: number) => tenor * NQ + q;

export function tenorPillars(x: ArrayLike<number>, tenor: number): Pillars {
  return arrayToPillars(x, tenor * NQ);
}

export function tenorIndex(key: string): number {
  return TENORS.findIndex((t) => t.k === key);
}

/** Nearest pillar tenor in log-time. */
export function nearestTenor(tau: number): number {
  let best = 0;
  let bd = Infinity;
  for (let i = 0; i < NT; i++) {
    const d = Math.abs(Math.log(tau / TENORS[i].T));
    if (d < bd) {
      bd = d;
      best = i;
    }
  }
  return best;
}

export interface Bracket {
  a: number;
  b: number; // equal to a when extrapolating flat
  lambda: number;
}

export function bracketTenor(tau: number): Bracket {
  if (tau <= TENORS[0].T) return { a: 0, b: 0, lambda: 0 };
  if (tau >= TENORS[NT - 1].T) return { a: NT - 1, b: NT - 1, lambda: 0 };
  let i = 0;
  while (TENORS[i + 1].T < tau) i++;
  return { a: i, b: i + 1, lambda: (tau - TENORS[i].T) / (TENORS[i + 1].T - TENORS[i].T) };
}

/**
 * Pillars at an arbitrary vol time: total variance is interpolated linearly in time at each
 * constant-delta node (ATM, 25Δ, 10Δ call and put), then re-expressed as ATM/RR/BF.
 * Flat vol outside [1W, 1Y].
 */
export function pillarsAt(x: ArrayLike<number>, tau: number): Pillars {
  const { a, b, lambda } = bracketTenor(tau);
  if (a === b) return tenorPillars(x, a);
  const na = pillarsToNodes(tenorPillars(x, a));
  const nb = pillarsToNodes(tenorPillars(x, b));
  const Ta = TENORS[a].T;
  const Tb = TENORS[b].T;
  const v = na.map((va, k) => Math.sqrt(Math.max(1e-10, ((1 - lambda) * va * va * Ta + lambda * nb[k] * nb[k] * Tb) / tau)));
  return nodesToPillars(v);
}

export interface PillarJacobian {
  pillars: Pillars;
  a: number;
  b: number;
  /** Ja[j][q] = ∂pillar_j(τ)/∂x[a,q]; Jb likewise for tenor b (null when flat). */
  Ja: number[][];
  Jb: number[][] | null;
}

const I5 = [0, 1, 2, 3, 4].map((i) => [0, 1, 2, 3, 4].map((j) => (i === j ? 1 : 0)));

export function pillarsAtWithJacobian(x: ArrayLike<number>, tau: number): PillarJacobian {
  const { a, b, lambda } = bracketTenor(tau);
  if (a === b) return { pillars: tenorPillars(x, a), a, b, Ja: I5, Jb: null };
  const na = pillarsToNodes(tenorPillars(x, a));
  const nb = pillarsToNodes(tenorPillars(x, b));
  const Ta = TENORS[a].T;
  const Tb = TENORS[b].T;
  const v: number[] = [];
  const ga: number[] = [];
  const gb: number[] = [];
  for (let k = 0; k < 5; k++) {
    const vk = Math.sqrt(Math.max(1e-10, ((1 - lambda) * na[k] * na[k] * Ta + lambda * nb[k] * nb[k] * Tb) / tau));
    v.push(vk);
    ga.push(((1 - lambda) * na[k] * Ta) / (vk * tau));
    gb.push((lambda * nb[k] * Tb) / (vk * tau));
  }
  // J = PILLAR_FROM_NODE · diag(g) · NODE_FROM_PILLAR
  const mk = (g: number[]) =>
    PILLAR_FROM_NODE.map((row) => [0, 1, 2, 3, 4].map((q) => row.reduce((s, pk, k) => s + pk * g[k] * NODE_FROM_PILLAR[k][q], 0)));
  return { pillars: nodesToPillars(v), a, b, Ja: mk(ga), Jb: mk(gb) };
}

/**
 * Observation model for a print at vol time tau and smile coordinate xc:
 * σ̂ = Σ_q w_q(xc)·pillar_q(τ; x). Returns σ̂ and H = ∂σ̂/∂x (length NX).
 */
export function observe(x: ArrayLike<number>, tau: number, xc: number): { h: number; H: Float64Array } {
  const J = pillarsAtWithJacobian(x, tau);
  const w = smileBasis(xc);
  const p = J.pillars;
  const h = Math.max(0.005, w[0] * p.atm + w[1] * p.rr25 + w[2] * p.bf25 + w[3] * p.rr10 + w[4] * p.bf10);
  const H = new Float64Array(NX);
  for (let q = 0; q < 5; q++) {
    let sa = 0;
    let sb = 0;
    for (let j = 0; j < 5; j++) {
      sa += w[j] * J.Ja[j][q];
      if (J.Jb) sb += w[j] * J.Jb[j][q];
    }
    H[idx(J.a, q)] += sa;
    if (J.Jb) H[idx(J.b, q)] += sb;
  }
  return { h, H };
}

/** Slice at vol time tau for forward F. */
export function sliceAt(x: ArrayLike<number>, tau: number, F: number, pa: boolean): Slice {
  return makeSlice(pillarsAt(x, tau), F, tau, pa);
}

/** Surface vol at strike K, vol time tau, forward F. */
export function surfaceVol(x: ArrayLike<number>, tau: number, F: number, K: number, pa: boolean): number {
  return volAtStrike(sliceAt(x, tau, F, pa), K);
}
