import {
  addBusinessDays, atmDnsStrike, black76, black76Vega, deltaCoord, errorBudget, expiryTs, impliedVolBlack, ncdf,
  notionalInterval, spreadTerm, volTime, YEAR_SEC, type IvCode, type PairConfig,
} from '@volexplorer/quant';
import { FLAG } from '@volexplorer/sdr';
import type { ForwardCtx, RateBook, SpotSeries } from '@volexplorer/market';
import { forwardFor } from '@volexplorer/market';
import { IV_CAP_MULT, IV_FLOOR_MULT, TAU_MAX, TAU_MIN } from './model';

/** The fields of a normalized option print that pricing needs (an OptionLeg or a DB row). */
export interface PrintTerms {
  pair: string;
  product: string;
  isCall: boolean;
  altIsCall: boolean | null;
  strike: number;
  expiryDate: string;
  deliveryDate: string | null;
  execTs: number;
  baseAmounts: number[];
  quoteAmounts: number[];
  notionalBase: number;
  capped: boolean;
  premium: number;
  premiumCcy: string;
  flags: number;
}

const F = FLAG;

export type PriceReason =
  | 'OK' | 'NOT_VANILLA' | 'CAPPED' | 'NO_PREMIUM' | 'PREMIUM_CCY' | 'NO_SPOT' | 'NO_RATES' | 'EXPIRED' | 'TOO_SHORT' | 'TOO_LONG'
  | 'BAD_NOTIONAL' | 'IV_FAILED' | 'NONSTD' | 'IV_IMPLAUSIBLE';

export interface PricedPrint {
  spot: number;
  spotGap: number;
  spotSrc: string;
  fwd: number;
  dfd: number;
  rd: number;
  rf: number;
  expiryTs: number;
  /** Vol time exec → expiry cut (years). */
  tau: number;
  /** Discounting time spot date → delivery (years). */
  tauD: number;
  notionalUsd: number;
  iv: number;
  ivCode: IvCode | null;
  /** IV for the other side when the call/put labels conflict. */
  ivAlt: number;
  /** Error budget total and its bid/offer part (decimal vol). */
  ivErr: number;
  ivSpread: number;
  /** Smile coordinate under the print's own vol. */
  xc: number;
  /** Eligible to update the surface. */
  eligible: boolean;
  reason: PriceReason;
}

const empty = (reason: PriceReason, partial: Partial<PricedPrint> = {}): PricedPrint => ({
  spot: NaN, spotGap: NaN, spotSrc: '', fwd: NaN, dfd: NaN, rd: NaN, rf: NaN, expiryTs: NaN, tau: NaN, tauD: NaN, notionalUsd: NaN,
  iv: NaN, ivCode: null, ivAlt: NaN, ivErr: NaN, ivSpread: NaN, xc: NaN, eligible: false, reason, ...partial,
});

/**
 * Price one print (plan §4.2 step 6): spot at execution, forward from rates + basis on two clocks,
 * premium → undiscounted Black price per unit base, IV with reason codes, and the error budget.
 */
export function pricePrint(t: PrintTerms, cfg: PairConfig, spot: SpotSeries, spotSrc: string, rates: RateBook): PricedPrint {
  if (t.product !== 'VANILLA') return empty(t.product === 'NONSTD' ? 'NONSTD' : 'NOT_VANILLA');
  if (t.flags & F.NONSTD_TERMS) return empty('NONSTD');
  const exp = expiryTs(t.expiryDate, cfg.cut);
  const tau = volTime(t.execTs, exp);
  const sp = spot.at(t.execTs, 1800);
  if (!sp) return empty('NO_SPOT', { expiryTs: exp, tau });
  const S = sp.mid;
  const delivery = t.deliveryDate ?? addBusinessDays(t.expiryDate, cfg.spotLag);
  const fc: ForwardCtx = forwardFor(cfg, rates, S, t.execTs, delivery);
  const usdPerBase = cfg.base === 'USD' ? 1 : S; // all supported pairs have USD on one side
  const base: Partial<PricedPrint> = {
    spot: S, spotGap: sp.gap, spotSrc, fwd: fc.F, dfd: fc.DFd, rd: fc.rd, rf: fc.rf, expiryTs: exp, tau, tauD: fc.tauSettle,
    notionalUsd: t.notionalBase * usdPerBase,
  };
  if (!Number.isFinite(fc.F)) return empty('NO_RATES', base);
  if (t.capped || t.flags & F.CAPPED) return empty('CAPPED', base);
  if (!(t.premium > 0)) return empty('NO_PREMIUM', base);
  if (!(t.notionalBase > 0)) return empty('BAD_NOTIONAL', base);
  if (tau <= 0) return empty('EXPIRED', base);

  // premium → price per 1 unit of base, in quote ccy, paid on the spot date
  let P: number;
  if (t.premiumCcy === cfg.quote) P = t.premium / t.notionalBase;
  else if (t.premiumCcy === cfg.base) P = (t.premium * S) / t.notionalBase;
  else return empty('PREMIUM_CCY', base);
  const c = P / fc.DFd; // undiscounted to delivery
  const K = t.strike;
  const r1 = impliedVolBlack(c, fc.F, K, tau, t.isCall ? 1 : -1);
  const r2 = t.altIsCall !== null && t.altIsCall !== t.isCall ? impliedVolBlack(c, fc.F, K, tau, t.altIsCall ? 1 : -1) : null;
  // side conflicts: keep the label whose IV is plausible; when both are, pass both to the filter
  const plausible = (r: { vol: number; code: IvCode }) => r.code === 'OK' && r.vol >= IV_FLOOR_MULT * cfg.prior.atm && r.vol <= IV_CAP_MULT * cfg.prior.atm;
  let iv = r1.vol;
  let code: IvCode = r1.code;
  let ivAlt = NaN;
  let usedCall = t.isCall;
  if (r2) {
    const ok1 = plausible(r1);
    const ok2 = plausible(r2);
    if (ok2 && !ok1) {
      iv = r2.vol;
      code = 'OK';
      usedCall = !t.isCall;
    } else if (ok1 && ok2) ivAlt = r2.vol;
  }
  if (code !== 'OK') return empty('IV_FAILED', { ...base, ivCode: code });

  // error budget (research 03 §2.3)
  const sq = iv * Math.sqrt(tau);
  const d1 = Math.log(fc.F / K) / sq + 0.5 * sq;
  const omega = usedCall ? 1 : -1;
  const absDelta = fc.DFf * ncdf(omega * d1);
  const vega = fc.DFd * black76Vega(fc.F, K, tau, iv);
  const value = fc.DFd * black76(fc.F, K, tau, iv, omega as 1 | -1);
  const ni = notionalInterval(t.baseAmounts, t.quoteAmounts, K);
  const nMid = ni.consistent ? 0.5 * (ni.lo + ni.hi) : t.notionalBase;
  const nHw = ni.consistent ? 0.5 * (ni.hi - ni.lo) : 0.02 * t.notionalBase;
  // spot timing: diffusion over the gap to the nearest observation (≥ 5 s for 10-second snapshots)
  const spotSd = S * cfg.prior.atm * Math.sqrt(Math.max(sp.gap, 5) / YEAR_SEC) + (Number.isFinite(sp.spread) ? 0.25 * sp.spread : 0);
  const cutSd = cfg.altCut ? (4 * 3600) / YEAR_SEC / 2 : 900 / YEAR_SEC;
  const kAtm = atmDnsStrike(fc.F, iv, tau, cfg.premiumAdjusted);
  const xc = deltaCoord(fc.F, K, iv, tau, cfg.premiumAdjusted, kAtm);
  let spread = spreadTerm(tau, xc, base.notionalUsd!);
  if (t.flags & F.SPLIT_PREMIUM) spread = Math.max(spread * 4, 0.01); // 50/50-split package leg: very wide band
  const eb = errorBudget({
    value, vega, notional: nMid, notionalHalfWidth: nHw, absDelta, S, spotSd, rateDiffSd: cfg.rateDiffSd + (fc.rateStaleDays > 10 ? 0.001 : 0),
    tauD: fc.tauSettle, sigma: iv, tau, tauSd: cutSd, spread,
  });
  let reason: PriceReason = 'OK';
  // misreported premiums (pips vs percent, per-leg vs package) give vols no FX market trades;
  // screen them against the pair's prior so a cold-start filter never sees them
  if (iv < IV_FLOOR_MULT * cfg.prior.atm || iv > IV_CAP_MULT * cfg.prior.atm) reason = 'IV_IMPLAUSIBLE';
  else if (tau < TAU_MIN) reason = 'TOO_SHORT';
  else if (tau > TAU_MAX) reason = 'TOO_LONG';
  return { ...(base as PricedPrint), iv, ivCode: 'OK', ivAlt, ivErr: eb.total, ivSpread: spread, xc, eligible: reason === 'OK', reason };
}
