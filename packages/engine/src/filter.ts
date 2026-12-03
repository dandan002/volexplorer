import {
  arbitrageChecks, bracketTenor, businessDays, cloneState, coordOf, inflateTenor, nearestTenor, NT, observe, predict, rtsSmooth,
  sliceAt, stdDevs, update, type FilterStep, type KfState,
} from '@volexplorer/quant';
import type { SpotSeries } from '@volexplorer/market';
import { GATE, SNAPSHOT_SEC, type FilterMeta, type PairModel } from './model';

/** A priced print as the filter sees it. */
export interface FilterPrint {
  id: string;
  execTs: number;
  tau: number;
  fwd: number;
  strike: number;
  iv: number;
  /** IV under the other call/put label (side conflict), NaN otherwise. */
  ivAlt: number;
  ivErr: number;
  ivSpread: number;
}

export interface FilterEvent {
  id: string;
  execTs: number;
  applied: boolean;
  /** 'applied' | 'gated' | 'regime' (applied after a regime inflation). */
  kind: 'applied' | 'gated' | 'regime';
  z: number;
  /** Surface vol predicted at the print before the update. */
  h: number;
  obs: number;
  xc: number;
  tau: number;
  tenor: number;
  usedAlt: boolean;
  /** State after the event and its sd (Float32 for storage). */
  x: Float32Array;
  sd: Float32Array;
}

export interface Snapshot {
  ts: number;
  x: Float32Array;
  sd: Float32Array;
  stale: boolean[];
  arbFlags: number;
  spot: number;
  /** Prints applied since the previous snapshot. */
  nApplied: number;
}

export interface RunState {
  kf: KfState;
  meta: FilterMeta;
  /** Time (epoch s) the state is valid at. */
  t: number;
}

export function cloneRun(r: RunState): RunState {
  return {
    kf: cloneState(r.kf),
    meta: { ...r.meta, lastUpdate: [...r.meta.lastUpdate], spreadScale: [...r.meta.spreadScale], outliers: r.meta.outliers.map((o) => ({ ...o })) },
    t: r.t,
  };
}

/** FX trades Sunday ~21:00 UTC to Friday ~22:00 UTC. */
export function fxOpen(ts: number): boolean {
  const d = new Date(ts * 1000);
  const wd = d.getUTCDay();
  const h = d.getUTCHours() + d.getUTCMinutes() / 60;
  if (wd === 6) return false;
  if (wd === 5 && h >= 22) return false;
  if (wd === 0 && h < 21) return false;
  return true;
}

function advance(m: PairModel, r: RunState, t1: number, spot: SpotSeries | null): void {
  if (t1 <= r.t) return;
  const dt = businessDays(r.t, t1);
  const dlnS = m.B && spot ? spot.logReturn(r.t, t1) : 0;
  predict(r.kf, m.Q, dt, m.B, dlnS);
  r.t = t1;
}

export function staleFlags(meta: FilterMeta, now: number): boolean[] {
  const out: boolean[] = [];
  for (let t = 0; t < NT; t++) out.push(!meta.lastUpdate[t] || businessDays(meta.lastUpdate[t], now) > 1);
  return out;
}

/**
 * One scalar measurement for a print: resolves side conflicts against the surface, scales the
 * bid/offer part of R by the tenor's running innovation statistics, gates at 4σ and inflates a
 * tenor after ≥3 same-sign |z| > 3 outliers within 30 minutes (regime change).
 */
export function applyPrint(m: PairModel, r: RunState, p: FilterPrint, regime = true): Omit<FilterEvent, 'x' | 'sd'> {
  const pa = m.cfg.premiumAdjusted;
  const slice = sliceAt(r.kf.x, p.tau, p.fwd, pa);
  let obs = p.iv;
  let xc = coordOf(slice, p.strike, p.iv);
  let usedAlt = false;
  if (Number.isFinite(p.ivAlt)) {
    const xa = coordOf(slice, p.strike, p.ivAlt);
    const h1 = observe(r.kf.x, p.tau, xc).h;
    const h2 = observe(r.kf.x, p.tau, xa).h;
    if (Math.abs(p.ivAlt - h2) < Math.abs(p.iv - h1)) {
      obs = p.ivAlt;
      xc = xa;
      usedAlt = true;
    }
  }
  const tenor = nearestTenor(p.tau);
  const other = Math.max(p.ivErr * p.ivErr - p.ivSpread * p.ivSpread, 0);
  const R = other + (r.meta.spreadScale[tenor] * p.ivSpread) ** 2;
  let res = update(r.kf, p.tau, xc, obs, R, GATE);
  let kind: FilterEvent['kind'] = res.applied ? 'applied' : 'gated';
  if (!res.applied && regime && Math.abs(res.z) > 3) {
    const meta = r.meta;
    meta.outliers = meta.outliers.filter((o) => p.execTs - o.ts <= 1800);
    meta.outliers.push({ ts: p.execTs, tenor, z: res.z });
    const same = meta.outliers.filter((o) => o.tenor === tenor && Math.sign(o.z) === Math.sign(res.z));
    if (same.length >= 3) {
      // inflate enough that the triggering print sits near 2σ (at least ×9 in variance)
      const hph = Math.max(res.S - R, 1e-12);
      const innov = obs - res.h;
      inflateTenor(r.kf, tenor, Math.min(400, Math.max(9, (1.5 * (innov * innov / 4 - R)) / hph)));
      meta.outliers = meta.outliers.filter((o) => o.tenor !== tenor);
      res = update(r.kf, p.tau, xc, obs, R, GATE);
      if (res.applied) kind = 'regime';
    }
  }
  if (res.applied) {
    r.meta.nApplied++;
    const br = bracketTenor(p.tau);
    if (1 - br.lambda >= 0.2) r.meta.lastUpdate[br.a] = Math.max(r.meta.lastUpdate[br.a], p.execTs);
    if (br.lambda >= 0.2) r.meta.lastUpdate[br.b] = Math.max(r.meta.lastUpdate[br.b], p.execTs);
    // stochastic approximation of the spread scale toward E[z²] = 1
    const s = r.meta.spreadScale[tenor] * (1 + 0.01 * (Math.min(res.z * res.z, 9) - 1));
    r.meta.spreadScale[tenor] = Math.min(3, Math.max(0.5, s));
  }
  return { id: p.id, execTs: p.execTs, applied: res.applied, kind, z: res.z, h: res.h, obs, xc, tau: p.tau, tenor, usedAlt };
}

function snapshot(m: PairModel, r: RunState, spot: SpotSeries | null, nApplied: number): Snapshot {
  const sd = stdDevs(r.kf.P);
  return {
    ts: r.t,
    x: Float32Array.from(r.kf.x),
    sd: Float32Array.from(sd),
    stale: staleFlags(r.meta, r.t),
    arbFlags: arbitrageChecks(r.kf.x, m.cfg.premiumAdjusted).flags,
    spot: spot?.at(r.t, 3600)?.mid ?? NaN,
    nApplied,
  };
}

export interface IntradayResult {
  events: FilterEvent[];
  snapshots: Snapshot[];
}

/**
 * Run the intraday filter from r.t to `until` in execution order (mutates r): predict between
 * prints (spot–vol coupling + Q·business time), one update per print, and a snapshot at every
 * 5-minute boundary while the FX market is open.
 */
export function runIntraday(m: PairModel, r: RunState, prints: FilterPrint[], until: number, spot: SpotSeries | null, snapshotsFrom = -Infinity): IntradayResult {
  const ps = prints.filter((p) => p.execTs > r.t && p.execTs <= until).sort((a, b) => a.execTs - b.execTs || (a.id < b.id ? -1 : 1));
  const events: FilterEvent[] = [];
  const snaps: Snapshot[] = [];
  let b = Math.floor(r.t / SNAPSHOT_SEC) * SNAPSHOT_SEC + SNAPSHOT_SEC;
  let nSince = 0;
  const flush = (to: number) => {
    while (b <= to) {
      advance(m, r, b, spot);
      if (b >= snapshotsFrom && fxOpen(b)) {
        snaps.push(snapshot(m, r, spot, nSince));
        nSince = 0;
      }
      b += SNAPSHOT_SEC;
    }
  };
  for (const p of ps) {
    flush(p.execTs);
    advance(m, r, p.execTs, spot);
    const e = applyPrint(m, r, p);
    if (e.applied) nSince++;
    events.push({ ...e, x: Float32Array.from(r.kf.x), sd: Float32Array.from(stdDevs(r.kf.P)) });
  }
  flush(until);
  advance(m, r, until, spot);
  return { events, snapshots: snaps };
}

export interface DailyDay {
  date: string;
  /** 17:00 New York close of the trade date (epoch s). */
  closeTs: number;
  prints: FilterPrint[];
}

export interface DailyResult {
  filtered: { date: string; t: number; kf: KfState; meta: FilterMeta; nApplied: number; nGated: number; outcomes: { p: FilterPrint; applied: boolean; obs: number; z: number }[] }[];
  smoothed: KfState[];
  steps: FilterStep[];
}

/**
 * EOD model (plan §5.3): one prediction per trade date (close to close), then every print of the day
 * as an update; RTS smoothing over the window gives the best-estimate history. Late prints count here.
 */
export function runDaily(m: PairModel, start: RunState, days: DailyDay[], spot: SpotSeries | null): DailyResult {
  const r = cloneRun(start);
  const steps: FilterStep[] = [];
  const filtered: DailyResult['filtered'] = [];
  for (const d of days) {
    const dt = businessDays(r.t, d.closeTs);
    const dlnS = m.B && spot ? spot.logReturn(r.t, d.closeTs) : 0;
    const u = m.B && dlnS ? m.B.map((b) => b * dlnS) : null;
    predict(r.kf, m.Q, dt, m.B, dlnS);
    r.t = d.closeTs;
    const xp = Float64Array.from(r.kf.x);
    const Pp = Float64Array.from(r.kf.P);
    let nApplied = 0;
    let nGated = 0;
    const outcomes: DailyResult['filtered'][number]['outcomes'] = [];
    for (const p of [...d.prints].sort((a, b) => a.execTs - b.execTs)) {
      const e = applyPrint(m, r, p, false);
      if (e.applied) nApplied++;
      else nGated++;
      outcomes.push({ p, applied: e.applied, obs: e.obs, z: e.z });
    }
    steps.push({ xp, Pp, xf: Float64Array.from(r.kf.x), Pf: Float64Array.from(r.kf.P), u });
    filtered.push({ date: d.date, t: d.closeTs, kf: cloneState(r.kf), meta: cloneRun(r).meta, nApplied, nGated, outcomes });
  }
  return { filtered, smoothed: rtsSmooth(steps), steps };
}

export function snapshotOf(m: PairModel, kf: KfState, meta: FilterMeta, ts: number, spot: number, nApplied: number): Snapshot {
  return {
    ts,
    x: Float32Array.from(kf.x),
    sd: Float32Array.from(stdDevs(kf.P)),
    stale: staleFlags(meta, ts),
    arbFlags: arbitrageChecks(kf.x, m.cfg.premiumAdjusted).flags,
    spot,
    nApplied,
  };
}
