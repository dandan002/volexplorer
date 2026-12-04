/**
 * Per-print error budget s_σ (research 03 §2.3):
 * s² = (V/𝒱 · h_N/(√3 N))² + (|Δ| δS/𝒱)² + (|Δ| S δr τ_d/𝒱)² + (σ δτ/(2τ))² + s_spread²
 * All vols are decimals; V and 𝒱 in DOM per 1 FOR (𝒱 per 1.00 of vol).
 */
export interface ErrorBudgetInput {
  value: number;
  vega: number;
  /** Notional estimate and its uniform half-width (rounding). */
  notional: number;
  notionalHalfWidth: number;
  absDelta: number;
  S: number;
  /** Spot uncertainty at the execution time (absolute price units, 1σ). */
  spotSd: number;
  /** Uncertainty of the rate differential incl. basis (decimal per year, 1σ). */
  rateDiffSd: number;
  tauD: number;
  sigma: number;
  tau: number;
  /** Cut-time uncertainty in years (1σ). */
  tauSd: number;
  /** Bid/offer term (decimal vol). */
  spread: number;
}

export interface ErrorBudget {
  total: number;
  notional: number;
  spot: number;
  rates: number;
  cut: number;
  spread: number;
}

export function errorBudget(i: ErrorBudgetInput): ErrorBudget {
  const vg = Math.max(i.vega, 1e-12);
  const notional = i.notional > 0 ? ((i.value / vg) * i.notionalHalfWidth) / (Math.sqrt(3) * i.notional) : 0;
  const spot = (i.absDelta * i.spotSd) / vg;
  const rates = (i.absDelta * i.S * i.rateDiffSd * i.tauD) / vg;
  const cut = (i.sigma * i.tauSd) / (2 * Math.max(i.tau, 1e-9));
  const total = Math.sqrt(notional ** 2 + spot ** 2 + rates ** 2 + cut ** 2 + i.spread ** 2);
  return { total, notional, spot, rates, cut, spread: i.spread };
}

/**
 * Bid/offer term in vol (decimal) by tenor, smile coordinate and ticket size. Illustrative defaults
 * from research 03 §2.3 (0.1–0.2 vol ATM ≤3M, 0.3–0.5 vol at 10Δ, wider for small tickets).
 * The engine scales this by the running innovation statistics.
 */
export function spreadTerm(tau: number, xc: number, usdNotional: number): number {
  const ax = Math.min(Math.abs(xc), 0.47);
  let s = 0.0012 + 0.0055 * ax * ax * 4; // 0.12 vol ATM → ~0.33 vol at 25Δ... ~0.47 vol at 10Δ
  if (tau < 14 / 365) s *= 1.3; // very short-dated: event noise
  if (tau > 0.75) s *= 1.15;
  if (usdNotional > 0 && usdNotional < 5e6) s *= 1.8;
  else if (usdNotional > 0 && usdNotional < 15e6) s *= 1.25;
  if (ax > 0.4) s *= 1.5; // beyond 10Δ the quartic is extrapolated
  return s;
}

/** §43.4(f) rounding half-width for a reported amount that looks rounded. */
export function roundingHalfWidth(amount: number): number {
  if (amount < 1e6) return 0.5e5;
  if (amount <= 100e6) return 0.5e6;
  if (amount <= 500e6) return 5e6;
  if (amount <= 1e9) return 25e6;
  return 50e6;
}

/** True when the amount sits on a rounding grid that §43.4(f) could have produced. */
export function looksRounded(amount: number): boolean {
  if (amount >= 1e6) return Math.abs(amount / 1e6 - Math.round(amount / 1e6)) < 1e-9;
  return Math.abs(amount / 1e5 - Math.round(amount / 1e5)) < 1e-9;
}

export interface Interval {
  lo: number;
  hi: number;
}

/**
 * FOR-notional interval from every disseminated amount (research 03 §2.3, interval intersection).
 * Each base-ccy amount gives [a ± h]; each quote-ccy amount gives [(a ± h)/K]. Unrounded amounts
 * get h = 0.5 unit. Returns the intersection, or the widest base interval if they conflict.
 */
export function notionalInterval(baseAmounts: number[], quoteAmounts: number[], K: number): Interval & { consistent: boolean } {
  const iv: Interval[] = [];
  const hw = (a: number) => (looksRounded(a) ? roundingHalfWidth(a) : 0.5);
  for (const a of baseAmounts) if (a > 0) iv.push({ lo: a - hw(a), hi: a + hw(a) });
  // strike is rounded too (≈5e-5 relative); widen the converted interval by that
  for (const a of quoteAmounts)
    if (a > 0) {
      const h = hw(a);
      iv.push({ lo: ((a - h) / K) * (1 - 5e-5), hi: ((a + h) / K) * (1 + 5e-5) });
    }
  if (!iv.length) return { lo: NaN, hi: NaN, consistent: false };
  let lo = -Infinity;
  let hi = Infinity;
  for (const x of iv) {
    lo = Math.max(lo, x.lo);
    hi = Math.min(hi, x.hi);
  }
  if (lo <= hi) return { lo, hi, consistent: true };
  const widest = iv.reduce((a, b) => (b.hi - b.lo > a.hi - a.lo ? b : a));
  return { ...widest, consistent: false };
}
