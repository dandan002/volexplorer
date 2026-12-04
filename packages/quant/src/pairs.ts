import type { Cut } from './time';
import type { Pillars } from './smile';

/**
 * Market-convention ordering (research 01 §5.4, 03 §1.7):
 * EUR > GBP > AUD > NZD > USD > CAD > CHF > NOK > SEK > JPY, and USD before every EM currency.
 */
const PRIORITY = ['EUR', 'GBP', 'AUD', 'NZD', 'USD', 'CAD', 'CHF', 'NOK', 'SEK', 'DKK', 'JPY'];

/** Orient two currencies into market convention: returns [base (FOR), quote (DOM)]. */
export function orientPair(c1: string, c2: string): [string, string] {
  const r = (c: string) => {
    const i = PRIORITY.indexOf(c);
    return i === -1 ? PRIORITY.length + 1 : i; // EM after USD and the G10 list
  };
  const a = r(c1);
  const b = r(c2);
  if (a === b) return c1 < c2 ? [c1, c2] : [c2, c1];
  return a < b ? [c1, c2] : [c2, c1];
}

export type PairId = 'EURUSD' | 'USDJPY' | 'GBPUSD' | 'AUDUSD' | 'USDCAD' | 'USDCHF';

export interface PairConfig {
  id: PairId;
  base: string;
  quote: string;
  name: string;
  desc: string;
  /** Premium paid in CCY1 by market default → premium-adjusted delta (USDJPY, USDCHF, USDCAD). */
  premiumAdjusted: boolean;
  spotLag: 1 | 2;
  cut: Cut;
  /** Possible alternative cut seen in the market for this pair (widens the error budget). */
  altCut: Cut | null;
  /** Price multiplier for pips. */
  pipFactor: number;
  /** Decimals for spot and strikes. */
  dp: number;
  kDp: number;
  kTick: number;
  /** Rate currencies: domestic = quote, foreign = base. */
  rateCcyD: string;
  rateCcyF: string;
  /**
   * Cross-currency basis b in F = S·exp((r_d − r_f − b)·τ), decimal per year. A hand-maintained
   * estimate (plan §3): 0 for EUR, GBP, CAD, AUD; manual for JPY and CHF. Calibrate it against the
   * put–call-parity forwards logged by the pipeline.
   */
  basis: number;
  /** 1σ uncertainty of (r_d − r_f − b), decimal, for the per-print error budget. */
  rateDiffSd: number;
  /** Prior pillars at every tenor (decimals) for a cold-start filter. */
  prior: Pillars;
  /** Spot–vol coupling B: change in each quote per unit Δln S (0 = sticky-delta pillars). */
  spotVol: { atm: number; rr25: number; rr10: number };
  /** TrueFX symbol. */
  truefx: string;
  /** Twelve Data symbol. */
  twelvedata: string;
}

const P = (atm: number, rr25: number, bf25: number): Pillars => ({ atm, rr25, bf25, rr10: rr25 * 1.9, bf10: bf25 * 3.3 });

export const PAIRS: PairConfig[] = [
  {
    id: 'EURUSD', base: 'EUR', quote: 'USD', name: 'EUR/USD', desc: 'Euro / US Dollar',
    premiumAdjusted: false, spotLag: 2, cut: 'NY', altCut: null, pipFactor: 1e4, dp: 5, kDp: 4, kTick: 0.0005,
    rateCcyD: 'USD', rateCcyF: 'EUR', basis: 0, rateDiffSd: 0.0010,
    prior: P(0.07, 0.001, 0.0018), spotVol: { atm: 0, rr25: 0, rr10: 0 }, truefx: 'EUR/USD', twelvedata: 'EUR/USD',
  },
  {
    id: 'USDJPY', base: 'USD', quote: 'JPY', name: 'USD/JPY', desc: 'US Dollar / Japanese Yen',
    premiumAdjusted: true, spotLag: 2, cut: 'NY', altCut: 'TOK', pipFactor: 100, dp: 3, kDp: 2, kTick: 0.25,
    rateCcyD: 'JPY', rateCcyF: 'USD', basis: 0.0035, rateDiffSd: 0.0025,
    prior: P(0.095, -0.012, 0.0027), spotVol: { atm: 0, rr25: 0, rr10: 0 }, truefx: 'USD/JPY', twelvedata: 'USD/JPY',
  },
  {
    id: 'GBPUSD', base: 'GBP', quote: 'USD', name: 'GBP/USD', desc: 'British Pound / US Dollar',
    premiumAdjusted: false, spotLag: 2, cut: 'NY', altCut: null, pipFactor: 1e4, dp: 5, kDp: 4, kTick: 0.0005,
    rateCcyD: 'USD', rateCcyF: 'GBP', basis: 0, rateDiffSd: 0.0010,
    prior: P(0.075, -0.004, 0.002), spotVol: { atm: 0, rr25: 0, rr10: 0 }, truefx: 'GBP/USD', twelvedata: 'GBP/USD',
  },
  {
    id: 'AUDUSD', base: 'AUD', quote: 'USD', name: 'AUD/USD', desc: 'Australian Dollar / US Dollar',
    premiumAdjusted: false, spotLag: 2, cut: 'NY', altCut: 'TOK', pipFactor: 1e4, dp: 5, kDp: 4, kTick: 0.0005,
    rateCcyD: 'USD', rateCcyF: 'AUD', basis: 0, rateDiffSd: 0.0012,
    prior: P(0.09, -0.009, 0.0024), spotVol: { atm: 0, rr25: 0, rr10: 0 }, truefx: 'AUD/USD', twelvedata: 'AUD/USD',
  },
  {
    id: 'USDCAD', base: 'USD', quote: 'CAD', name: 'USD/CAD', desc: 'US Dollar / Canadian Dollar',
    premiumAdjusted: true, spotLag: 1, cut: 'NY', altCut: null, pipFactor: 1e4, dp: 5, kDp: 4, kTick: 0.0005,
    rateCcyD: 'CAD', rateCcyF: 'USD', basis: 0, rateDiffSd: 0.0010,
    prior: P(0.055, 0.003, 0.0016), spotVol: { atm: 0, rr25: 0, rr10: 0 }, truefx: 'USD/CAD', twelvedata: 'USD/CAD',
  },
  {
    id: 'USDCHF', base: 'USD', quote: 'CHF', name: 'USD/CHF', desc: 'US Dollar / Swiss Franc',
    premiumAdjusted: true, spotLag: 2, cut: 'NY', altCut: null, pipFactor: 1e4, dp: 5, kDp: 4, kTick: 0.0005,
    rateCcyD: 'CHF', rateCcyF: 'USD', basis: 0.001, rateDiffSd: 0.0020,
    prior: P(0.074, -0.006, 0.0022), spotVol: { atm: 0, rr25: 0, rr10: 0 }, truefx: 'USD/CHF', twelvedata: 'USD/CHF',
  },
];

export const PAIR_IDS = PAIRS.map((p) => p.id);

export function pairConfig(id: string): PairConfig {
  const c = PAIRS.find((p) => p.id === id);
  if (!c) throw new Error(`unknown pair ${id}`);
  return c;
}

export function isSupportedPair(id: string): id is PairId {
  return PAIRS.some((p) => p.id === id);
}

/** USD value of 1 unit of the pair's base currency at spot S (USD pairs only in v1). */
export function usdPerBase(cfg: PairConfig, S: number): number {
  if (cfg.base === 'USD') return 1;
  if (cfg.quote === 'USD') return S;
  return NaN;
}
