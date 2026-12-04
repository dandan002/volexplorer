'use client';
import { useMemo } from 'react';
import { nearestTenor, pairConfig, tenorIndex, type PairConfig } from '@volexplorer/quant';
import { useUi } from './store';
import { indexAtOrBefore, lastAtOrBefore, spotOf } from './surface';
import type { Bar, Print, Rates, Snap } from './types';

export interface FlowBar {
  t: number;
  calls: number;
  puts: number;
}

/** Everything the panels draw, derived from the loaded payload for the current timeframe. */
export interface View {
  cfg: PairConfig;
  daily: boolean;
  bars: Bar[];
  barSec: number;
  snaps: Snap[];
  prints: Print[];
  flow: FlowBar[];
  ref: Snap | null;
  rates: Rates;
  /** Scrubber steps (snapshot times). */
  steps: number[];
  head: number;
  settledThrough: number | null;
  now: number;
}

const BAR_SEC = { '1m': 60, '5m': 300, '15m': 900, '1H': 3600, '1D': 86400 } as const;

export function useView(): View | null {
  const { pair, tf, intraday, daily } = useUi();
  return useMemo(() => {
    const cfg = pairConfig(pair);
    if (tf === '1D') {
      if (!daily || daily.pair !== pair) return null;
      const snaps = daily.smoothed.length ? daily.smoothed : daily.filtered;
      const steps = snaps.map((s) => s.t);
      return {
        cfg,
        daily: true,
        bars: daily.bars,
        barSec: 86400,
        snaps,
        prints: [],
        flow: daily.flow.map((f) => ({ t: f.t, calls: f.calls, puts: f.puts })),
        ref: null,
        rates: daily.rates,
        steps,
        head: steps.length ? steps[steps.length - 1] : daily.now,
        settledThrough: null,
        now: daily.now,
      };
    }
    if (!intraday || intraday.pair !== pair || intraday.tf !== tf) return null;
    const barSec = BAR_SEC[tf];
    const fl = new Map<number, FlowBar>();
    for (const p of intraday.prints) {
      if (p.lifecycle === 'CANCELLED' || !p.usdN) continue;
      const t = Math.floor(p.t / barSec) * barSec;
      let b = fl.get(t);
      if (!b) fl.set(t, (b = { t, calls: 0, puts: 0 }));
      if (p.call) b.calls += p.usdN;
      else b.puts += p.usdN;
    }
    const steps = intraday.snaps.map((s) => s.t);
    return {
      cfg,
      daily: false,
      bars: intraday.bars,
      barSec,
      snaps: intraday.snaps,
      prints: intraday.prints,
      flow: [...fl.values()].sort((a, b) => a.t - b.t),
      ref: intraday.ref,
      rates: intraday.rates,
      steps,
      head: steps.length ? steps[steps.length - 1] : intraday.to,
      settledThrough: intraday.settledThrough,
      now: intraday.now,
    };
  }, [pair, tf, intraday, daily]);
}

export interface AsOf {
  t: number;
  live: boolean;
  snap: Snap | null;
  S: number | null;
  idx: number;
}

export function asOfOf(v: View, asOf: number | null): AsOf {
  const t = asOf ?? v.head;
  const idx = indexAtOrBefore(v.steps, t);
  const snap = idx >= 0 ? v.snaps[idx] : null;
  return { t, live: asOf === null, snap, S: spotOf(snap, v.bars, t), idx };
}

export function useAsOf(v: View | null): AsOf | null {
  const asOf = useUi((s) => s.asOf);
  return useMemo(() => (v ? asOfOf(v, asOf) : null), [v, asOf]);
}

/** A print is visible at an as-of time once it has been disseminated. */
export const knownAt = (p: Print, t: number) => (p.dt ?? p.t) <= t;

export function tenorIdxOf(key: string): number {
  return tenorIndex(key);
}

export function printTenor(p: Print): number | null {
  return p.tau ? nearestTenor(p.tau) : null;
}

export function snapNear(v: View, t: number): Snap | null {
  return lastAtOrBefore(v.snaps, t);
}
