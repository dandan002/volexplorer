import { addDays, fxTradeDate, spotDate, type PairConfig } from '@volexplorer/quant';
import type { RateBook, RateCcy } from './rates';

const dayCount = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

export interface ForwardCtx {
  /** Spot (quote ccy per base) at the valuation instant. */
  S: number;
  F: number;
  /** Discount factors from spot date to delivery: DFd (quote ccy), DFf (base ccy). */
  DFd: number;
  DFf: number;
  /** Continuous ACT/365 rates used (domestic = quote, foreign = base), basis included in rf. */
  rd: number;
  rf: number;
  spotDate: string;
  /** Year fraction spot date → delivery (ACT/365). */
  tauSettle: number;
  /** Days since the stalest rate fixing used. */
  rateStaleDays: number;
}

/**
 * Outright forward to `deliveryDate` from spot S at `utcSec` (plan §5.1, research 03 §1.3):
 * F = S·exp((r_d − r_f − b)·τ_settle) with τ_settle on ACT/365 from the spot date to delivery,
 * overnight rates flat (the 1W–1Y curve shape is absorbed into the basis term and the error budget).
 */
export function forwardFor(cfg: PairConfig, rates: RateBook, S: number, utcSec: number, deliveryDate: string): ForwardCtx {
  const sd = spotDate(utcSec, cfg.spotLag);
  // fixings publish the next morning: use the latest fixing dated before the FX trade date (no look-ahead)
  const tradeDate = addDays(fxTradeDate(utcSec), -1);
  const d = rates.at(cfg.rateCcyD, tradeDate);
  const fo = rates.at(cfg.rateCcyF, tradeDate);
  const rd = rates.cc(cfg.rateCcyD as RateCcy, tradeDate);
  const rfBase = rates.cc(cfg.rateCcyF as RateCcy, tradeDate);
  const rf = rfBase + cfg.basis;
  const tau = Math.max(dayCount(sd, deliveryDate), 0) / 365;
  const DFd = Math.exp(-rd * tau);
  const DFf = Math.exp(-rf * tau);
  return {
    S,
    F: S * (DFf / DFd),
    DFd,
    DFf,
    rd,
    rf,
    spotDate: sd,
    tauSettle: tau,
    rateStaleDays: Math.max(d?.staleDays ?? 99, fo?.staleDays ?? 99),
  };
}
