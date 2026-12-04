import type { Greeks } from '@volexplorer/quant';

export type GreekKey = 'dS' | 'dPA' | 'gam' | 'vega' | 'vanna' | 'volga' | 'theta' | 'pips';

export interface GreekDef {
  k: GreekKey;
  label: string;
  /** Decimals, or amount formatting (quote ccy × notional). */
  d?: number;
  amt?: boolean;
  f: (g: Greeks, N: number, pipFactor: number) => number;
}

export const GREEKS: GreekDef[] = [
  { k: 'dS', label: 'Delta, spot (%)', d: 1, f: (g) => g.delta * 100 },
  { k: 'dPA', label: 'Delta, premium-adj. (%)', d: 1, f: (g) => (g.delta - g.p0 / g.S) * 100 },
  { k: 'gam', label: 'Gamma (Δ% per 1% spot)', d: 2, f: (g) => g.gamma * g.S },
  { k: 'vega', label: 'Vega (quote ccy per vol pt)', amt: true, f: (g, N) => g.vega * N },
  { k: 'vanna', label: 'Vanna (Δ% per vol pt)', d: 2, f: (g) => g.vanna * 100 },
  { k: 'volga', label: 'Volga (vega per vol pt)', amt: true, f: (g, N) => g.volga * N },
  { k: 'theta', label: 'Theta (quote ccy per day)', amt: true, f: (g, N) => g.theta * N },
  { k: 'pips', label: 'Premium (pips)', d: 1, f: (g, _N, pf) => g.p0 * pf },
];

export const greekDef = (k: GreekKey) => GREEKS.find((g) => g.k === k)!;
