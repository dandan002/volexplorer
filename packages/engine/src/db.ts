import postgres from 'postgres';
import { RateBook, SpotSeries, type RateObs } from '@volexplorer/market';
import { NX, type KfState } from '@volexplorer/quant';
import type { FilterMeta } from './model';
import type { FilterEvent, FilterPrint, Snapshot } from './filter';

export type Sql = postgres.Sql<Record<string, never>>;

/**
 * Connect with settings that work through Supabase's transaction pooler (no prepared statements)
 * as well as a direct or local connection.
 */
export function connect(url: string, max = 4): Sql {
  return postgres(url, {
    prepare: false,
    max,
    idle_timeout: 20,
    connect_timeout: 15,
    onnotice: () => {},
    types: { bigint: postgres.BigInt },
  }) as unknown as Sql;
}

const iso = (s: number) => new Date(s * 1000).toISOString();
const sec = (d: Date | string | null) => (d === null ? NaN : (d instanceof Date ? d.getTime() : Date.parse(d)) / 1000);
const arr = (a: ArrayLike<number>) => Array.from(a, (v) => (Number.isFinite(v) ? v : null));
const num = (v: unknown) => (v === null || v === undefined ? NaN : Number(v));
const chunks = <T>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

// ---------------------------------------------------------------- runs and cursors

export async function startRun(sql: Sql, job: string): Promise<number> {
  const [r] = await sql`insert into ingest_runs (job) values (${job}) returning id`;
  return Number(r.id);
}

export async function finishRun(sql: Sql, id: number, ok: boolean, stats: unknown, error?: string): Promise<void> {
  await sql`update ingest_runs set finished = now(), ok = ${ok}, stats = ${sql.json(stats as never)}, error = ${error ?? null} where id = ${id}`;
}

export async function getCursor<T>(sql: Sql, key: string): Promise<T | null> {
  const [r] = await sql`select value from job_cursors where key = ${key}`;
  return r ? (r.value as T) : null;
}

export async function setCursor(sql: Sql, key: string, value: unknown): Promise<void> {
  await sql`insert into job_cursors (key, value) values (${key}, ${sql.json(value as never)})
            on conflict (key) do update set value = excluded.value, updated_at = now()`;
}

// ---------------------------------------------------------------- spot and rates

export async function insertTicks(sql: Sql, ticks: { pair: string; ts: number; bid: number; ask: number; src: string }[]): Promise<number> {
  if (!ticks.length) return 0;
  const rows = ticks.map((t) => ({ pair: t.pair, ts: new Date(t.ts), bid: t.bid, ask: t.ask, src: t.src }));
  const r = await sql`insert into spot_ticks ${sql(rows, 'pair', 'ts', 'bid', 'ask', 'src')} on conflict do nothing`;
  return r.count;
}

/** Roll ticks from `sinceSec` into one-minute mid bars (re-aggregates partial minutes). */
export async function rollupTicks(sql: Sql, sinceSec: number): Promise<number> {
  const r = await sql`
    insert into spot_1m (pair, ts, o, h, l, c, spread, src)
    select pair, date_trunc('minute', ts),
           (array_agg((bid + ask) / 2 order by ts))[1], max((bid + ask) / 2), min((bid + ask) / 2),
           (array_agg((bid + ask) / 2 order by ts desc))[1], avg(ask - bid), min(src)
    from spot_ticks where ts >= date_trunc('minute', ${iso(sinceSec)}::timestamptz)
    group by 1, 2
    on conflict (pair, ts) do update set o = excluded.o, h = excluded.h, l = excluded.l, c = excluded.c, spread = excluded.spread, src = excluded.src`;
  return r.count;
}

export async function upsertBars(sql: Sql, bars: { pair: string; ts: number; o: number; h: number; l: number; c: number; spread?: number; src: string }[], overwrite = false): Promise<number> {
  let n = 0;
  for (const ch of chunks(bars, 2000)) {
    const rows = ch.map((b) => ({ pair: b.pair, ts: new Date(b.ts * 1000), o: b.o, h: b.h, l: b.l, c: b.c, spread: Number.isFinite(b.spread) ? b.spread! : null, src: b.src }));
    const r = overwrite
      ? await sql`insert into spot_1m ${sql(rows, 'pair', 'ts', 'o', 'h', 'l', 'c', 'spread', 'src')}
                  on conflict (pair, ts) do update set o = excluded.o, h = excluded.h, l = excluded.l, c = excluded.c, spread = excluded.spread, src = excluded.src`
      : await sql`insert into spot_1m ${sql(rows, 'pair', 'ts', 'o', 'h', 'l', 'c', 'spread', 'src')} on conflict do nothing`;
    n += r.count;
  }
  return n;
}

/** NY 17:00 close-to-close daily bars from the one-minute table. */
export async function rollupDaily(sql: Sql, pair: string, fromDate: string): Promise<number> {
  const r = await sql`
    insert into spot_daily (pair, d, o, h, l, c, src)
    select pair, td, (array_agg(o order by ts))[1], max(h), min(l), (array_agg(c order by ts desc))[1], 'spot_1m'
    from (
      select pair, ts, o, h, l, c,
             ((ts at time zone 'America/New_York') + interval '7 hours')::date as td
      from spot_1m where pair = ${pair} and ts >= ${fromDate}::date - interval '2 days'
    ) s
    where extract(isodow from td) < 6 and td >= ${fromDate}::date
    group by pair, td
    on conflict (pair, d) do update set o = excluded.o, h = excluded.h, l = excluded.l, c = excluded.c`;
  return r.count;
}

/** Spot series for [t0, t1]: ticks where present, one-minute bars elsewhere. */
export async function loadSpot(sql: Sql, pair: string, t0: number, t1: number): Promise<{ series: SpotSeries; src: string }> {
  const ticks = await sql`select extract(epoch from ts)::float8 as t, (bid + ask) / 2 as mid, ask - bid as spread
                          from spot_ticks where pair = ${pair} and ts between ${iso(t0)} and ${iso(t1)} order by ts`;
  const bars = await sql`select extract(epoch from ts)::float8 + 60 as t, c as mid, spread, src
                         from spot_1m where pair = ${pair} and ts between ${iso(t0 - 60)} and ${iso(t1)} order by ts`;
  const pts: { ts: number; mid: number; spread: number }[] = ticks.map((r) => ({ ts: num(r.t), mid: num(r.mid), spread: num(r.spread) }));
  // bars fill the minutes that have no tick
  const tickMinutes = new Set(pts.map((p) => Math.floor(p.ts / 60)));
  let barSrc = '';
  for (const b of bars) {
    const t = num(b.t);
    if (tickMinutes.has(Math.floor((t - 60) / 60))) continue;
    pts.push({ ts: t, mid: num(b.mid), spread: num(b.spread) });
    barSrc = String(b.src);
  }
  return { series: new SpotSeries(pts), src: ticks.length ? 'truefx' : barSrc || 'none' };
}

export async function upsertRates(sql: Sql, obs: RateObs[]): Promise<number> {
  if (!obs.length) return 0;
  const rows = obs.map((o) => ({ ccy: o.ccy, d: o.date, rate: o.rate, src: o.src }));
  const r = await sql`insert into rates_daily ${sql(rows, 'ccy', 'd', 'rate', 'src')}
                      on conflict (ccy, d) do update set rate = excluded.rate, src = excluded.src`;
  return r.count;
}

export async function loadRates(sql: Sql, fromDate: string): Promise<RateBook> {
  const rows = await sql`select ccy, to_char(d, 'YYYY-MM-DD') as d, rate, src from rates_daily where d >= ${fromDate}::date - 45 order by d`;
  return new RateBook(rows.map((r) => ({ ccy: String(r.ccy), date: String(r.d), rate: num(r.rate), src: String(r.src) })));
}

// ---------------------------------------------------------------- filter state

export interface StoredState {
  kf: KfState;
  meta: FilterMeta;
  t: number;
  modelVersion: string;
}

export async function loadKfState(sql: Sql, pair: string, kind: 'intraday' | 'daily'): Promise<StoredState | null> {
  const [r] = await sql`select extract(epoch from t)::float8 as t, x, p, meta, model_version from kf_state where pair = ${pair} and kind = ${kind}`;
  if (!r) return null;
  return {
    kf: { x: Float64Array.from(r.x as number[]), P: Float64Array.from(r.p as number[]) },
    meta: r.meta as FilterMeta,
    t: num(r.t),
    modelVersion: String(r.model_version),
  };
}

export async function saveKfState(sql: Sql, pair: string, kind: 'intraday' | 'daily', s: { kf: KfState; meta: FilterMeta; t: number }, modelVersion: string): Promise<void> {
  if (s.kf.x.length !== NX || s.kf.P.length !== NX * NX) throw new Error('bad state size');
  await sql`insert into kf_state (pair, kind, t, x, p, meta, model_version)
            values (${pair}, ${kind}, ${iso(s.t)}, ${arr(s.kf.x)}, ${arr(s.kf.P)}, ${sql.json(s.meta as never)}, ${modelVersion})
            on conflict (pair, kind) do update set t = excluded.t, x = excluded.x, p = excluded.p, meta = excluded.meta,
              model_version = excluded.model_version, updated_at = now()`;
}

export async function saveDaily(sql: Sql, pair: string, rows: { date: string; t: number; kf: KfState; meta: FilterMeta; nApplied: number; nGated: number }[], modelVersion: string): Promise<void> {
  for (const d of rows) {
    await sql`insert into kf_daily (pair, d, t, x, p, meta, n_applied, n_gated, model_version)
              values (${pair}, ${d.date}, ${iso(d.t)}, ${arr(d.kf.x)}, ${arr(d.kf.P)}, ${sql.json(d.meta as never)}, ${d.nApplied}, ${d.nGated}, ${modelVersion})
              on conflict (pair, d) do update set t = excluded.t, x = excluded.x, p = excluded.p, meta = excluded.meta,
                n_applied = excluded.n_applied, n_gated = excluded.n_gated, model_version = excluded.model_version`;
  }
}

/** The EOD model's filtered state on the latest trade date before `date`. */
export async function loadDailyBefore(sql: Sql, pair: string, date: string, maxT = Infinity): Promise<(StoredState & { date: string }) | null> {
  const tMax = Number.isFinite(maxT) ? iso(maxT) : '9999-12-31T00:00:00Z';
  const [r] = await sql`select to_char(d, 'YYYY-MM-DD') as d, extract(epoch from t)::float8 as t, x, p, meta, model_version
                        from kf_daily where pair = ${pair} and d < ${date} and t <= ${tMax} order by d desc limit 1`;
  if (!r) return null;
  return {
    date: String(r.d),
    kf: { x: Float64Array.from(r.x as number[]), P: Float64Array.from(r.p as number[]) },
    meta: r.meta as FilterMeta,
    t: num(r.t),
    modelVersion: String(r.model_version),
  };
}

// ---------------------------------------------------------------- prints for the filter

/**
 * Eligible priced prints executed in (t0, t1] and disseminated by `knownAt` (a print without a
 * known dissemination time counts from its execution time). Replays therefore only see prints
 * that had been published by then.
 */
export async function loadFilterPrints(sql: Sql, pair: string, t0: number, t1: number, knownAt = t1): Promise<FilterPrint[]> {
  const rows = await sql`
    select dissemination_id, extract(epoch from exec_ts)::float8 as exec, tau, fwd, strike, iv, iv_alt, iv_err, iv_spread
    from option_prints
    where pair = ${pair} and exec_ts > ${iso(t0)} and exec_ts <= ${iso(t1)}
      and coalesce(dissem_ts, exec_ts) <= ${iso(knownAt)}
      and eligible and iv is not null and lifecycle <> 'CANCELLED'
    order by exec_ts, dissemination_id`;
  return rows.map((r) => ({
    id: String(r.dissemination_id),
    execTs: num(r.exec),
    tau: num(r.tau),
    fwd: num(r.fwd),
    strike: num(r.strike),
    iv: num(r.iv),
    ivAlt: num(r.iv_alt),
    ivErr: num(r.iv_err),
    ivSpread: num(r.iv_spread),
  }));
}

export async function saveEvents(sql: Sql, pair: string, events: FilterEvent[], settled: boolean): Promise<void> {
  for (const ch of chunks(events, 400)) {
    const rows = ch.map((e) => ({
      pair, exec_ts: new Date(e.execTs * 1000), dissemination_id: e.id, settled, kind: e.kind, applied: e.applied,
      z: Number.isFinite(e.z) ? e.z : null, h: e.h, obs: e.obs, xc: e.xc, tau: e.tau, tenor: e.tenor, used_alt: e.usedAlt,
      x: arr(e.x), sd: arr(e.sd),
    }));
    await sql`insert into kf_events ${sql(rows, 'pair', 'exec_ts', 'dissemination_id', 'settled', 'kind', 'applied', 'z', 'h', 'obs', 'xc', 'tau', 'tenor', 'used_alt', 'x', 'sd')}
              on conflict (pair, exec_ts, dissemination_id) do update set settled = excluded.settled, kind = excluded.kind,
                applied = excluded.applied, z = excluded.z, h = excluded.h, obs = excluded.obs, xc = excluded.xc, tau = excluded.tau,
                tenor = excluded.tenor, used_alt = excluded.used_alt, x = excluded.x, sd = excluded.sd`;
    // mirror the outcome onto the prints for the tape
    const upd = ch.map((e) => ({ id: e.id, z: Number.isFinite(e.z) ? e.z : null, h: e.h, applied: e.applied, used_alt: e.usedAlt, kind: e.kind }));
    await sql`update option_prints p set innovation_z = u.z::real, surf_vol = u.h::real, applied = u.applied::boolean,
                used_alt = u.used_alt::boolean, filter_kind = u.kind, updated_at = now()
              from (values ${sql(upd.map((u) => [u.id, u.z, u.h, u.applied, u.used_alt, u.kind]))}) as u(id, z, h, applied, used_alt, kind)
              where p.dissemination_id = u.id`;
  }
}

export async function saveSnapshots(sql: Sql, pair: string, kind: 'intraday' | 'eod_filtered' | 'eod_smoothed', snaps: Snapshot[], settled: boolean, modelVersion: string): Promise<void> {
  for (const ch of chunks(snaps, 300)) {
    const rows = ch.map((s) => ({
      pair, ts: new Date(s.ts * 1000), kind, settled, x: arr(s.x), sd: arr(s.sd), stale: s.stale, arb_flags: s.arbFlags,
      spot: Number.isFinite(s.spot) ? s.spot : null, n_applied: s.nApplied, model_version: modelVersion,
    }));
    await sql`insert into surface_snapshots ${sql(rows, 'pair', 'ts', 'kind', 'settled', 'x', 'sd', 'stale', 'arb_flags', 'spot', 'n_applied', 'model_version')}
              on conflict (pair, ts, kind) do update set settled = excluded.settled, x = excluded.x, sd = excluded.sd, stale = excluded.stale,
                arb_flags = excluded.arb_flags, spot = excluded.spot, n_applied = excluded.n_applied, model_version = excluded.model_version, created_at = now()`;
  }
}

export async function deleteProvisional(sql: Sql, pair: string): Promise<void> {
  await sql`delete from surface_snapshots where pair = ${pair} and kind = 'intraday' and not settled`;
  await sql`delete from kf_events where pair = ${pair} and not settled`;
}

export async function notifyPair(sql: Sql, pair: string, event: string, payload: Record<string, unknown>): Promise<void> {
  await sql`select public.notify_pair(${pair}, ${event}, ${sql.json(payload as never)})`;
}

export { iso, sec, arr, num, chunks };
