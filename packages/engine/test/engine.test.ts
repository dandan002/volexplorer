import { describe, expect, it } from 'vitest';
import { RateBook, SpotSeries } from '@volexplorer/market';
import { FLAG } from '@volexplorer/sdr';
import { black76, expiryTs, NX, observe, pairConfig, priorState, strikeAtX, sliceAt, TENORS, volTime } from '@volexplorer/quant';
import {
  coldStart, freshMeta, fxOpen, pairModel, pricePrint, priorSpec, runDaily, runIntraday, tradeDates,
  type FilterPrint, type PrintTerms, type RunState,
} from '../src';

const cfg = pairConfig('EURUSD');
const T0 = Date.UTC(2026, 11, 2, 14) / 1000; // Wed 2 Dec 2026 14:00 UTC
const rates = new RateBook([
  { ccy: 'USD', date: '2026-11-30', rate: 0.0402, src: 't' },
  { ccy: 'EUR', date: '2026-11-30', rate: 0.02444, src: 't' },
]);
const flatSpot = (S: number) => new SpotSeries(Array.from({ length: 2000 }, (_, i) => ({ ts: T0 - 86400 * 3 + i * 300, mid: S, spread: 0.00002 })));

/** Build terms whose premium is the Black price at `vol`, using the same forward the engine uses. */
function termsAt(vol: number, K: number, isCall: boolean, expiryDate: string, notional = 50e6, premiumCcy = 'USD'): PrintTerms {
  const S = 1.08;
  const probe: PrintTerms = {
    pair: 'EURUSD', product: 'VANILLA', isCall, altIsCall: null, strike: K, expiryDate, deliveryDate: null, execTs: T0,
    baseAmounts: [notional], quoteAmounts: [notional * K], notionalBase: notional, capped: false, premium: 1, premiumCcy: 'USD', flags: 0,
  };
  const p0 = pricePrint(probe, cfg, flatSpot(S), 't', rates); // forward and discounting from the engine
  const c = black76(p0.fwd, K, p0.tau, vol, isCall ? 1 : -1);
  const P = c * p0.dfd * notional; // USD premium
  return { ...probe, premium: premiumCcy === 'USD' ? P : P / S, premiumCcy, flags: premiumCcy === 'EUR' ? FLAG.PREMIUM_IN_BASE : 0 };
}

describe('print pricing', () => {
  it('recovers the vol behind a premium, in either premium currency', () => {
    for (const [vol, K, call] of [[0.072, 1.09, true], [0.081, 1.05, false], [0.065, 1.12, true]] as const) {
      for (const ccy of ['USD', 'EUR']) {
        const p = pricePrint(termsAt(vol, K, call, '2027-01-05', 50e6, ccy), cfg, flatSpot(1.08), 't', rates);
        expect(p.reason).toBe('OK');
        expect(p.iv).toBeCloseTo(vol, 9);
        expect(p.ivErr).toBeGreaterThan(0.0005);
        expect(p.ivErr).toBeLessThan(0.01);
      }
    }
  });
  it('flags capped, exotic, implausible and out-of-range prints', () => {
    const base = termsAt(0.07, 1.09, true, '2027-01-05');
    expect(pricePrint({ ...base, capped: true }, cfg, flatSpot(1.08), 't', rates).reason).toBe('CAPPED');
    expect(pricePrint({ ...base, product: 'BARRIER' }, cfg, flatSpot(1.08), 't', rates).reason).toBe('NOT_VANILLA');
    expect(pricePrint({ ...base, premium: base.premium * 6 }, cfg, flatSpot(1.08), 't', rates).reason).toBe('IV_IMPLAUSIBLE');
    expect(pricePrint(termsAt(0.07, 1.09, true, '2026-12-04'), cfg, flatSpot(1.08), 't', rates).reason).toBe('TOO_SHORT');
    expect(pricePrint({ ...base, premiumCcy: 'JPY' }, cfg, flatSpot(1.08), 't', rates).reason).toBe('PREMIUM_CCY');
    const noSpot = new SpotSeries([]);
    expect(pricePrint(base, cfg, noSpot, 't', rates).reason).toBe('NO_SPOT');
  });
  it('prices a side conflict both ways and keeps the label that prices', () => {
    // an ITM put mislabelled as a call: the call reading is below intrinsic, the put reading works
    const put = termsAt(0.075, 1.12, false, '2027-01-05');
    const p = pricePrint({ ...put, isCall: true, altIsCall: false, flags: FLAG.SIDE_CONFLICT }, cfg, flatSpot(1.08), 't', rates);
    expect(p.reason).toBe('OK');
    expect(p.iv).toBeCloseTo(0.075, 9);
    // an OTM option whose both readings price: the alternative IV is kept for the filter to choose
    const call = termsAt(0.07, 1.0875, true, '2027-01-05'); // near the forward both readings price
    const q = pricePrint({ ...call, altIsCall: false, flags: FLAG.SIDE_CONFLICT }, cfg, flatSpot(1.08), 't', rates);
    expect(q.iv).toBeCloseTo(0.07, 9);
    expect(Number.isFinite(q.ivAlt)).toBe(true);
  });
  it('split-premium package legs get a wide error band', () => {
    const t = termsAt(0.07, 1.09, true, '2027-01-05');
    const a = pricePrint(t, cfg, flatSpot(1.08), 't', rates);
    const b = pricePrint({ ...t, flags: FLAG.SPLIT_PREMIUM }, cfg, flatSpot(1.08), 't', rates);
    expect(b.ivErr).toBeGreaterThan(3 * a.ivErr);
  });
});

/** Synthetic prints drawn from a known surface. */
function synth(truth: Float64Array, n: number, t0: number, span: number, seed = 11, noise = 0.0015): FilterPrint[] {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const gauss = () => Math.sqrt(-2 * Math.log(rnd())) * Math.cos(2 * Math.PI * rnd());
  const out: FilterPrint[] = [];
  for (let i = 0; i < n; i++) {
    const execTs = t0 + (span * (i + rnd())) / n;
    const tau = TENORS[0].T * Math.exp(rnd() * Math.log(TENORS[7].T / TENORS[0].T));
    const xc = (rnd() - 0.5) * 0.8;
    const F = 1.08;
    const K = strikeAtX(sliceAt(truth, tau, F, false), xc);
    const v = observe(truth, tau, xc).h;
    out.push({ id: `p${i}`, execTs, tau, fwd: F, strike: K, iv: v + noise * gauss(), ivAlt: NaN, ivErr: noise, ivSpread: noise * 0.8 });
  }
  return out;
}

describe('intraday filter', () => {
  const m = pairModel(cfg);
  const truth = priorState({ atm: 0.068, rr25: -0.004, bf25: 0.0019, rr10: -0.0075, bf10: 0.0062 }, priorSpec(cfg)).x;
  for (let t = 0; t < 8; t++) truth[t * 5] = 0.064 + 0.0012 * t;

  it('tracks a known surface and writes 5-minute snapshots only while FX is open', () => {
    const start: RunState = { kf: coldStart(cfg), meta: freshMeta(), t: T0 - 6 * 3600 };
    const prints = synth(truth, 600, T0 - 6 * 3600, 12 * 3600);
    const res = runIntraday(m, start, prints, T0 + 6 * 3600, null);
    expect(res.events.length).toBe(600);
    expect(res.events.filter((e) => e.applied).length).toBeGreaterThan(590);
    let rmse = 0;
    for (let t = 0; t < 8; t++) rmse += (start.kf.x[t * 5] - truth[t * 5]) ** 2;
    expect(Math.sqrt(rmse / 8)).toBeLessThan(0.0012); // ATM within ~0.1 vol
    expect(res.snapshots.length).toBe(144);
    expect(res.snapshots.every((s) => s.ts % 300 === 0)).toBe(true);
    expect(res.snapshots.at(-1)!.arbFlags).toBe(0);
    expect(res.snapshots.at(-1)!.stale.filter(Boolean).length).toBe(0);
    // Saturday: no snapshots, but the state still advances
    expect(fxOpen(Date.UTC(2026, 11, 5, 12) / 1000)).toBe(false);
    const sat: RunState = { kf: coldStart(cfg), meta: freshMeta(), t: Date.UTC(2026, 11, 5, 0) / 1000 };
    expect(runIntraday(m, sat, [], Date.UTC(2026, 11, 5, 23) / 1000, null).snapshots.length).toBe(0);
    expect(sat.t).toBe(Date.UTC(2026, 11, 5, 23) / 1000);
  });

  it('settled + provisional equals one straight run (the settle window is just a checkpoint)', () => {
    const prints = synth(truth, 200, T0, 4 * 3600, 5);
    const a: RunState = { kf: coldStart(cfg), meta: freshMeta(), t: T0 };
    runIntraday(m, a, prints, T0 + 4 * 3600, null);
    const b: RunState = { kf: coldStart(cfg), meta: freshMeta(), t: T0 };
    runIntraday(m, b, prints, T0 + 2 * 3600 + 900, null);
    runIntraday(m, b, prints, T0 + 4 * 3600, null);
    for (let i = 0; i < NX; i++) expect(b.kf.x[i]).toBeCloseTo(a.kf.x[i], 12);
  });

  it('gates outliers, then re-opens a tenor after repeated same-sign misses (regime change)', () => {
    const r: RunState = { kf: coldStart(cfg), meta: freshMeta(), t: T0 - 3600 };
    runIntraday(m, r, synth(truth, 400, T0 - 3600, 3600, 3), T0, null);
    const tau = TENORS[2].T;
    const shocked: FilterPrint[] = Array.from({ length: 4 }, (_, i) => ({
      id: `s${i}`, execTs: T0 + 60 * (i + 1), tau, fwd: 1.08, strike: 1.08 * Math.exp(0.5 * 0.068 ** 2 * tau),
      iv: observe(r.kf.x, tau, 0).h + 0.02, ivAlt: NaN, ivErr: 0.001, ivSpread: 0.0008,
    }));
    const res = runIntraday(m, r, shocked, T0 + 600, null);
    expect(res.events[0].kind).toBe('gated');
    expect(res.events[1].kind).toBe('gated');
    expect(res.events.some((e) => e.kind === 'regime')).toBe(true);
  });

  it('daily model + RTS: smoothed variance ≤ filtered variance', () => {
    const days = tradeDates('2026-12-02', 5).map((d, i) => ({
      date: d,
      closeTs: Date.parse(d + 'T22:00:00Z') / 1000,
      prints: synth(truth, 80, Date.parse(d + 'T00:00:00Z') / 1000, 20 * 3600, 20 + i),
    }));
    const start: RunState = { kf: coldStart(cfg), meta: freshMeta(), t: days[0].closeTs - 86400 };
    const res = runDaily(m, start, days, null);
    expect(res.filtered.length).toBe(5);
    expect(res.smoothed.length).toBe(5);
    for (let k = 0; k < 4; k++) expect(res.smoothed[k].P[0]).toBeLessThanOrEqual(res.filtered[k].kf.P[0] + 1e-15);
    for (let i = 0; i < NX; i++) expect(res.smoothed[4].x[i]).toBeCloseTo(res.filtered[4].kf.x[i], 12);
  });
});

describe('calendar helpers', () => {
  it('lists trade dates (weekdays) ending at a date', () => {
    expect(tradeDates('2026-12-07', 3)).toEqual(['2026-12-03', '2026-12-04', '2026-12-07']);
  });
  it('expiry/vol time sanity for the synthetic print helper', () => {
    expect(volTime(T0, expiryTs('2027-01-05', 'NY'))).toBeGreaterThan(0.09);
  });
});
