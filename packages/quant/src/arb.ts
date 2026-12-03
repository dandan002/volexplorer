import { black76 } from './gk';
import { makeSlice, smileAtX, strikeAtX, volAtStrike } from './smile';
import { NT, TENORS, tenorPillars } from './surface';

export const ARB_BUTTERFLY = 1;
export const ARB_CALENDAR = 2;

export interface ArbReport {
  flags: number;
  /** Per tenor: butterfly (negative density) found. */
  butterfly: boolean[];
  /** Per tenor i ≥ 1: total variance fell between tenor i−1 and i somewhere on the k-grid. */
  calendar: boolean[];
}

/**
 * Arbitrage checks run on every snapshot (plan §5.3, research 03 §3.7):
 * butterfly — undiscounted call prices convex in K (Breeden–Litzenberger density ≥ 0);
 * calendar — total variance non-decreasing in T at fixed log-moneyness k = ln(K/F).
 * Forward F is set to 1 (checks are scale-free in k); flags are reported, never clipped.
 */
export function arbitrageChecks(x: ArrayLike<number>, pa: boolean): ArbReport {
  const butterfly: boolean[] = [];
  const calendar: boolean[] = [];
  const kGrid: number[] = [];
  for (let i = -30; i <= 30; i++) kGrid.push(i * 0.01);
  let prevW: number[] | null = null;
  for (let t = 0; t < NT; t++) {
    const T = TENORS[t].T;
    const s = makeSlice(tenorPillars(x, t), 1, T, pa);
    // butterfly on a strike grid spanning the 3Δ wings
    const Ks: number[] = [];
    for (let i = 0; i <= 60; i++) Ks.push(strikeAtX(s, 0.46 - (0.92 * i) / 60));
    Ks.sort((a, b) => a - b);
    const C = Ks.map((K) => black76(1, K, T, volAtStrike(s, K), 1));
    let bad = false;
    for (let i = 1; i < Ks.length - 1; i++) {
      const h1 = Ks[i] - Ks[i - 1];
      const h2 = Ks[i + 1] - Ks[i];
      if (h1 <= 0 || h2 <= 0) continue;
      const d2 = (2 * ((C[i + 1] - C[i]) / h2 - (C[i] - C[i - 1]) / h1)) / (h1 + h2);
      if (d2 < -1e-6) {
        bad = true;
        break;
      }
    }
    butterfly.push(bad || smileAtX(s.c, 0) <= 0);
    // calendar at fixed k: limit the grid to ±3.5 sd of this tenor
    const sd = s.p.atm * Math.sqrt(T);
    const w = kGrid.map((k) => (Math.abs(k) <= 3.5 * sd ? volAtStrike(s, Math.exp(k)) ** 2 * T : NaN));
    if (prevW) {
      let calBad = false;
      for (let i = 0; i < kGrid.length; i++) if (Number.isFinite(w[i]) && Number.isFinite(prevW[i]) && w[i] < prevW[i] - 1e-7) calBad = true;
      calendar.push(calBad);
    } else calendar.push(false);
    prevW = w;
  }
  const flags = (butterfly.some(Boolean) ? ARB_BUTTERFLY : 0) | (calendar.some(Boolean) ? ARB_CALENDAR : 0);
  return { flags, butterfly, calendar };
}
