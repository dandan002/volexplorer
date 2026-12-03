import { describe, expect, it } from 'vitest';
import { pairConfig } from '@volexplorer/quant';
import {
  RateBook, SpotSeries, bucketBars, decodeBi5, dukascopyUrl, forwardFor, fxcmUrl, fxcmWeek, lzmaCompress, lzmaDecompress,
  parseAonia, parseCorra, parseEstr, parseFxcmCsv, parseSaron, parseSofr, parseSonia, parseTona, parseTrueFx, parseTwelveData,
  toContinuous, soniaUrl, tonaUrl,
} from '../src';

// Snippets in the exact formats the sources served on 2026-12-03.
const SOFR = `{ "refRates": [ { "effectiveDate": "2026-12-02", "type": "SOFR" ,"percentRate": 3.99 ,"percentPercentile1": 3.91 ,"volumeInBillions": 3310 ,"revisionIndicator": "" }, { "effectiveDate": "2026-12-01", "type": "SOFR" ,"percentRate": 4.02 ,"revisionIndicator": "" } ] }`;
const ESTR = `KEY,FREQ,BENCHMARK_ITEM,DATA_TYPE_EST,TIME_PERIOD,OBS_VALUE,OBS_STATUS,CONF_STATUS,PRE_BREAK_VALUE,COMMENT_OBS,CALCUL_START_DATE,CALCUL_END_DATE,TIME_FORMAT,BREAKS,COMMENT_TS,COMPILING_ORG,COVERAGE,DATA_COMP,DECIMALS,DISS_ORG,PUBL_ECB,PUBL_MU,PUBL_PUBLIC,TIME_PER_COLLECT,TITLE,TITLE_COMPL,UNIT_INDEX_BASE,UNIT_MEASURE,UNIT_MULT
EST.B.EU000A2X2A25.WT,B,EU000A2X2A25,WT,2026-12-01,2.444,A,F,,,,,P1D,,,,"ESA 2010 Sectors: S.121, S.122",,3,,,,,A,Euro short-term rate,"Euro short-term rate, Volume-weighted",,PC,0
EST.B.EU000A2X2A25.WT,B,EU000A2X2A25,WT,2026-12-02,2.444,A,F,,,,,P1D,,,,"ESA 2010 Sectors: S.121, S.122",,3,,,,,A,Euro short-term rate,"Euro short-term rate, Volume-weighted",,PC,0
`;
const SONIA = `DATE,IUDSOIA\n30 Nov 2026,3.9855\n01 Dec 2026,3.9854\n`;
const TONA = JSON.stringify({ STATUS: 200, RESULTSET: [{ SERIES_CODE: 'STRDCLUCON', VALUES: { SURVEY_DATES: [20261130, 20261201, 20261202], VALUES: [1.227, 1.227, null] } }] });
const SARON = `﻿"CubeId";"zirepo"\n"PublishingDate";"2026-11-23 09:00"\n\n"Date";"D0";"Value"\n"2026-11-13";"H0";"-0.036638"\n"2026-11-13";"H6";"-0.0487"\n`;
const CORRA = JSON.stringify({ observations: [{ d: '2026-12-01', 'AVG.INTWO': { v: '2.5500' } }, { d: '2026-11-30', 'AVG.INTWO': { v: '2.5400' } }] });
const F1 = `﻿F1 INTEREST RATES AND YIELDS – MONEY MARKET
Title,Cash Rate Target,Change in the Cash Rate Target,Interbank Overnight Cash Rate,Highest
Series ID,FIRMMCRTD,FIRMMCCRT,FIRMMCRID,FIRMMCRIH
01-Dec-2026,4.85,,4.85,4.85
02-Dec-2026,4.85,,4.84,4.85
03-Dec-2026,,,,
`;

describe('rates parsers', () => {
  it('parses every central-bank format', () => {
    expect(parseSofr(SOFR)).toEqual([
      { ccy: 'USD', date: '2026-12-02', rate: 0.0399, src: 'nyfed' },
      { ccy: 'USD', date: '2026-12-01', rate: 0.0402, src: 'nyfed' },
    ]);
    expect(parseEstr(ESTR).map((o) => [o.date, o.rate])).toEqual([['2026-12-01', 0.02444], ['2026-12-02', 0.02444]]);
    expect(parseSonia(SONIA).map((o) => [o.date, o.rate])).toEqual([['2026-11-30', 0.039855], ['2026-12-01', 0.039854]]);
    expect(parseTona(TONA).map((o) => [o.date, o.rate])).toEqual([['2026-11-30', 0.01227], ['2026-12-01', 0.01227]]);
    expect(parseSaron(SARON).map((o) => [o.date, o.rate])).toEqual([['2026-11-13', -0.00036638]]);
    expect(parseCorra(CORRA).map((o) => [o.date, o.rate])).toEqual([['2026-12-01', 0.0255], ['2026-11-30', 0.0254]]);
    expect(parseAonia(F1).map((o) => [o.date, o.rate])).toEqual([['2026-12-01', 0.0485], ['2026-12-02', 0.0484]]);
    expect(parseAonia(F1, '2026-12-02')).toHaveLength(1);
  });
  it('builds source URLs', () => {
    expect(soniaUrl('2026-11-20')).toContain('Datefrom=20/Nov/2026');
    expect(tonaUrl('2026-11-20', '2026-12-03')).toContain('startDate=202611&endDate=202612');
  });
  it('rate book carries the last fixing forward and converts to continuous', () => {
    const rb = new RateBook([...parseSofr(SOFR), ...parseSaron(SARON)]);
    expect(rb.at('USD', '2026-12-05')!.obs.rate).toBe(0.0399);
    expect(rb.at('USD', '2026-12-05')!.staleDays).toBe(3);
    expect(rb.at('USD', '2026-11-01')).toBeNull();
    expect(rb.at('CHF', '2026-12-02')!.staleDays).toBe(19);
    // 4% simple ACT/360 daily-compounded ≈ 4.0553% continuous ACT/365
    expect(toContinuous(0.04, 'USD')).toBeCloseTo(365 * Math.log1p(0.04 / 360), 12);
    expect(toContinuous(0.04, 'USD')).toBeGreaterThan(0.0405);
  });
});

describe('forwards', () => {
  it('EURUSD 3M forward points match the rate differential', () => {
    const rb = new RateBook([
      { ccy: 'USD', date: '2026-12-01', rate: 0.0402, src: 't' },
      { ccy: 'EUR', date: '2026-12-01', rate: 0.02444, src: 't' },
    ]);
    const t = Date.UTC(2026, 11, 2, 15) / 1000; // Wed 2 Dec 10:00 NY
    const fc = forwardFor(pairConfig('EURUSD'), rb, 1.08, t, '2027-03-04');
    expect(fc.spotDate).toBe('2026-12-04');
    expect(fc.tauSettle).toBeCloseTo(90 / 365, 12);
    const pts = (fc.F - 1.08) * 1e4;
    // ≈ 1.08 · (4.08% − 2.48%) · 90/365 ≈ 42.7 pips
    expect(pts).toBeGreaterThan(40);
    expect(pts).toBeLessThan(45);
    expect(fc.rateStaleDays).toBe(0);
  });
  it('USDJPY applies the basis on the USD (foreign) leg', () => {
    const rb = new RateBook([
      { ccy: 'USD', date: '2026-12-01', rate: 0.0402, src: 't' },
      { ccy: 'JPY', date: '2026-12-01', rate: 0.01227, src: 't' },
    ]);
    const t = Date.UTC(2026, 11, 2, 15) / 1000;
    const cfg = pairConfig('USDJPY');
    const fc = forwardFor(cfg, rb, 155, t, '2027-12-06');
    expect(fc.rf - rb.cc('USD', '2026-12-01')).toBeCloseTo(cfg.basis, 12);
    expect(fc.F).toBeLessThan(155);
  });
});

describe('spot sources', () => {
  it('parses TrueFX big figure + points', () => {
    const t = parseTrueFx('EUR/USD,1796302284145,1.08,315,1.08,319,1.08112,1.08463,1.08390\nUSD/JPY,1796302284145,155.,123,155.,131,154.9,155.4,155.1\n');
    expect(t[0]).toEqual({ pair: 'EURUSD', ts: 1796302284145, bid: 1.08315, ask: 1.08319, src: 'truefx' });
    expect(t[1].bid).toBeCloseTo(155.123, 9);
  });
  it('parses FXCM m1 candles into mid bars', () => {
    const csv = 'DateTime,BidOpen,BidHigh,BidLow,BidClose,AskOpen,AskHigh,AskLow,AskClose\n11/22/2026 22:22:00.000,1.09754,1.09754,1.0971,1.09718,1.09796,1.09806,1.09784,1.09806\n';
    const [b] = parseFxcmCsv(csv, 'EURUSD');
    expect(b.ts).toBe(Date.UTC(2026, 10, 22, 22, 22) / 1000);
    expect(b.c).toBeCloseTo((1.09718 + 1.09806) / 2, 12);
    expect(b.spread).toBeCloseTo(0.00088, 12);
  });
  it('maps dates to FXCM weeks (week 1 starts on the first Sunday)', () => {
    expect(fxcmWeek(Date.UTC(2026, 10, 24) / 1000)).toEqual({ year: 2026, week: 47 });
    expect(fxcmWeek(Date.UTC(2026, 10, 22, 23) / 1000)).toEqual({ year: 2026, week: 47 });
    expect(fxcmWeek(Date.UTC(2026, 10, 21) / 1000)).toEqual({ year: 2026, week: 46 });
    expect(fxcmUrl('EURUSD', 2026, 47)).toBe('https://candledata.fxcorporate.com/m1/EURUSD/2026/47.csv.gz');
  });
  it('parses Twelve Data minute bars', () => {
    const j = JSON.stringify({ meta: {}, values: [{ datetime: '2026-12-02 15:01:00', open: '1.0801', high: '1.0803', low: '1.08', close: '1.0802' }, { datetime: '2026-12-02 15:00:00', open: '1.08', high: '1.0802', low: '1.0799', close: '1.0801' }], status: 'ok' });
    const b = parseTwelveData(j, 'EURUSD');
    expect(b.map((x) => x.ts)).toEqual([Date.UTC(2026, 11, 2, 15, 0) / 1000, Date.UTC(2026, 11, 2, 15, 1) / 1000]);
    expect(() => parseTwelveData('{"status":"error","message":"bad key"}', 'X')).toThrow(/bad key/);
  });
  it('decodes Dukascopy bi5 records through LZMA', () => {
    const rec = new Uint8Array(40);
    const dv = new DataView(rec.buffer);
    dv.setUint32(0, 1500); dv.setUint32(4, 108320); dv.setUint32(8, 108315); dv.setFloat32(12, 1.5); dv.setFloat32(16, 2);
    dv.setUint32(20, 61000); dv.setUint32(24, 108330); dv.setUint32(28, 108322);
    const back = lzmaDecompress(lzmaCompress(rec));
    expect(Array.from(back)).toEqual(Array.from(rec));
    const hour = Date.UTC(2026, 11, 2, 15) / 1000;
    const ticks = decodeBi5(back, 'EURUSD', hour);
    expect(ticks[0]).toEqual({ pair: 'EURUSD', ts: hour * 1000 + 1500, bid: 1.08315, ask: 1.0832, src: 'dukascopy' });
    expect(ticks[1].ts).toBe(hour * 1000 + 61000);
    expect(dukascopyUrl('EURUSD', hour)).toBe('https://datafeed.dukascopy.com/datafeed/EURUSD/2026/11/02/15h_ticks.bi5');
  });
});

describe('spot series', () => {
  const bars = [0, 1, 2, 4].map((i) => ({ pair: 'EURUSD', ts: 1000 + 60 * i, o: 1, h: 1, l: 1, c: 1 + i * 0.001, src: 't' }));
  const s = SpotSeries.fromBars(bars);
  it('interpolates and reports gaps', () => {
    expect(s.at(1000 + 60 + 30)!.mid).toBeCloseTo(1.0005, 12);
    expect(s.at(1000 + 60 + 30)!.gap).toBe(30);
    expect(s.at(1000 + 60 * 4)!.mid).toBeCloseTo(1.003, 12);
    expect(s.at(5000, 900)).toBeNull();
    expect(s.at(1000 + 300 + 100, 900)!.mid).toBeCloseTo(1.004, 12);
  });
  it('log returns and buckets', () => {
    expect(s.logReturn(1060, 1120)).toBeCloseTo(Math.log(1.001 / 1.0), 12);
    const bk = bucketBars(bars, 3600);
    expect(bk).toHaveLength(1);
    expect(bk[0].c).toBeCloseTo(1.004, 12);
  });
});
