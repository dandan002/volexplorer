import { isSupportedPair, pairConfig } from '@volexplorer/quant';
import { chunks, iso, loadRates, loadSpot, num, type Sql } from './db';
import { pricePrint, type PrintTerms } from './price';

export interface PricingStats {
  pair: string;
  priced: number;
  eligible: number;
  waiting: number;
  reasons: Record<string, number>;
}

/**
 * Price every unpriced print of a pair (new prints and corrected ones). Prints whose spot is not in
 * yet are left for the next run while they are younger than `waitSec`.
 */
export async function pricePending(sql: Sql, pair: string, nowSec: number, waitSec = 3 * 3600, limit = 20000): Promise<PricingStats> {
  const stats: PricingStats = { pair, priced: 0, eligible: 0, waiting: 0, reasons: {} };
  if (!isSupportedPair(pair)) return stats;
  const cfg = pairConfig(pair);
  const rows = await sql`
    select dissemination_id, product, is_call, alt_is_call, strike, to_char(expiry_date, 'YYYY-MM-DD') as expiry_date,
           to_char(delivery_date, 'YYYY-MM-DD') as delivery_date, extract(epoch from exec_ts)::float8 as exec,
           base_amounts, quote_amounts, notional_base, capped, premium, premium_ccy, flags
    from option_prints where pair = ${pair} and priced_at is null order by exec_ts limit ${limit}`;
  if (!rows.length) return stats;
  const execs = rows.map((r) => num(r.exec));
  // spot and rates for the whole batch, in day-sized windows to bound memory on backfills
  const updates: unknown[][] = [];
  const minDate = iso(Math.min(...execs)).slice(0, 10);
  const rates = await loadRates(sql, minDate);
  let i = 0;
  while (i < rows.length) {
    const t0 = execs[i];
    let j = i;
    while (j < rows.length && execs[j] - t0 < 86400) j++;
    const { series, src } = await loadSpot(sql, pair, t0 - 3600, execs[j - 1] + 3600);
    for (let k = i; k < j; k++) {
      const r = rows[k];
      const terms: PrintTerms = {
        pair,
        product: String(r.product),
        isCall: Boolean(r.is_call),
        altIsCall: r.alt_is_call === null ? null : Boolean(r.alt_is_call),
        strike: num(r.strike),
        expiryDate: String(r.expiry_date),
        deliveryDate: r.delivery_date ? String(r.delivery_date) : null,
        execTs: execs[k],
        baseAmounts: (r.base_amounts as number[]).map(Number),
        quoteAmounts: (r.quote_amounts as number[]).map(Number),
        notionalBase: num(r.notional_base),
        capped: Boolean(r.capped),
        premium: num(r.premium),
        premiumCcy: String(r.premium_ccy ?? ''),
        flags: Number(r.flags),
      };
      const p = pricePrint(terms, cfg, series, src, rates);
      // rates always arrive eventually (publication lags): keep retrying; spot only while recent
      if (p.reason === 'NO_RATES' || (p.reason === 'NO_SPOT' && nowSec - execs[k] < waitSec)) {
        stats.waiting++;
        continue;
      }
      stats.priced++;
      if (p.eligible) stats.eligible++;
      stats.reasons[p.reason] = (stats.reasons[p.reason] ?? 0) + 1;
      const f = (v: number) => (Number.isFinite(v) ? v : null);
      updates.push([
        r.dissemination_id, f(p.spot), p.spotSrc || null, f(p.spotGap), f(p.fwd), f(p.rd), f(p.rf),
        Number.isFinite(p.expiryTs) ? iso(p.expiryTs) : null, f(p.tau), f(p.tauD), f(p.notionalUsd), f(p.iv), f(p.ivAlt), p.ivCode,
        f(p.ivErr), f(p.ivSpread), f(p.xc), p.eligible, p.reason,
      ]);
    }
    i = j;
  }
  for (const ch of chunks(updates, 500)) {
    await sql`
      update option_prints p set priced_at = now(), spot = u.spot::float8, spot_src = u.spot_src, spot_gap = u.spot_gap::real,
        fwd = u.fwd::float8, rd = u.rd::real, rf = u.rf::real, expiry_ts = u.expiry_ts::timestamptz, tau = u.tau::float8, tau_d = u.tau_d::real,
        notional_usd = u.notional_usd::float8, iv = u.iv::real, iv_alt = u.iv_alt::real, iv_code = u.iv_code, iv_err = u.iv_err::real,
        iv_spread = u.iv_spread::real, xc = u.xc::real, eligible = u.eligible::boolean, reason = u.reason,
        status = case when p.eod_confirmed then 'final' else p.status end, updated_at = now()
      from (values ${sql(ch as never)}) as u(id, spot, spot_src, spot_gap, fwd, rd, rf, expiry_ts, tau, tau_d, notional_usd, iv, iv_alt, iv_code, iv_err, iv_spread, xc, eligible, reason)
      where p.dissemination_id = u.id`;
  }
  return stats;
}
