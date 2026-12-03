import { addDays, isoDate, isSupportedPair, nyClose, pairConfig, surfaceVol, type PairId } from '@volexplorer/quant';
import {
  deleteProvisional, iso, loadDailyBefore, loadFilterPrints, loadKfState, loadSpot, notifyPair, num, saveDaily, saveEvents, saveKfState,
  saveSnapshots, type Sql,
} from './db';
import { cloneRun, runDaily, runIntraday, snapshotOf, type DailyDay, type RunState } from './filter';
import { coldStart, freshMeta, MODEL_VERSION, pairModel, SETTLE_SEC, SNAPSHOT_SEC } from './model';

const isWeekday = (d: string) => {
  const w = new Date(d + 'T12:00:00Z').getUTCDay();
  return w !== 0 && w !== 6;
};

/** The `n` trade dates (weekdays) ending at `date` inclusive, oldest first. */
export function tradeDates(date: string, n: number): string[] {
  const out: string[] = [];
  let d = date;
  while (out.length < n) {
    if (isWeekday(d)) out.unshift(d);
    d = addDays(d, -1);
  }
  return out;
}

export const prevTradeDate = (d: string) => tradeDates(addDays(d, -1), 1)[0];

export interface SurfaceStepStats {
  pair: string;
  from: number;
  settledThrough: number;
  coldStart: boolean;
  settledEvents: number;
  settledSnapshots: number;
  provisionalEvents: number;
  provisionalSnapshots: number;
  late: number;
}

/**
 * Intraday surface step (plan §5.4): advance the settled state to now − 45 min and save it, then
 * replay from it to now for a provisional head that the next run discards.
 */
export async function surfaceStep(sql: Sql, pair: PairId, nowSec: number): Promise<SurfaceStepStats> {
  const cfg = pairConfig(pair);
  const m = pairModel(cfg);
  const settledTarget = Math.floor((nowSec - SETTLE_SEC) / SNAPSHOT_SEC) * SNAPSHOT_SEC;
  let stored = await loadKfState(sql, pair, 'intraday');
  let cold = false;
  if (!stored || stored.modelVersion !== MODEL_VERSION || nowSec - stored.t > 7 * 86400) {
    // start from the EOD model when it has history, else from the prior one day back
    const daily = await loadDailyBefore(sql, pair, isoDate(nowSec + 86400), nowSec - SETTLE_SEC);
    stored = daily && daily.modelVersion === MODEL_VERSION && nowSec - daily.t < 7 * 86400
      ? daily
      : { kf: coldStart(cfg), meta: freshMeta(), t: settledTarget - 86400, modelVersion: MODEL_VERSION };
    cold = true;
  }
  const run: RunState = { kf: stored.kf, meta: stored.meta, t: stored.t };
  const stats: SurfaceStepStats = {
    pair, from: run.t, settledThrough: run.t, coldStart: cold, settledEvents: 0, settledSnapshots: 0, provisionalEvents: 0, provisionalSnapshots: 0, late: 0,
  };
  // prints that arrived after their window settled only reach the EOD smoothing pass
  if (!cold) {
    const late = await sql`update option_prints set filter_kind = 'late' where pair = ${pair} and eligible and applied is null
                           and filter_kind is null and lifecycle <> 'CANCELLED' and exec_ts <= ${iso(run.t)} and exec_ts > ${iso(run.t - 3 * 86400)}
                           and coalesce(dissem_ts, exec_ts) <= ${iso(nowSec)}`;
    stats.late = late.count;
  }
  const prints = await loadFilterPrints(sql, pair, run.t, nowSec);
  const spot = (await loadSpot(sql, pair, run.t - 3600, nowSec)).series;
  if (settledTarget > run.t) {
    const res = runIntraday(m, run, prints, settledTarget, spot, settledTarget - 2 * 86400);
    await saveEvents(sql, pair, res.events, true);
    await saveSnapshots(sql, pair, 'intraday', res.snapshots, true, MODEL_VERSION);
    await saveKfState(sql, pair, 'intraday', run, MODEL_VERSION);
    stats.settledEvents = res.events.length;
    stats.settledSnapshots = res.snapshots.length;
    stats.settledThrough = run.t;
  } else if (cold) await saveKfState(sql, pair, 'intraday', run, MODEL_VERSION);
  await deleteProvisional(sql, pair);
  const prov = cloneRun(run);
  const res2 = runIntraday(m, prov, prints, nowSec, spot);
  await saveEvents(sql, pair, res2.events, false);
  await saveSnapshots(sql, pair, 'intraday', res2.snapshots, false, MODEL_VERSION);
  stats.provisionalEvents = res2.events.length;
  stats.provisionalSnapshots = res2.snapshots.length;
  await notifyPair(sql, pair, 'surface', { settledThrough: iso(stats.settledThrough), provisionalThrough: iso(nowSec) });
  return stats;
}

export interface EodStats {
  pair: string;
  date: string;
  days: { date: string; nApplied: number; nGated: number; rmse: number }[];
  /** RMSE (vol points) of the day's applied prints against the smoothed surface of their day. */
  rmse: number;
  arbFree: boolean;
  usedIntradayFiltered: boolean;
}

/**
 * EOD surfaces (plan §5.3) for trade date `date`: rerun the daily model over a trailing window from
 * the stored state before it (late prints included), save each day's filtered state, the RTS-smoothed
 * snapshots for the window, and the filtered snapshot for `date` (the settled intraday state at the
 * 17:00 New York close when there is one).
 */
export async function eodSurfaces(sql: Sql, pair: PairId, date: string, windowDays = 10): Promise<EodStats> {
  const cfg = pairConfig(pair);
  const m = pairModel(cfg);
  const dates = tradeDates(date, windowDays);
  const anchor = await loadDailyBefore(sql, pair, dates[0]);
  const prevClose = nyClose(prevTradeDate(dates[0]));
  const start: RunState = anchor && anchor.modelVersion === MODEL_VERSION
    ? { kf: anchor.kf, meta: anchor.meta, t: anchor.t }
    : { kf: coldStart(cfg), meta: freshMeta(), t: prevClose };
  const lastClose = nyClose(date);
  const prints = await loadFilterPrints(sql, pair, start.t, lastClose);
  const days: DailyDay[] = dates.map((d) => ({ date: d, closeTs: nyClose(d), prints: [] }));
  let di = 0;
  for (const p of prints) {
    while (di < days.length && p.execTs > days[di].closeTs) di++;
    if (di < days.length) days[di].prints.push(p);
  }
  const res = runDaily(m, start, days, null);
  await saveDaily(sql, pair, res.filtered, MODEL_VERSION);
  const last = res.filtered[res.filtered.length - 1];
  await saveKfState(sql, pair, 'daily', { kf: last.kf, meta: last.meta, t: last.t }, MODEL_VERSION);
  // spot at each close for the snapshot rows
  const closes = await sql`
    select to_char(c.d, 'YYYY-MM-DD') as d, (select s.c from spot_1m s where s.pair = ${pair} and s.ts <= c.ts and s.ts > c.ts - interval '6 hours' order by s.ts desc limit 1) as spot
    from unnest(${dates}::date[], ${days.map((d) => iso(d.closeTs))}::timestamptz[]) as c(d, ts)`;
  const spotAt = new Map(closes.map((r) => [String(r.d), num(r.spot)]));
  const smoothed = res.smoothed.map((kf, i) => snapshotOf(m, kf, res.filtered[i].meta, days[i].closeTs, spotAt.get(days[i].date) ?? NaN, res.filtered[i].nApplied));
  await saveSnapshots(sql, pair, 'eod_smoothed', smoothed, true, MODEL_VERSION);
  // filtered: the settled intraday state at the close if the live pipeline produced one
  const [intra] = await sql`select x, sd, stale, arb_flags, spot, n_applied from surface_snapshots
                            where pair = ${pair} and kind = 'intraday' and settled and ts = ${iso(lastClose)}`;
  let usedIntra = false;
  if (intra) {
    await sql`insert into surface_snapshots (pair, ts, kind, settled, x, sd, stale, arb_flags, spot, n_applied, model_version)
              values (${pair}, ${iso(lastClose)}, 'eod_filtered', true, ${intra.x}, ${intra.sd}, ${intra.stale}, ${intra.arb_flags}, ${intra.spot}, ${intra.n_applied}, ${MODEL_VERSION})
              on conflict (pair, ts, kind) do update set x = excluded.x, sd = excluded.sd, stale = excluded.stale, arb_flags = excluded.arb_flags,
                spot = excluded.spot, n_applied = excluded.n_applied, model_version = excluded.model_version, created_at = now()`;
    usedIntra = true;
  } else {
    const f = snapshotOf(m, last.kf, last.meta, lastClose, spotAt.get(date) ?? NaN, last.nApplied);
    await saveSnapshots(sql, pair, 'eod_filtered', [f], true, MODEL_VERSION);
  }
  // fit quality per day against the smoothed surface
  const dayStats = res.filtered.map((f, i) => {
    let se = 0;
    let n = 0;
    for (const o of f.outcomes) {
      if (!o.applied) continue;
      const v = surfaceVol(res.smoothed[i].x, o.p.tau, o.p.fwd, o.p.strike, cfg.premiumAdjusted);
      se += (v - o.obs) ** 2;
      n++;
    }
    return { date: f.date, nApplied: f.nApplied, nGated: f.nGated, rmse: n ? 100 * Math.sqrt(se / n) : NaN, se, n };
  });
  const lastDay = dayStats[dayStats.length - 1];
  await notifyPair(sql, pair, 'eod', { date });
  return {
    pair,
    date,
    days: dayStats.map(({ date: d, nApplied, nGated, rmse }) => ({ date: d, nApplied, nGated, rmse })),
    rmse: lastDay.rmse,
    arbFree: smoothed[smoothed.length - 1].arbFlags === 0,
    usedIntradayFiltered: usedIntra,
  };
}

export function supportedPairs(pairs?: string[]): PairId[] {
  return (pairs ?? ['EURUSD', 'USDJPY', 'GBPUSD', 'AUDUSD', 'USDCAD', 'USDCHF']).filter(isSupportedPair);
}
