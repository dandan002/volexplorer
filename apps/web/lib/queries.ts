import 'server-only';
import { RateBook, type RateCcy } from '@volexplorer/market';
import { isoDate, pairConfig, PAIR_IDS, type PairId } from '@volexplorer/quant';
import { db } from './db';
import type { Bar, DailyPayload, IntradayPayload, JobStatus, Print, Rates, Snap, Tf, WatchRow } from './types';

const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const sec = (v: unknown) => (v === null || v === undefined ? null : new Date(v as string).getTime() / 1000);

export const WINDOW: Record<Exclude<Tf, '1D'>, { days: number; bar: number; snap: number }> = {
  '1m': { days: 1, bar: 60, snap: 300 },
  '5m': { days: 2, bar: 300, snap: 300 },
  '15m': { days: 5, bar: 900, snap: 900 },
  '1H': { days: 10, bar: 3600, snap: 3600 },
};

function snapRow(r: Record<string, unknown>): Snap {
  return {
    t: sec(r.ts)!,
    settled: Boolean(r.settled),
    x: (r.x as number[]).map(Number),
    sd: (r.sd as number[]).map(Number),
    stale: r.stale as boolean[],
    arb: Number(r.arb_flags),
    spot: n(r.spot),
  };
}

function printRow(r: Record<string, unknown>): Print {
  return {
    id: String(r.dissemination_id),
    t: sec(r.exec_ts)!,
    dt: sec(r.dissem_ts),
    product: String(r.product),
    call: Boolean(r.is_call),
    K: Number(r.strike),
    exp: String(r.expiry),
    expTs: sec(r.expiry_ts),
    N: n(r.notional_base),
    usdN: n(r.notional_usd),
    capped: Boolean(r.capped),
    prem: n(r.premium),
    premCcy: (r.premium_ccy as string) ?? null,
    pkg: Boolean(r.package_flag),
    flags: Number(r.flags),
    lifecycle: String(r.lifecycle),
    spot: n(r.spot),
    fwd: n(r.fwd),
    tau: n(r.tau),
    iv: n(r.iv),
    ivErr: n(r.iv_err),
    xc: n(r.xc),
    eligible: r.eligible === null ? null : Boolean(r.eligible),
    reason: (r.reason as string) ?? null,
    surf: n(r.surf_vol),
    z: n(r.innovation_z),
    applied: r.applied === null ? null : Boolean(r.applied),
    kind: (r.filter_kind as string) ?? null,
    status: r.status as Print['status'],
  };
}

/** Continuous single-clock rates for the focus-option pricers (basis folded into r_f). */
export async function ratesFor(pair: PairId, date: string): Promise<Rates> {
  const cfg = pairConfig(pair);
  const rows = await db()`select ccy, to_char(d, 'YYYY-MM-DD') as d, rate, src from rates_daily
                          where ccy in (${cfg.rateCcyD}, ${cfg.rateCcyF}) and d <= ${date} and d > ${date}::date - 60`;
  const rb = new RateBook(rows.map((r) => ({ ccy: String(r.ccy), date: String(r.d), rate: Number(r.rate), src: String(r.src) })));
  const rd = rb.cc(cfg.rateCcyD as RateCcy, date);
  const rf = rb.cc(cfg.rateCcyF as RateCcy, date);
  return { rd: Number.isFinite(rd) ? rd : 0.04, rf: (Number.isFinite(rf) ? rf : 0.03) + cfg.basis };
}

const PRINT_COLS = `dissemination_id, exec_ts, dissem_ts, product, is_call, strike, to_char(expiry_date, 'YYYY-MM-DD') as expiry, expiry_ts,
  notional_base, notional_usd, capped, premium, premium_ccy, package_flag, flags, lifecycle, spot, fwd, tau, iv, iv_err, xc,
  eligible, reason, surf_vol, innovation_z, applied, filter_kind, status`;

export async function intraday(pair: PairId, tf: Exclude<Tf, '1D'>, toSec?: number): Promise<IntradayPayload> {
  const sql = db();
  const w = WINDOW[tf];
  const now = Date.now() / 1000;
  // anchor the window on the latest data so a quiet weekend still shows the last session
  const [last] = await sql`select extract(epoch from max(ts))::float8 as t from spot_1m where pair = ${pair}`;
  const [lastSnap] = await sql`select extract(epoch from max(ts))::float8 as t from surface_snapshots where pair = ${pair} and kind = 'intraday'`;
  const latest = Math.max(Number(last?.t ?? 0), Number(lastSnap?.t ?? 0));
  const to = toSec ?? (latest > 0 ? Math.min(now, latest + w.bar) : now);
  const from = to - w.days * 86400;
  const iso = (s: number) => new Date(s * 1000).toISOString();
  const [bars, prints, snaps, ref, st] = await Promise.all([
    sql`select extract(epoch from date_bin(${`${w.bar} seconds`}::interval, ts, timestamptz '2000-01-03'))::float8 as t,
               (array_agg(o order by ts))[1] as o, max(h) as h, min(l) as l, (array_agg(c order by ts desc))[1] as c
        from spot_1m where pair = ${pair} and ts >= ${iso(from)} and ts <= ${iso(to)} group by 1 order by 1`,
    sql.unsafe(`select ${PRINT_COLS} from option_prints where pair = $1 and exec_ts >= $2 and exec_ts <= $3 order by exec_ts limit 8000`, [pair, iso(from), iso(to)]),
    sql`select ts, settled, x, sd, stale, arb_flags, spot from surface_snapshots
        where pair = ${pair} and kind = 'intraday' and ts >= ${iso(from)} and ts <= ${iso(to + 3600)}
          and (not settled or (extract(epoch from ts)::bigint % ${w.snap}) = 0)
        order by ts, settled desc`,
    sql`select ts, settled, x, sd, stale, arb_flags, spot from surface_snapshots
        where pair = ${pair} and kind in ('eod_filtered', 'eod_smoothed') and ts <= ${iso(Math.max(from, to - 86400))}
        order by ts desc, kind limit 1`,
    sql`select extract(epoch from t)::float8 as t from kf_state where pair = ${pair} and kind = 'intraday'`,
  ]);
  // a provisional snapshot shadows nothing settled; drop provisional rows at times that settled
  const seen = new Set<number>();
  const snapList: Snap[] = [];
  for (const r of snaps) {
    const s = snapRow(r);
    if (seen.has(s.t)) continue;
    seen.add(s.t);
    snapList.push(s);
  }
  return {
    pair,
    tf,
    from,
    to,
    bars: bars.map((r) => ({ t: Number(r.t), o: Number(r.o), h: Number(r.h), l: Number(r.l), c: Number(r.c) })),
    prints: prints.map((r) => printRow(r)),
    snaps: snapList,
    ref: ref[0] ? snapRow(ref[0]) : null,
    rates: await ratesFor(pair, isoDate(to)),
    settledThrough: st[0] ? Number(st[0].t) : null,
    now,
  };
}

export async function daily(pair: PairId, days = 400): Promise<DailyPayload> {
  const sql = db();
  const now = Date.now() / 1000;
  const from = now - days * 86400;
  const iso = (s: number) => new Date(s * 1000).toISOString();
  const [bars, eod, flow] = await Promise.all([
    // spot_daily (rolled up nightly), topped up from 1m bars for days not rolled up yet
    sql`with dd as (select d, o, h, l, c from spot_daily where pair = ${pair} and d >= ${isoDate(from)}),
          mm as (select ((ts at time zone 'America/New_York') + interval '7 hours')::date as d,
                        (array_agg(o order by ts))[1] as o, max(h) as h, min(l) as l, (array_agg(c order by ts desc))[1] as c
                 from spot_1m where pair = ${pair}
                   and ts >= greatest(${iso(from)}::timestamptz, coalesce((select max(d) from dd)::timestamptz, ${iso(from)}::timestamptz))
                 group by 1)
        select extract(epoch from (d::timestamp + interval '22 hours'))::float8 as t, o, h, l, c
        from (select * from dd where d not in (select d from mm) union all select * from mm) u order by d`,
    sql`select ts, kind, settled, x, sd, stale, arb_flags, spot from surface_snapshots
        where pair = ${pair} and kind in ('eod_smoothed', 'eod_filtered') and ts >= ${iso(from)} order by ts`,
    sql`select extract(epoch from date_trunc('day', exec_ts + interval '2 hours'))::float8 as t,
               coalesce(sum(notional_usd) filter (where is_call), 0) as calls, coalesce(sum(notional_usd) filter (where not is_call), 0) as puts, count(*) as n
        from option_prints where pair = ${pair} and exec_ts >= ${iso(from)} and product = 'VANILLA' and lifecycle <> 'CANCELLED'
        group by 1 order by 1`,
  ]);
  const toBar = (r: Record<string, unknown>): Bar => ({ t: Number(r.t), o: Number(r.o), h: Number(r.h), l: Number(r.l), c: Number(r.c) });
  return {
    pair,
    from,
    to: now,
    bars: bars.map(toBar),
    smoothed: eod.filter((r) => r.kind === 'eod_smoothed').map(snapRow),
    filtered: eod.filter((r) => r.kind === 'eod_filtered').map(snapRow),
    flow: flow.map((r) => ({ t: Number(r.t), calls: Number(r.calls), puts: Number(r.puts), n: Number(r.n) })),
    rates: await ratesFor(pair, isoDate(now)),
    now,
  };
}

export async function watchlist(): Promise<WatchRow[]> {
  const sql = db();
  const rows = await sql`
    with p as (select unnest(${PAIR_IDS as unknown as string[]}::text[]) as pair)
    select p.pair,
      (select c from spot_1m s where s.pair = p.pair order by ts desc limit 1) as spot,
      (select c from spot_1m s where s.pair = p.pair and ts <= (select max(ts) from spot_1m s2 where s2.pair = p.pair) - interval '24 hours' order by ts desc limit 1) as prev,
      (select x from surface_snapshots s where s.pair = p.pair and kind in ('intraday', 'eod_filtered') order by ts desc limit 1) as x,
      (select extract(epoch from ts)::float8 from surface_snapshots s where s.pair = p.pair and kind in ('intraday', 'eod_filtered') order by ts desc limit 1) as t
    from p`;
  return rows.map((r) => {
    const x = r.x as number[] | null;
    const spot = n(r.spot);
    const prev = n(r.prev);
    return {
      pair: String(r.pair),
      spot,
      chg: spot !== null && prev ? spot / prev - 1 : null,
      atm1m: x ? Number(x[10]) : null,
      rr1m: x ? Number(x[11]) : null,
      t: n(r.t),
    };
  });
}

export async function jobStatus(): Promise<JobStatus[]> {
  const rows = await db()`select distinct on (job) job, started, finished, ok, error from ingest_runs order by job, started desc`;
  return rows.map((r) => ({ job: String(r.job), started: sec(r.started)!, finished: sec(r.finished), ok: r.ok as boolean | null, error: (r.error as string)?.split('\n')[0] ?? null }));
}
