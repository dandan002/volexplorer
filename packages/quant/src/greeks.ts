import { gkPrice, gkVega } from './gk';
import { impliedVolGK } from './iv';
import { calibSABR, haganVol, type SabrFit } from './sabr';
import { makeSlice, smileAtX, strikeAtX, volAtStrike, type Pillars, type Slice } from './smile';
import { NQ, pillarsAt, TENORS, bracketTenor } from './surface';

export type ModelId = 'flat' | 'ss' | 'sd' | 'vv' | 'sabr';

export const MODELS: { id: ModelId; name: string; short: string; tok: string; note: string }[] = [
  { id: 'flat', name: 'BS flat', short: 'Flat', tok: 's1', note: 'Garman–Kohlhagen with the ATM vol for the expiry. No smile. Reference line.' },
  { id: 'ss', name: 'Sticky strike', short: 'SStk', tok: 's2', note: 'Smile vol at the strike, held fixed as spot moves (R = 1).' },
  { id: 'sd', name: 'Sticky delta', short: 'SΔ', tok: 's3', note: 'Smile moves with spot; vol is set by delta (R = 0). The FX market convention.' },
  { id: 'vv', name: 'Vanna–volga', short: 'VV', tok: 's4', note: 'Castagna–Mercurio VV on 25Δ put / ATM / 25Δ call pillars; pillars re-strike as spot moves.' },
  { id: 'sabr', name: 'SABR β=1', short: 'SABR', tok: 's5', note: 'Hagan lognormal SABR fitted to five pillars; delta uses the Bartlett correction (α moves with F through ρν, R ≈ 2).' },
];

/** Everything a model needs to price one option at one as-of time (single clock T). */
export interface OptionCtx {
  S0: number;
  K: number;
  T: number;
  rd: number;
  rf: number;
  call: boolean;
  /** Pillars at T. */
  p: Pillars;
  pa: boolean;
  F0: number;
  slice: Slice;
  sigK: number;
  sabr: SabrFit | null;
  warm: SabrFit | null;
}

export function makeCtx(args: { S0: number; K: number; T: number; rd: number; rf: number; call: boolean; p: Pillars; pa: boolean; warm?: SabrFit | null }): OptionCtx {
  const F0 = args.S0 * Math.exp((args.rd - args.rf) * args.T);
  const slice = makeSlice(args.p, F0, args.T, args.pa);
  return { ...args, F0, slice, sigK: volAtStrike(slice, args.K), sabr: null, warm: args.warm ?? null };
}

export function ensureSabr(x: OptionCtx): SabrFit {
  if (!x.sabr) x.sabr = calibSABR(x.slice, x.warm);
  return x.sabr;
}

function bumpPillars(p: Pillars, dv: number): Pillars {
  return { ...p, atm: p.atm + dv };
}

/** First-order Castagna–Mercurio vanna–volga price on 25Δ put / ATM / 25Δ call pillars. */
export function vvPrice(x: OptionCtx, S: number, dv: number, T: number): number {
  if (T <= 1e-9) return x.call ? Math.max(S - x.K, 0) : Math.max(x.K - S, 0);
  const F = S * Math.exp((x.rd - x.rf) * T);
  const sl = makeSlice(bumpPillars(x.p, dv), F, T, x.pa);
  const sA = sl.p.atm;
  const s1 = smileAtX(sl.c, 0.25);
  const s3 = smileAtX(sl.c, -0.25);
  const K1 = strikeAtX(sl, 0.25);
  const K2 = sl.kAtm;
  const K3 = strikeAtX(sl, -0.25);
  const K = x.K;
  const Lg = Math.log;
  const bs = (k: number, v: number) => gkPrice(S, k, T, x.rd, x.rf, v, x.call);
  const vg = (k: number) => gkVega(S, k, T, x.rd, x.rf, sA);
  const w1 = ((vg(K) / vg(K1)) * Lg(K2 / K) * Lg(K3 / K)) / (Lg(K2 / K1) * Lg(K3 / K1));
  const w3 = ((vg(K) / vg(K3)) * Lg(K / K1) * Lg(K / K2)) / (Lg(K3 / K1) * Lg(K3 / K2));
  return bs(K, sA) + w1 * (bs(K1, s1) - bs(K1, sA)) + w3 * (bs(K3, s3) - bs(K3, sA));
}

type Pricer = (x: OptionCtx, S: number, dv: number, dT: number) => number;

export const PRICERS: Record<ModelId, Pricer> = {
  flat: (x, S, dv, dT) => gkPrice(S, x.K, x.T - dT, x.rd, x.rf, x.p.atm + dv, x.call),
  ss: (x, S, dv, dT) => gkPrice(S, x.K, x.T - dT, x.rd, x.rf, x.sigK + dv, x.call),
  sd: (x, S, dv, dT) => {
    const T = x.T - dT;
    if (T <= 1e-9) return x.call ? Math.max(S - x.K, 0) : Math.max(x.K - S, 0);
    const F = S * Math.exp((x.rd - x.rf) * T);
    return gkPrice(S, x.K, T, x.rd, x.rf, volAtStrike(makeSlice(x.p, F, T, x.pa), x.K) + dv, x.call);
  },
  vv: (x, S, dv, dT) => vvPrice(x, S, dv, x.T - dT),
  sabr: (x, S, dv, dT) => {
    const s = ensureSabr(x);
    const T = x.T - dT;
    if (T <= 1e-9) return x.call ? Math.max(S - x.K, 0) : Math.max(x.K - S, 0);
    const g = Math.exp((x.rd - x.rf) * T);
    const F = S * g;
    const F0 = x.S0 * g;
    // Bartlett: α co-moves with F through ρν (β = 1), vega bump scales α proportionally
    const a = Math.max(1e-4, (s.a + (s.rho * s.nu * (F - F0)) / F0) * (1 + dv / s.atm));
    return gkPrice(S, x.K, T, x.rd, x.rf, haganVol(F, x.K, T, a, s.rho, s.nu), x.call);
  },
};

export interface Greeks {
  S: number;
  T: number;
  /** Premium in DOM per 1 FOR. */
  p0: number;
  delta: number;
  gamma: number;
  /** Per 1 vol point. */
  vega: number;
  /** Change in vega per 1 vol point. */
  volga: number;
  /** Change in delta per 1 vol point. */
  vanna: number;
  /** Per calendar day. */
  theta: number;
  /** Change in delta per calendar day. */
  charm: number;
}

/** Finite-difference greeks on each model's own pricer: spot ±0.1%, vol ±1 pt, one calendar day. */
export function greeks(model: ModelId, x: OptionCtx, S?: number): Greeks {
  S = S ?? x.S0;
  const pr = PRICERS[model];
  const P = (s: number, dv: number, dT: number) => pr(x, s, dv, dT);
  const h = S * 1e-3;
  const k = 0.01;
  const dd = Math.min(1 / 365, x.T * 0.5);
  const sc = 1 / 365 / dd;
  const p0 = P(S, 0, 0);
  const pu = P(S + h, 0, 0);
  const pd = P(S - h, 0, 0);
  const vu = P(S, k, 0);
  const vd = P(S, -k, 0);
  const puv = P(S + h, k, 0);
  const pdv = P(S - h, k, 0);
  const pum = P(S + h, -k, 0);
  const pdm = P(S - h, -k, 0);
  const pt = P(S, 0, dd);
  const put = P(S + h, 0, dd);
  const pdt = P(S - h, 0, dd);
  const delta = (pu - pd) / (2 * h);
  return {
    S,
    T: x.T,
    p0,
    delta,
    gamma: (pu - 2 * p0 + pd) / (h * h),
    vega: (vu - vd) / 2,
    volga: vu - 2 * p0 + vd,
    vanna: (puv - pdv - (pum - pdm)) / (4 * h),
    theta: (pt - p0) * sc,
    charm: ((put - pdt) / (2 * h) - delta) * sc,
  };
}

/**
 * One delta formula across smile dynamics (research 03 §4.2):
 * Δ_R = Δ_BS + (𝒱/S)(R − 1)·∂σ/∂ln K, evaluated at the smile vol of K.
 * R = 1 sticky strike, R = 0 sticky delta, R ≈ 2 local vol / SABR-Bartlett.
 */
export function deltaR(x: OptionCtx, R: number): number {
  const h = 1e-4;
  const sUp = volAtStrike(x.slice, x.K * Math.exp(h));
  const sDn = volAtStrike(x.slice, x.K * Math.exp(-h));
  const dSigDlnK = (sUp - sDn) / (2 * h);
  const dS = x.S0 * 1e-4;
  const dBS = (gkPrice(x.S0 + dS, x.K, x.T, x.rd, x.rf, x.sigK, x.call) - gkPrice(x.S0 - dS, x.K, x.T, x.rd, x.rf, x.sigK, x.call)) / (2 * dS);
  const vega = gkVega(x.S0, x.K, x.T, x.rd, x.rf, x.sigK);
  return dBS + (vega / x.S0) * (R - 1) * dSigDlnK;
}

/** ∂σ/∂ln K at the ATM strike (for the empirical skew-stickiness ratio). */
export function atmSkewSlope(s: Slice): number {
  const h = 1e-4;
  return (volAtStrike(s, s.kAtm * Math.exp(h)) - volAtStrike(s, s.kAtm * Math.exp(-h))) / (2 * h);
}

/** Smile implied by the VV price at strike K (for overlaying the VV fit on the smile chart). */
export function vvImpliedVol(x: OptionCtx, K: number): number {
  const ctx = { ...x, K, call: true };
  return impliedVolGK(vvPrice(ctx, x.S0, 0, x.T), x.S0, K, x.T, x.rd, x.rf, true);
}

export interface PillarVega {
  tenor: string;
  atm: number;
  rr25: number;
  bf25: number;
  rr10: number;
  bf10: number;
}

/**
 * Vanna–volga pillar view: the option's vega to each state pillar (1 vol bump) at the tenors that
 * bracket its expiry, under sticky-strike repricing. Values are DOM per 1 FOR per vol point.
 */
export function pillarVegas(state: ArrayLike<number>, x: OptionCtx): PillarVega[] {
  const { a, b } = bracketTenor(x.T);
  const tenors = a === b ? [a] : [a, b];
  const base = gkPrice(x.S0, x.K, x.T, x.rd, x.rf, x.sigK, x.call);
  const names = ['atm', 'rr25', 'bf25', 'rr10', 'bf10'] as const;
  return tenors.map((t) => {
    const row: PillarVega = { tenor: TENORS[t].k, atm: 0, rr25: 0, bf25: 0, rr10: 0, bf10: 0 };
    for (let q = 0; q < NQ; q++) {
      const bumped = Float64Array.from(state as ArrayLike<number>);
      bumped[t * NQ + q] += 0.01;
      const sl = makeSlice(pillarsAt(bumped, x.T), x.F0, x.T, x.pa);
      row[names[q]] = gkPrice(x.S0, x.K, x.T, x.rd, x.rf, volAtStrike(sl, x.K), x.call) - base;
    }
    return row;
  });
}
