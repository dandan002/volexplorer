import { describe, expect, it } from 'vitest';
import {
  arbitrageChecks, atmDnsStrike, black76, buildCov, calibSABR, deltaCoord, deltaIn, deltaR, errorBudget, expiryTs, fxTradeDate,
  gkGreeks, gkPrice, greeks, haganVol, haganVolBeta, impliedVolBlack, impliedVolGK, makeCtx, makeSlice, ncdf, ninv, notionalInterval,
  NX, observe, orientPair, pillarsAt, predict, priorState, rtsSmooth, smileAtX, smileBasis, smileCoeffs, spotDate, strikeAtX,
  strikeFromDelta, TENORS, update, volAtStrike, vvPrice, type FilterStep, type Pillars, cloneState, spreadTerm, businessDays,
} from '../src';

const close = (a: number, b: number, tol: number) => expect(Math.abs(a - b)).toBeLessThanOrEqual(tol);

describe('normal', () => {
  it('cdf matches reference values', () => {
    close(ncdf(0), 0.5, 1e-16);
    close(ncdf(1), 0.8413447460685429, 1e-15);
    close(ncdf(-2), 0.022750131948179195, 1e-16);
    close(ncdf(0.3), 0.6179114221889527, 1e-15);
    close(ncdf(5), 0.9999997133484281, 1e-15);
    close(ncdf(-6) / 9.865876450376946e-10, 1, 1e-12);
  });
  it('inverse round-trips', () => {
    for (const p of [1e-8, 0.001, 0.1, 0.25, 0.5, 0.75, 0.9, 0.999]) close(ncdf(ninv(p)), p, 1e-14 * Math.max(1, p * 10));
  });
});

describe('Garman–Kohlhagen golden values (research 03 §7.1, Haug example)', () => {
  const [S, K, T, rd, rf, v] = [1.56, 1.6, 0.5, 0.06, 0.08, 0.12];
  const c = gkGreeks(S, K, T, rd, rf, v, true);
  const p = gkGreeks(S, K, T, rd, rf, v, false);
  it('values and deltas', () => {
    close(c.value, 0.0290992531, 1e-10);
    close(p.value, 0.0829805817, 1e-10);
    close(c.deltaSpot, 0.3403859092, 1e-10);
    close(c.deltaFwd, 0.3542773217, 1e-10);
    close(p.deltaSpot, -0.6204035299, 1e-10);
    close(p.deltaFwd, -0.6457226783, 1e-10);
    close(c.deltaSpotPA, 0.3217325418, 1e-10);
    close(c.deltaFwdPA, 0.3348626959, 1e-10);
    close(p.deltaSpotPA, -0.6735962105, 1e-10);
    close(p.deltaFwdPA, -0.7010861934, 1e-10);
  });
  it('second-order and time greeks', () => {
    close(c.gamma, 2.7002660835, 1e-9);
    close(c.vega, 0.3942820525, 1e-10);
    close(c.theta, -0.0349478507, 1e-10);
    close(p.theta, -0.0616916015, 1e-10);
    close(c.rhoD, 0.2509513826, 1e-10);
    close(c.rhoF, -0.2655010092, 1e-10);
    close(p.rhoD, -0.5254050442, 1e-10);
    close(p.rhoF, 0.4839147533, 1e-10);
    close(c.vanna, 1.3661496803, 1e-9);
    close(c.volga, 0.5633065521, 1e-9);
    close(c.charm, -0.0524587871, 1e-9);
    close(p.charm, -0.1293219422, 1e-9);
    close(c.speed, 5.8942846637, 1e-8);
  });
  it('QuantLib cross-check at 182/365', () => close(gkPrice(S, K, 182 / 365, rd, rf, v, true), 0.029051331575, 1e-11));
  it('put–call parity and FOR/DOM symmetry', () => {
    const T2 = 0.7;
    const C = gkPrice(S, K, T2, rd, rf, v, true);
    const P = gkPrice(S, K, T2, rd, rf, v, false);
    close(C - P, S * Math.exp(-rf * T2) - K * Math.exp(-rd * T2), 1e-15);
    close(C, S * K * gkPrice(1 / S, 1 / K, T2, rf, rd, v, false), 1e-15);
  });
  it('delta parities', () => {
    close(c.deltaSpot - p.deltaSpot, Math.exp(-rf * T), 1e-14);
    close(c.deltaFwd - p.deltaFwd, 1, 1e-14);
  });
});

describe('strikes from delta (QuantLib BlackDeltaCalculator, τ = 182/365)', () => {
  const S = 1.56, T = 182 / 365, rd = 0.06, rf = 0.08, v = 0.12;
  const F = S * Math.exp((rd - rf) * T);
  const DFf = Math.exp(-rf * T);
  it('25Δ call strikes in four conventions', () => {
    close(strikeFromDelta(0.25, true, F, v, T, { premiumAdjusted: false, spot: true }, DFf), 1.636848, 2e-6);
    close(strikeFromDelta(0.25, true, F, v, T, { premiumAdjusted: false, spot: false }, DFf), 1.641249, 2e-6);
    close(strikeFromDelta(0.25, true, F, v, T, { premiumAdjusted: true, spot: true }, DFf), 1.631092, 2e-6);
    close(strikeFromDelta(0.25, true, F, v, T, { premiumAdjusted: true, spot: false }, DFf), 1.635664, 2e-6);
  });
  it('ATM DNS strikes', () => {
    close(F, 1.54452, 1e-6);
    close(atmDnsStrike(F, v, T, false), 1.550075, 2e-6);
    close(atmDnsStrike(F, v, T, true), 1.538985, 2e-6);
  });
  it('strike ↔ delta round trip, PA puts and calls', () => {
    for (const pa of [false, true])
      for (const d of [0.1, 0.25, 0.4]) {
        const conv = { premiumAdjusted: pa, spot: false };
        const Kc = strikeFromDelta(d, true, F, v, T, conv);
        const Kp = strikeFromDelta(d, false, F, v, T, conv);
        close(deltaIn(conv, F, Kc, v, T, true), d, 1e-10);
        close(deltaIn(conv, F, Kp, v, T, false), -d, 1e-10);
      }
  });
  it('ATM DNS straddle is delta-neutral in its convention', () => {
    for (const pa of [false, true]) {
      const K = atmDnsStrike(F, v, T, pa);
      const conv = { premiumAdjusted: pa, spot: false };
      close(deltaIn(conv, F, K, v, T, true) + deltaIn(conv, F, K, v, T, false), 0, 1e-12);
    }
  });
});

describe('implied vol', () => {
  it('round trips over a grid of vol, tenor and moneyness', () => {
    let worst = 0;
    for (const sig of [0.01, 0.05, 0.1, 0.3, 1.0, 2.0])
      for (const tau of [1 / (365 * 24), 1 / 365, 7 / 365, 0.25, 1, 10])
        for (const sd of [-4, -2, -0.5, 0, 0.5, 2, 4])
          for (const w of [1, -1] as const) {
            const F = 1.1;
            const K = F * Math.exp(sd * sig * Math.sqrt(tau));
            const c = black76(F, K, tau, sig, w);
            const r = impliedVolBlack(c, F, K, tau, w);
            const vegaRel = (F * Math.exp(-0.5 * (sd + 0.5 * sig * Math.sqrt(tau)) ** 2) * Math.sqrt(tau)) / F;
            if (vegaRel < 1e-6) continue;
            if (r.code === 'NO_TIME_VALUE') continue; // deep ITM with no time value carries no vol information
            expect(r.code).toBe('OK');
            worst = Math.max(worst, Math.abs(r.vol - sig));
          }
    expect(worst).toBeLessThan(1e-9);
  });
  it('reason codes', () => {
    expect(impliedVolBlack(0.001, 1.1, 1.0, 0.25, 1).code).toBe('BELOW_INTRINSIC');
    expect(impliedVolBlack(1.2, 1.1, 1.0, 0.25, 1).code).toBe('ABOVE_MAX');
    // deep-ITM 1Y call with F = 1.08, K = 0.50 lands on intrinsic: no time value (research 03 §2.1)
    expect(impliedVolBlack(black76(1.08, 0.5, 1, 0.07, 1), 1.08, 0.5, 1, 1).code).toBe('NO_TIME_VALUE');
  });
  it('worked example: EURUSD 25mm 1.1000 call, USD 298,000 premium → 7.5970% (research 03 §1.2)', () => {
    const S = 1.085, rd = 0.043, rf = 0.0255;
    const tauE = 0.251994, tauD = 0.252055;
    const F = S * Math.exp((rd - rf) * tauD);
    close(F, 1.089796, 2e-6);
    const v = 298000 / 25e6; // USD pips per EUR, paid on spot date
    const c = v / Math.exp(-rd * tauD);
    const r = impliedVolBlack(c, F, 1.1, tauE, 1);
    close(r.vol, 0.07597, 5e-6);
  });
  it('prototype wrapper', () => {
    const P = gkPrice(1.08, 1.1, 0.3, 0.04, 0.02, 0.083, false);
    close(impliedVolGK(P, 1.08, 1.1, 0.3, 0.04, 0.02, false), 0.083, 1e-12);
  });
});

describe('smile', () => {
  const p: Pillars = { atm: 0.075, rr25: -0.006, bf25: 0.0025, rr10: -0.0114, bf10: 0.0083 };
  it('quartic passes through the five pillar points', () => {
    const c = smileCoeffs(p);
    close(smileAtX(c, 0), p.atm, 1e-15);
    close(smileAtX(c, -0.25) - smileAtX(c, 0.25), p.rr25, 1e-15);
    close((smileAtX(c, -0.25) + smileAtX(c, 0.25)) / 2 - p.atm, p.bf25, 1e-15);
    close(smileAtX(c, -0.4) - smileAtX(c, 0.4), p.rr10, 1e-15);
    close((smileAtX(c, -0.4) + smileAtX(c, 0.4)) / 2 - p.atm, p.bf10, 1e-15);
  });
  it('is linear in the pillars', () => {
    const c = smileCoeffs(p);
    for (const x of [-0.45, -0.3, -0.1, 0.05, 0.2, 0.33, 0.45]) {
      const w = smileBasis(x);
      close(w[0] * p.atm + w[1] * p.rr25 + w[2] * p.bf25 + w[3] * p.rr10 + w[4] * p.bf10, smileAtX(c, x), 1e-15);
    }
  });
  it('strike ↔ vol consistency in both delta conventions', () => {
    for (const pa of [false, true]) {
      const s = makeSlice(p, 1.0856, 0.25, pa);
      for (const x of [-0.4, -0.25, 0.1, 0.25, 0.4]) {
        const K = strikeAtX(s, x);
        close(volAtStrike(s, K), smileAtX(s.c, x), 1e-9);
        close(deltaCoord(s.F, K, smileAtX(s.c, x), s.tau, pa, s.kAtm), x, 1e-9);
      }
    }
  });
});

describe('surface interpolation', () => {
  const base = priorState({ atm: 0.07, rr25: -0.005, bf25: 0.002, rr10: -0.0095, bf10: 0.0066 }, {
    sd: { atm: 0.01, rr25: 0.005, bf25: 0.002, rr10: 0.01, bf10: 0.005 }, tenorExponent: { atm: 0, rr25: 0, bf25: 0, rr10: 0, bf10: 0 },
    tenorCorrLength: 1, rrCorr: 0.9, bfCorr: 0.8,
  });
  for (let t = 0; t < 8; t++) base.x[t * 5] = 0.06 + 0.003 * t; // upward ATM term structure
  it('reproduces pillars at the tenors and is flat outside', () => {
    for (let t = 0; t < 8; t++) close(pillarsAt(base.x, TENORS[t].T).atm, base.x[t * 5], 1e-14);
    close(pillarsAt(base.x, 1 / 365).atm, base.x[0], 1e-15);
    close(pillarsAt(base.x, 3).atm, base.x[35], 1e-15);
  });
  it('ATM total variance is linear in time between pillars', () => {
    const tau = (TENORS[2].T + TENORS[3].T) / 2;
    const w = pillarsAt(base.x, tau).atm ** 2 * tau;
    close(w, 0.5 * (base.x[10] ** 2 * TENORS[2].T + base.x[15] ** 2 * TENORS[3].T), 1e-15);
  });
  it('observation gradient matches finite differences', () => {
    const tau = 50 / 365;
    for (const xc of [-0.38, -0.2, 0, 0.17, 0.41]) {
      const { h, H } = observe(base.x, tau, xc);
      for (let i = 0; i < NX; i++) {
        const xb = Float64Array.from(base.x);
        xb[i] += 1e-7;
        const fd = (observe(xb, tau, xc).h - h) / 1e-7;
        close(H[i], fd, 1e-6);
      }
    }
  });
  it('no arbitrage flags on a sane surface', () => expect(arbitrageChecks(base.x, false).flags).toBe(0));
  it('flags a calendar arbitrage', () => {
    const x = Float64Array.from(base.x);
    x[25] = 0.04; // 6M ATM far below 3M
    expect(arbitrageChecks(x, false).flags & 2).toBe(2);
  });
});

describe('Kalman filter', () => {
  const spec = {
    sd: { atm: 0.02, rr25: 0.01, bf25: 0.004, rr10: 0.02, bf10: 0.008 }, tenorExponent: { atm: 0, rr25: 0, bf25: 0, rr10: 0, bf10: 0 },
    tenorCorrLength: 1.2, rrCorr: 0.9, bfCorr: 0.8,
  };
  it('recovers a known surface from noisy prints', () => {
    const truth = priorState({ atm: 0.08, rr25: -0.008, bf25: 0.0025, rr10: -0.015, bf10: 0.008 }, spec).x;
    for (let t = 0; t < 8; t++) truth[t * 5] = 0.075 + 0.002 * t;
    const st = priorState({ atm: 0.07, rr25: 0, bf25: 0.002, rr10: 0, bf10: 0.006 }, spec);
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const gauss = () => Math.sqrt(-2 * Math.log(rnd())) * Math.cos(2 * Math.PI * rnd());
    let zs: number[] = [];
    for (let i = 0; i < 2000; i++) {
      const tau = TENORS[0].T * Math.exp(rnd() * Math.log(TENORS[7].T / TENORS[0].T));
      const xc = (rnd() - 0.5) * 0.84;
      const sd = 0.002;
      const obs = observe(truth, tau, xc).h + sd * gauss();
      const r = update(st, tau, xc, obs, sd * sd);
      if (i > 500) zs.push(r.z);
    }
    let rmse = 0;
    for (let i = 0; i < NX; i++) rmse += (st.x[i] - truth[i]) ** 2;
    rmse = Math.sqrt(rmse / NX);
    expect(rmse).toBeLessThan(0.0006);
    const zvar = zs.reduce((a, z) => a + z * z, 0) / zs.length;
    expect(zvar).toBeGreaterThan(0.7);
    expect(zvar).toBeLessThan(1.3);
  });
  it('gates outliers at 4σ', () => {
    const st = priorState({ atm: 0.07, rr25: 0, bf25: 0.002, rr10: 0, bf10: 0.006 }, spec);
    const r = update(st, 0.25, 0, 0.5, 1e-6);
    expect(r.applied).toBe(false);
    expect(Math.abs(r.z)).toBeGreaterThan(4);
  });
  it('prediction widens uncertainty with business time', () => {
    const st = priorState({ atm: 0.07, rr25: 0, bf25: 0.002, rr10: 0, bf10: 0.006 }, spec);
    const Q = buildCov({ ...spec, sd: { atm: 0.003, rr25: 0.001, bf25: 0.0003, rr10: 0.002, bf10: 0.001 } });
    const before = st.P[0];
    predict(st, Q, 2);
    close(st.P[0] - before, 2 * Q[0], 1e-18);
  });
  it('RTS smoother: last step equals filter, earlier steps have lower variance', () => {
    const Q = buildCov({ ...spec, sd: { atm: 0.003, rr25: 0.001, bf25: 0.0003, rr10: 0.002, bf10: 0.001 } });
    const st = priorState({ atm: 0.07, rr25: 0, bf25: 0.002, rr10: 0, bf10: 0.006 }, spec);
    const steps: FilterStep[] = [];
    for (let d = 0; d < 6; d++) {
      predict(st, Q, 1);
      const xp = Float64Array.from(st.x), Pp = Float64Array.from(st.P);
      for (let i = 0; i < 20; i++) update(st, 0.1 + 0.02 * i, (i % 5 - 2) * 0.15, 0.072 + 0.001 * d, 4e-6);
      steps.push({ xp, Pp, xf: Float64Array.from(st.x), Pf: Float64Array.from(st.P) });
    }
    const sm = rtsSmooth(steps);
    for (let i = 0; i < NX; i++) close(sm[5].x[i], steps[5].xf[i], 1e-15);
    expect(sm[2].P[0]).toBeLessThanOrEqual(steps[2].Pf[0] + 1e-15);
    const c = cloneState(st);
    expect(c.x).not.toBe(st.x);
  });
});

describe('SABR', () => {
  it('Hagan golden values, β = 1 and β = 0.5 (research 03 §7.1)', () => {
    const cases: [number, number][] = [[0.95, 0.099831568979], [1.05, 0.085792054363], [1.1, 0.082175], [1.2, 0.083817610331], [1.3, 0.09259673121]];
    for (const [K, v] of cases) close(haganVol(1.1, K, 1, 0.08, -0.15, 0.6), v, 1e-11);
    const c2: [number, number][] = [[135, 0.127540024872], [150, 0.101614583333], [160, 0.098750349084]];
    for (const [K, v] of c2) close(haganVol(150, K, 0.25, 0.1, -0.3, 1.0), v, 1e-11);
    const c3: [number, number][] = [[0.03, 0.213188235922], [0.05, 0.140676652676], [0.07, 0.132438913881]];
    for (const [K, v] of c3) close(haganVolBeta(0.05, K, 5, 0.03, 0.5, -0.3, 0.4), v, 1e-11);
  });
  it('fits the pillar smile closely', () => {
    const s = makeSlice({ atm: 0.075, rr25: -0.006, bf25: 0.0025, rr10: -0.0114, bf10: 0.0083 }, 1.0856, 0.25, false);
    const fit = calibSABR(s);
    expect(fit.rmse).toBeLessThan(0.0006);
    expect(fit.rho).toBeLessThan(0);
  });
});

describe('greeks by model', () => {
  const p: Pillars = { atm: 0.075, rr25: -0.006, bf25: 0.0025, rr10: -0.0114, bf10: 0.0083 };
  const x = makeCtx({ S0: 1.08, K: 1.0569, T: 0.25, rd: 0.043, rf: 0.0255, call: true, p, pa: false });
  it('sticky-strike FD greeks match GK closed forms at the smile vol', () => {
    const g = greeks('ss', x);
    const cf = gkGreeks(x.S0, x.K, x.T, x.rd, x.rf, x.sigK, true);
    close(g.p0, cf.value, 1e-14);
    close(g.delta, cf.deltaSpot, 5e-5); // central difference with a 0.1% spot bump
    close(g.gamma, cf.gamma, 1e-3);
    close(g.vega, cf.vega / 100, 1e-5); // ±1 vol central difference
    close(g.vanna / (cf.vanna / 100), 1, 0.05); // ±1 vol × ±0.1% spot cross difference
  });
  it('delta ordering with a put skew at a low strike: sticky delta > sticky strike > R = 2', () => {
    const dSS = greeks('ss', x).delta;
    const dSD = greeks('sd', x).delta;
    expect(dSD).toBeGreaterThan(dSS);
    expect(dSS).toBeGreaterThan(deltaR(x, 2));
    // research 03 §4.2 table at the 25Δ put strike: 0.744 / 0.789 / 0.697
    close(dSS, 0.744, 0.003);
    close(dSD, 0.789, 0.004);
    close(deltaR(x, 2), 0.697, 0.003);
    // R-blend reproduces sticky strike at R = 1 and approximates sticky delta at R = 0
    close(deltaR(x, 1), dSS, 5e-5);
    close(deltaR(x, 0), dSD, 0.003);
  });
  it('SABR-Bartlett delta behaves like R ≈ 2 at the ATM strike', () => {
    const xa = makeCtx({ S0: 1.08, K: x.slice.kAtm, T: 0.25, rd: 0.043, rf: 0.0255, call: true, p, pa: false });
    close(greeks('sabr', xa).delta, deltaR(xa, 2), 0.004);
  });
  it('vanna–volga reprices its pillars (prices at K1, ATM, K3 equal BS at the pillar vol)', () => {
    const s = x.slice;
    for (const xc of [0.25, 0, -0.25]) {
      const K = strikeAtX(s, xc);
      const cx = makeCtx({ ...x, K });
      const vol = smileAtX(s.c, xc);
      close(vvPrice(cx, x.S0, 0, x.T), gkPrice(x.S0, K, x.T, x.rd, x.rf, vol, true), 1e-12);
    }
  });
});

describe('error budget and notionals', () => {
  it('intersects rounded and unrounded amounts', () => {
    const r = notionalInterval([24754658], [27000000, 26999905], 1.0907);
    expect(r.consistent).toBe(true);
    expect(r.hi - r.lo).toBeLessThan(2000);
    expect(r.lo).toBeLessThan(24754658.5);
  });
  it('a round 10mm ticket with no other info gives ±0.5mm', () => {
    const r = notionalInterval([10e6], [], 1.1);
    close(r.hi - r.lo, 1e6, 1e-6);
  });
  it('components add in quadrature', () => {
    const e = errorBudget({ value: 0.01, vega: 0.2, notional: 10e6, notionalHalfWidth: 0.5e6, absDelta: 0.5, S: 1.08, spotSd: 0.0001, rateDiffSd: 0.001, tauD: 0.25, sigma: 0.07, tau: 0.25, tauSd: 0, spread: 0.0015 });
    close(e.total ** 2, e.notional ** 2 + e.spot ** 2 + e.rates ** 2 + e.spread ** 2, 1e-15);
    expect(spreadTerm(0.25, 0.4, 50e6)).toBeGreaterThan(spreadTerm(0.25, 0, 50e6));
  });
});

describe('conventions and time', () => {
  it('orients pairs', () => {
    expect(orientPair('USD', 'EUR')).toEqual(['EUR', 'USD']);
    expect(orientPair('JPY', 'USD')).toEqual(['USD', 'JPY']);
    expect(orientPair('MXN', 'USD')).toEqual(['USD', 'MXN']);
    expect(orientPair('CAD', 'USD')).toEqual(['USD', 'CAD']);
    expect(orientPair('CHF', 'EUR')).toEqual(['EUR', 'CHF']);
  });
  it('NY cut across DST', () => {
    expect(new Date(expiryTs('2027-03-02') * 1000).toISOString()).toBe('2027-03-02T15:00:00.000Z');
    expect(new Date(expiryTs('2026-07-15') * 1000).toISOString()).toBe('2026-07-15T14:00:00.000Z');
    expect(new Date(expiryTs('2026-12-17', 'TOK') * 1000).toISOString()).toBe('2026-12-17T06:00:00.000Z');
  });
  it('spot dates and FX trade date roll', () => {
    const fri = Date.UTC(2026, 11, 4, 15) / 1000; // Fri 10:00 NY
    expect(spotDate(fri, 2)).toBe('2026-12-08');
    expect(spotDate(fri, 1)).toBe('2026-12-07');
    expect(fxTradeDate(Date.UTC(2026, 11, 4, 23) / 1000)).toBe('2026-12-07'); // Fri 18:00 NY → Monday
  });
  it('business days weight weekends', () => {
    const fri = Date.UTC(2026, 11, 4) / 1000;
    close(businessDays(fri, fri + 3 * 86400, 0.25), 1.5, 1e-12);
  });
});
