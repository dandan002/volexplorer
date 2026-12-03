import { greeks, makeCtx, MODELS, pillarsAt, type ModelId, type OptionCtx, type PairConfig, type SabrFit } from '@volexplorer/quant';
import { greekDef, type GreekKey } from './greekdefs';
import { YEAR } from './surface';
import type { Rates } from './types';

export interface Focus {
  call: boolean;
  K: number;
  /** Expiry cut, epoch seconds. */
  expTs: number;
  /** Base-currency notional. */
  N: number;
  printId: string | null;
}

export interface GreekInput {
  pair: PairConfig;
  focus: Focus;
  rates: Rates;
  greek: GreekKey;
  models: ModelId[];
  /** Points: time, spot, state vector (40). */
  pts: { t: number; S: number; x: number[] }[];
}

export type GreekSeries = Record<string, [number, number][]>;

export function ctxAt(cfg: PairConfig, f: Focus, rates: Rates, t: number, S: number, x: ArrayLike<number>, warm?: SabrFit | null): OptionCtx | null {
  const T = (f.expTs - t) / YEAR;
  if (!(T > 3600 / YEAR) || !(S > 0)) return null;
  return makeCtx({ S0: S, K: f.K, T, rd: rates.rd, rf: rates.rf, call: f.call, p: pillarsAt(x, T), pa: cfg.premiumAdjusted, warm });
}

/** Focus-option greek through time under each model (runs in the worker, or inline as a fallback). */
export function computeGreekSeries(inp: GreekInput): GreekSeries {
  const def = greekDef(inp.greek);
  const out: GreekSeries = {};
  for (const m of inp.models) out[m] = [];
  let warm: SabrFit | null = null;
  for (const pt of inp.pts) {
    const x = ctxAt(inp.pair, inp.focus, inp.rates, pt.t, pt.S, pt.x, warm);
    if (!x) continue;
    for (const m of inp.models) {
      try {
        const g = greeks(m, x);
        const v = def.f(g, inp.focus.N, inp.pair.pipFactor);
        if (Number.isFinite(v)) out[m].push([pt.t, v]);
      } catch {
        /* a model that fails at one point leaves a gap */
      }
    }
    if (x.sabr) warm = x.sabr;
  }
  return out;
}

export const MODEL_IDS = MODELS.map((m) => m.id);
