import { describe, expect, it } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import { csvRows, DTCC_FX_COLUMNS, FLAG, foldEvents, isTradePrint, markSplitPremiums, normalizeRecord, parseAmount, parseFisn, parseSdrCsv, parseSliceName, sliceUrl, eodUrl, unzipCsv, type OptionLeg } from '../src';
import { buildCsv, RAW_MODI_LINE, SAMPLE_ROWS } from './fixture';

describe('CSV and field parsing', () => {
  it('reads quoted fields, escaped quotes, CRLF and unquoted headers', () => {
    const rows = [...csvRows('a,b,c\r\n"1","x,""y""",""\n"2",,"3"\n')];
    expect(rows).toEqual([['a', 'b', 'c'], ['1', 'x,"y"', ''], ['2', '', '3']]);
  });
  it('parses amounts with separators and caps', () => {
    expect(parseAmount('"24,754,658"'.replace(/"/g, ''))).toEqual({ value: 24754658, capped: false });
    expect(parseAmount('150,000,000+')).toEqual({ value: 150000000, capped: true });
    expect(parseAmount('').value).toBeNaN();
  });
  it('parses the verbatim MODI line with the full 110-column header', () => {
    const header = DTCC_FX_COLUMNS.map((c) => `"${c}"`).join(',');
    const { records } = parseSdrCsv(header + '\n' + RAW_MODI_LINE + '\n');
    expect(records).toHaveLength(1);
    const r = records[0];
    expect(r.action).toBe('MODI');
    expect(r.originalId).toBe('6674027939000000301');
    expect(r.primeBrokerage).toBe(true);
    expect(r.premium.value).toBeCloseTo(321869.81475, 5);
    expect(r.fisn).toBe('NA/O Van Call EUR USD');
    expect(r.execTs).toBe(Date.UTC(2026, 11, 2, 8, 42, 20) / 1000);
  });
  it('handles 2024-style unquoted headers', () => {
    const { records } = parseSdrCsv(buildCsv(SAMPLE_ROWS, false));
    expect(records).toHaveLength(SAMPLE_ROWS.length);
  });
});

describe('FISN', () => {
  it('parses product, side and currencies', () => {
    expect(parseFisn('NA/O Van Put JPY USD')).toEqual({ product: 'VANILLA', side: 'Put', ccy1: 'JPY', ccy2: 'USD' });
    expect(parseFisn('NA/O DigBar Call EUR USD')?.product).toBe('DIGITAL_BARRIER');
    expect(parseFisn('NA/FX O Nstd CNY USD')?.product).toBe('NONSTD');
    expect(parseFisn('NA/O Fwd Vol O EUR USD')?.product).toBe('FWD_VOL');
    expect(parseFisn('IR/Swap Fix Flt')).toBeNull();
  });
});

describe('normalization of the research sample rows', () => {
  const { records } = parseSdrCsv(buildCsv(SAMPLE_ROWS));
  const legs = records.map((r) => normalizeRecord(r).leg!);
  it('JPY put = USDJPY call, strike in market convention', () => {
    const l = legs[0];
    expect(l.pair).toBe('USDJPY');
    expect(l.isCall).toBe(true);
    expect(l.strike).toBe(159.56);
    expect(l.flags & FLAG.SIDE_CONFLICT).toBe(0);
    expect(l.premiumCcy).toBe('USD');
    expect(l.flags & FLAG.PREMIUM_IN_BASE).toBeTruthy();
  });
  it('EURUSD straddle legs: call and put despite USD/EUR basis label', () => {
    expect(legs[1].pair).toBe('EURUSD');
    expect(legs[1].isCall).toBe(true);
    expect(legs[2].isCall).toBe(false);
    expect(legs[1].strike).toBe(1.0907);
    expect(legs[1].notionalBase).toBe(24754658);
    expect(legs[1].quoteAmounts).toContain(26999905);
  });
  it('flags NDO, cap, exotic', () => {
    expect(legs[3].product).toBe('NDO');
    expect(legs[3].pair).toBe('USDBRL');
    expect(legs[4].capped).toBe(true);
    expect(legs[4].flags & FLAG.CAPPED).toBeTruthy();
    expect(legs[5].product).toBe('BARRIER');
    expect(legs[5].flags & FLAG.EXOTIC).toBeTruthy();
  });
  it('NEWT/TRAD is the print series', () => {
    expect(isTradePrint('NEWT', 'TRAD')).toBe(true);
    expect(isTradePrint('NEWT', 'COMP')).toBe(false);
    expect(isTradePrint('CORR', null)).toBe(false);
  });
  it('resolves side conflicts by preferring call/put currency fields', () => {
    const row = { ...SAMPLE_ROWS[1], 'UPI FISN': 'NA/O Van Put EUR USD' };
    const l = normalizeRecord(parseSdrCsv(buildCsv([row])).records[0]).leg!;
    expect(l.isCall).toBe(true);
    expect(l.altIsCall).toBe(false);
    expect(l.flags & FLAG.SIDE_CONFLICT).toBeTruthy();
  });
  it('inverts a strike quoted the other way round', () => {
    const row = { ...SAMPLE_ROWS[0], 'Strike Price': String(1 / 159.56) };
    const l = normalizeRecord(parseSdrCsv(buildCsv([row])).records[0]).leg!;
    expect(l.strike).toBeCloseTo(159.56, 8);
    expect(l.flags & FLAG.STRIKE_INVERTED).toBeTruthy();
  });
  it('detects 50/50 split package premiums', () => {
    const mk = (id: string, cp: 'Call' | 'Put'): OptionLeg => ({ ...legs[1], disseminationId: id, isCall: cp === 'Call', packageFlag: true, packageKey: 'k', premium: 1000, flags: 0 });
    const g = [mk('a', 'Call'), mk('b', 'Put')];
    markSplitPremiums(g);
    expect(g.every((l) => l.flags & FLAG.SPLIT_PREMIUM)).toBe(true);
  });
});

describe('lifecycle', () => {
  it('NEWT → CORR → EROR cancels the barrier; TERM/EXER of an older root is exercised', () => {
    const { records } = parseSdrCsv(buildCsv(SAMPLE_ROWS));
    const folded = foldEvents(records.map((r) => ({ disseminationId: r.disseminationId, originalId: r.originalId, action: r.action, eventType: r.eventType, dissemTs: null, eventTs: r.eventTs, fileRow: r.fileRow })));
    const bar = folded.get('6678916892000000101')!;
    expect(bar.status).toBe('CANCELLED');
    expect(bar.correctionId).toBe('6678929262000000101');
    expect(folded.get('5077695623000000101')!.status).toBe('EXERCISED');
    expect(folded.get('6674027939000000301')!.status).toBe('LIVE');
  });
});

describe('files', () => {
  it('names, URLs and unzip', () => {
    expect(sliceUrl('2026-12-03', 826)).toBe('https://kgc0418-tdw-data-0.s3.amazonaws.com/cftc/slices/CFTC_SLICE_FOREX_2026_12_03_826.zip');
    expect(eodUrl('2026-12-02')).toBe('https://kgc0418-tdw-data-0.s3.amazonaws.com/cftc/eod/CFTC_CUMULATIVE_FOREX_2026_12_02.zip');
    expect(parseSliceName('CFTC_SLICE_FOREX_2026_12_03_826.zip')).toEqual({ date: '2026-12-03', n: 826 });
    const csv = buildCsv(SAMPLE_ROWS);
    const zip = zipSync({ 'CFTC_SLICE_FOREX_2026_12_03_1.csv': strToU8(csv) });
    expect(unzipCsv(zip)).toBe(csv);
  });
});
