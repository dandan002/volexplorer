import { buildCov, priorState, NQ, NT, NX, idx, type CovSpec, type KfState, type PairConfig } from '@volexplorer/quant';

export const MODEL_VERSION = 'kf-1';

/** Prints this far beyond the last pillar are not applied (flat extrapolation past 1Y is unreliable). */
export const TAU_MAX = 400 / 365;
/** Shortest vol time a print may have to update the surface (overnight-ish options are event noise). */
export const TAU_MIN = 5 / 365;
/** Print IVs outside [floor, cap] × the pair's prior ATM are treated as misreported. */
export const IV_FLOOR_MULT = 0.25;
export const IV_CAP_MULT = 2.5;
/** Innovation gate (σ). */
export const GATE = 4;
/** Settle window (seconds): the settled state lags real time by this much (plan §5.4). */
export const SETTLE_SEC = 45 * 60;
export const SNAPSHOT_SEC = 300;

/** Scale factor for a pair's vol-of-vol relative to EURUSD-like levels. */
const lvl = (cfg: PairConfig) => cfg.prior.atm / 0.07;

/** Prior covariance (cold start): wide enough that the first day of prints dominates. */
export function priorSpec(cfg: PairConfig): CovSpec {
  const k = lvl(cfg);
  return {
    sd: { atm: 0.015 * k, rr25: 0.008 * k, bf25: 0.003 * k, rr10: 0.016 * k, bf10: 0.008 * k },
    tenorExponent: { atm: -0.15, rr25: -0.1, bf25: -0.1, rr10: -0.1, bf10: -0.1 },
    tenorCorrLength: 2.0,
    rrCorr: 0.9,
    bfCorr: 0.8,
  };
}

/** Process noise per business day (vol-of-vol), short tenors moving more than long ones. */
export function qSpec(cfg: PairConfig): CovSpec {
  const k = lvl(cfg);
  return {
    sd: { atm: 0.003 * k, rr25: 0.0012 * k, bf25: 0.0004 * k, rr10: 0.0024 * k, bf10: 0.0012 * k },
    tenorExponent: { atm: -0.35, rr25: -0.25, bf25: -0.2, rr10: -0.25, bf10: -0.2 },
    tenorCorrLength: 1.5,
    rrCorr: 0.9,
    bfCorr: 0.8,
  };
}

export interface PairModel {
  cfg: PairConfig;
  Q: Float64Array;
  /** Spot–vol coupling per state element (change per unit Δln S). */
  B: Float64Array | null;
}

const models = new Map<string, PairModel>();
export function pairModel(cfg: PairConfig): PairModel {
  let m = models.get(cfg.id);
  if (!m) {
    let B: Float64Array | null = null;
    const sv = cfg.spotVol;
    if (sv.atm || sv.rr25 || sv.rr10) {
      B = new Float64Array(NX);
      for (let t = 0; t < NT; t++) {
        B[idx(t, 0)] = sv.atm;
        B[idx(t, 1)] = sv.rr25;
        B[idx(t, 3)] = sv.rr10;
      }
    }
    m = { cfg, Q: buildCov(qSpec(cfg)), B };
    models.set(cfg.id, m);
  }
  return m;
}

export function coldStart(cfg: PairConfig): KfState {
  return priorState(cfg.prior, priorSpec(cfg));
}

/** Filter bookkeeping carried with the state between runs. */
export interface FilterMeta {
  /** Per tenor: exec time (epoch s) of the last applied print with weight ≥ 0.2 on that tenor. */
  lastUpdate: number[];
  /** Per tenor: running scale of the bid/offer term in R (re-estimated from innovations). */
  spreadScale: number[];
  /** Recent gated outliers (|z| > 3) for regime detection. */
  outliers: { ts: number; tenor: number; z: number }[];
  /** Count of applied prints since cold start. */
  nApplied: number;
}

export function freshMeta(): FilterMeta {
  return { lastUpdate: new Array(NT).fill(0), spreadScale: new Array(NT).fill(1), outliers: [], nApplied: 0 };
}

export const QUOTE_COUNT = NQ;
