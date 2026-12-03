import type { SpotBar, SpotTick } from './types';

/** Time-indexed spot series for one pair; mids from ticks or one-minute bars. ts in epoch seconds. */
export class SpotSeries {
  readonly ts: Float64Array;
  readonly mid: Float64Array;
  readonly spread: Float64Array;
  constructor(points: { ts: number; mid: number; spread: number }[]) {
    const p = [...points].filter((x) => Number.isFinite(x.mid) && x.mid > 0).sort((a, b) => a.ts - b.ts);
    this.ts = Float64Array.from(p.map((x) => x.ts));
    this.mid = Float64Array.from(p.map((x) => x.mid));
    this.spread = Float64Array.from(p.map((x) => x.spread));
  }
  static fromBars(bars: SpotBar[]): SpotSeries {
    // a bar's close is the price at the end of its minute
    return new SpotSeries(bars.map((b) => ({ ts: b.ts + 60, mid: b.c, spread: b.spread ?? NaN })));
  }
  static fromTicks(ticks: SpotTick[]): SpotSeries {
    return new SpotSeries(ticks.map((t) => ({ ts: t.ts / 1000, mid: (t.bid + t.ask) / 2, spread: t.ask - t.bid })));
  }
  get length(): number {
    return this.ts.length;
  }
  /**
   * Spot at `t` by linear interpolation between neighbouring points. Returns the gap (seconds to the
   * nearest observation) so callers can widen the error budget, and null beyond `maxGap`.
   */
  at(t: number, maxGap = 900): { mid: number; gap: number; spread: number } | null {
    const n = this.ts.length;
    if (!n) return null;
    let lo = 0, hi = n - 1;
    if (t <= this.ts[0]) return this.ts[0] - t <= maxGap ? { mid: this.mid[0], gap: this.ts[0] - t, spread: this.spread[0] } : null;
    if (t >= this.ts[n - 1]) return t - this.ts[n - 1] <= maxGap ? { mid: this.mid[n - 1], gap: t - this.ts[n - 1], spread: this.spread[n - 1] } : null;
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1;
      if (this.ts[m] <= t) lo = m; else hi = m;
    }
    const gap = Math.min(t - this.ts[lo], this.ts[hi] - t);
    if (gap > maxGap) return null;
    const w = (t - this.ts[lo]) / (this.ts[hi] - this.ts[lo] || 1);
    return { mid: this.mid[lo] * (1 - w) + this.mid[hi] * w, gap, spread: Number.isFinite(this.spread[lo]) ? this.spread[lo] : this.spread[hi] };
  }
  /** Log return between t0 and t1 (0 when either side is missing). */
  logReturn(t0: number, t1: number): number {
    const a = this.at(t0, 3600);
    const b = this.at(t1, 3600);
    return a && b ? Math.log(b.mid / a.mid) : 0;
  }
  /** Sub-series within [t0, t1]. */
  slice(t0: number, t1: number): SpotSeries {
    const pts: { ts: number; mid: number; spread: number }[] = [];
    for (let i = 0; i < this.ts.length; i++) if (this.ts[i] >= t0 && this.ts[i] <= t1) pts.push({ ts: this.ts[i], mid: this.mid[i], spread: this.spread[i] });
    return new SpotSeries(pts);
  }
}

/** Downsample bars to one point per `step` seconds (last close in each bucket) for storage. */
export function bucketBars(bars: SpotBar[], step: number): SpotBar[] {
  const m = new Map<number, SpotBar>();
  for (const b of bars) {
    const k = Math.floor(b.ts / step) * step;
    const cur = m.get(k);
    if (!cur) m.set(k, { ...b, ts: k });
    else m.set(k, { ...cur, h: Math.max(cur.h, b.h), l: Math.min(cur.l, b.l), c: b.c, spread: b.spread ?? cur.spread });
  }
  return [...m.values()].sort((a, b) => a.ts - b.ts);
}
