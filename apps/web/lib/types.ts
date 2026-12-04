/** Shapes the data API returns (all times epoch seconds UTC, vols decimals). */
export type Tf = '1m' | '5m' | '15m' | '1H' | '1D';

export interface Bar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface Print {
  id: string;
  t: number;
  /** Dissemination time when known (slice), else null (counts from t). */
  dt: number | null;
  product: string;
  call: boolean;
  K: number;
  exp: string;
  expTs: number | null;
  N: number | null;
  usdN: number | null;
  capped: boolean;
  prem: number | null;
  premCcy: string | null;
  pkg: boolean;
  flags: number;
  lifecycle: string;
  spot: number | null;
  fwd: number | null;
  tau: number | null;
  iv: number | null;
  ivErr: number | null;
  xc: number | null;
  eligible: boolean | null;
  reason: string | null;
  /** Surface vol at the print before its update, innovation z, filter outcome. */
  surf: number | null;
  z: number | null;
  applied: boolean | null;
  kind: string | null;
  status: 'provisional' | 'final';
}

export interface Snap {
  t: number;
  settled: boolean;
  x: number[];
  sd: number[];
  stale: boolean[];
  arb: number;
  spot: number | null;
}

export interface Rates {
  rd: number;
  rf: number;
}

export interface IntradayPayload {
  pair: string;
  tf: Tf;
  from: number;
  to: number;
  bars: Bar[];
  prints: Print[];
  snaps: Snap[];
  /** Last EOD (filtered) state before the window: the reference for "surface change". */
  ref: Snap | null;
  rates: Rates;
  settledThrough: number | null;
  now: number;
}

export interface DailyPayload {
  pair: string;
  from: number;
  to: number;
  bars: Bar[];
  smoothed: Snap[];
  filtered: Snap[];
  flow: { t: number; calls: number; puts: number; n: number }[];
  rates: Rates;
  now: number;
}

export interface WatchRow {
  pair: string;
  spot: number | null;
  chg: number | null;
  atm1m: number | null;
  rr1m: number | null;
  t: number | null;
}

export interface JobStatus {
  job: string;
  started: number;
  finished: number | null;
  ok: boolean | null;
  error: string | null;
}
