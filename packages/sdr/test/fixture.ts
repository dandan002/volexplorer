import { DTCC_FX_COLUMNS } from '../src';

/** Build a DTCC CSV (all fields quoted, as in 2026 files) from partial rows keyed by header. */
export function buildCsv(rows: Record<string, string>[], quotedHeader = true): string {
  const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
  const header = DTCC_FX_COLUMNS.map((c) => (quotedHeader ? q(c) : c)).join(',');
  const lines = rows.map((r) => DTCC_FX_COLUMNS.map((c) => q(r[c] ?? '')).join(','));
  return [header, ...lines].join('\n') + '\n';
}

/** Key-column rows from research 01 §3.3 (2026-12-02 EOD sample). */
const S = (o: {
  did: string; odid?: string; act: string; evt?: string; evt_ts: string; exec_ts: string; expiry: string; plat: string; blk: string; lnofs: string;
  notl1: string; ccy1: string; notl2: string; ccy2: string; call_amt?: string; call_ccy?: string; put_amt?: string; put_ccy?: string;
  xr: string; xrb: string; strike: string; k_pair?: string; k_not: string; prem: string; prem_ccy?: string; pkg: string; pkg_px?: string; upi: string; fisn: string;
}): Record<string, string> => ({
  'Dissemination Identifier': o.did,
  'Original Dissemination Identifier': o.odid ?? '',
  'Action type': o.act,
  'Event type': o.evt ?? '',
  'Event timestamp': o.evt_ts,
  'Execution Timestamp': o.exec_ts,
  'Expiration Date': o.expiry,
  'First exercise date': o.expiry,
  'Platform identifier': o.plat,
  'Block trade election indicator': o.blk,
  'Large notional off-facility swap election indicator': o.lnofs,
  'Notional amount-Leg 1': o.notl1,
  'Notional currency-Leg 1': o.ccy1,
  'Notional amount-Leg 2': o.notl2,
  'Notional currency-Leg 2': o.ccy2,
  'Call amount': o.call_amt ?? '',
  'Call currency': o.call_ccy ?? '',
  'Put amount': o.put_amt ?? '',
  'Put currency': o.put_ccy ?? '',
  'Exchange rate': o.xr,
  'Exchange rate basis': o.xrb,
  'Strike Price': o.strike,
  'Strike price currency/currency pair': o.k_pair ?? '',
  'Strike price notation': o.k_not,
  'Option Premium Amount': o.prem,
  'Option Premium Currency': o.prem_ccy ?? '',
  'Package indicator': o.pkg,
  'Package transaction price': o.pkg_px ?? '',
  'Unique Product Identifier': o.upi,
  'UPI FISN': o.fisn,
  'UPI Underlier Name': o.fisn.split(' ').slice(-2).join(' '),
  Cleared: 'N',
});

export const SAMPLE_ROWS = [
  S({ did: '6685375841000000401', act: 'NEWT', evt: 'TRAD', evt_ts: '2026-12-02T14:44:15Z', exec_ts: '2026-12-02T14:44:15Z', expiry: '2027-03-02', plat: 'XOFF', blk: 'FALSE', lnofs: 'TRUE', notl1: '6,000,000', ccy1: 'USD', notl2: '957,359,736', ccy2: 'JPY', call_amt: '6000000', call_ccy: 'USD', put_amt: '900000000', put_ccy: 'JPY', xr: '159.56', xrb: 'USD/JPY', strike: '159.56', k_not: '3', prem: '97,199.97103', prem_ccy: 'USD', pkg: 'FALSE', upi: 'QZC9W262L0XC', fisn: 'NA/O Van Put JPY USD' }),
  S({ did: '6674027939000000301', act: 'NEWT', evt: 'TRAD', evt_ts: '2026-12-02T08:42:21Z', exec_ts: '2026-12-02T08:42:20Z', expiry: '2027-03-02', plat: 'XOFF', blk: 'FALSE', lnofs: 'FALSE', notl1: '24,754,658', ccy1: 'EUR', notl2: '27,000,000', ccy2: 'USD', call_amt: '24754658', call_ccy: 'EUR', put_amt: '26999905', put_ccy: 'USD', xr: '1.0907', xrb: 'USD/EUR', strike: '1.0907', k_pair: 'EUR/USD', k_not: '1', prem: '321,869.81475', prem_ccy: 'USD', pkg: 'FALSE', upi: 'QZZB5FDZ539X', fisn: 'NA/O Van Call EUR USD' }),
  S({ did: '6674035029000000201', act: 'NEWT', evt: 'TRAD', evt_ts: '2026-12-02T08:42:21Z', exec_ts: '2026-12-02T08:42:20Z', expiry: '2027-03-02', plat: 'XOFF', blk: 'FALSE', lnofs: 'FALSE', notl1: '24,754,658', ccy1: 'EUR', notl2: '27,000,000', ccy2: 'USD', call_amt: '26999905', call_ccy: 'USD', put_amt: '24754658', put_ccy: 'EUR', xr: '1.0907', xrb: 'EUR/USD', strike: '1.0907', k_pair: 'EUR/USD', k_not: '1', prem: '318,588.72314', prem_ccy: 'USD', pkg: 'FALSE', upi: 'QZTG5N9T1NQH', fisn: 'NA/O Van Put EUR USD' }),
  S({ did: '6686285576000000201', act: 'NEWT', evt: 'TRAD', evt_ts: '2026-12-02T15:56:32Z', exec_ts: '2026-12-02T15:56:32Z', expiry: '2027-03-02', plat: 'BILT', blk: 'FALSE', lnofs: 'FALSE', notl1: '1,582,717', ccy1: 'USD', notl2: '9,000,000', ccy2: 'BRL', call_amt: '8999962', call_ccy: 'BRL', put_amt: '1582717', put_ccy: 'USD', xr: '5.6864', xrb: 'USD/BRL', strike: '5.6864', k_pair: 'USD/BRL', k_not: '1', prem: '46,041.23416', prem_ccy: 'USD', pkg: 'TRUE', pkg_px: '9.9999999999', upi: 'QZFTSJ59VM6P', fisn: 'NA/O NDO Call BRL USD' }),
  S({ did: '6669728801000000101', act: 'NEWT', evt: 'TRAD', evt_ts: '2026-12-02T06:47:58Z', exec_ts: '2026-12-02T06:47:58Z', expiry: '2027-12-02', plat: 'BILT', blk: 'FALSE', lnofs: 'TRUE', notl1: '150,000,000+', ccy1: 'USD', notl2: '1,155,000,000', ccy2: 'HKD', put_amt: '150000000+', put_ccy: 'USD', xr: '7.7', xrb: 'USD/HKD', strike: '7.7', k_pair: 'USD/HKD', k_not: '1', prem: '330,000', prem_ccy: 'USD', pkg: 'FALSE', upi: 'QZ06JJW154WP', fisn: 'NA/O Van Call HKD USD' }),
  S({ did: '6678916892000000101', act: 'NEWT', evt: 'TRAD', evt_ts: '2026-12-02T10:29:10Z', exec_ts: '2026-12-02T10:29:10Z', expiry: '2026-12-17', plat: 'BILT', blk: 'FALSE', lnofs: 'FALSE', notl1: '100,228,000', ccy1: 'EUR', notl2: '110,000,000', ccy2: 'USD', call_amt: '100228000', call_ccy: 'EUR', put_amt: '110000230', put_ccy: 'USD', xr: '1.0975', xrb: 'EUR/USD', strike: '1.0975', k_pair: 'EUR/USD', k_not: '1', prem: '122,278.16', prem_ccy: 'EUR', pkg: 'TRUE', pkg_px: '9.9999999999', upi: 'QZFW9P9SBT16', fisn: 'NA/O Bar Call EUR USD' }),
  S({ did: '6678929262000000101', odid: '6678916892000000101', act: 'CORR', evt_ts: '2026-12-02T10:29:10Z', exec_ts: '2026-12-02T10:29:10Z', expiry: '2026-12-17', plat: 'BILT', blk: 'FALSE', lnofs: 'FALSE', notl1: '100,228,000', ccy1: 'EUR', notl2: '110,000,000', ccy2: 'USD', call_amt: '100228000', call_ccy: 'EUR', put_amt: '110000230', put_ccy: 'USD', xr: '1.0975', xrb: 'EUR/USD', strike: '1.0975', k_pair: 'EUR/USD', k_not: '1', prem: '122,278.16', prem_ccy: 'EUR', pkg: 'FALSE', upi: 'QZFW9P9SBT16', fisn: 'NA/O Bar Call EUR USD' }),
  S({ did: '6679035605000000301', odid: '6678916892000000101', act: 'EROR', evt_ts: '2026-12-02T10:31:57Z', exec_ts: '2026-12-02T10:29:10Z', expiry: '2026-12-17', plat: 'BILT', blk: 'FALSE', lnofs: 'FALSE', notl1: '100,228,000', ccy1: 'EUR', notl2: '110,000,000', ccy2: 'USD', call_amt: '100228000', call_ccy: 'EUR', put_amt: '110000230', put_ccy: 'USD', xr: '1.0975', xrb: 'EUR/USD', strike: '1.0975', k_pair: 'EUR/USD', k_not: '1', prem: '0', pkg: 'FALSE', upi: 'QZFW9P9SBT16', fisn: 'NA/O Bar Call EUR USD' }),
  S({ did: '6669241396000000401', odid: '5077695623000000101', act: 'TERM', evt: 'EXER', evt_ts: '2026-12-02T06:00:52Z', exec_ts: '2026-09-02T03:57:08Z', expiry: '2026-12-02', plat: 'BILT', blk: 'FALSE', lnofs: 'FALSE', notl1: '4,347,850', ccy1: 'AUD', notl2: '3,000,000', ccy2: 'USD', call_amt: '3000017', call_ccy: 'USD', put_amt: '4347850', put_ccy: 'AUD', xr: '0.69', xrb: 'AUD/USD', strike: '0.69', k_pair: 'AUD/USD', k_not: '1', prem: '14,547.9061', prem_ccy: 'USD', pkg: 'TRUE', pkg_px: '9.9999999999', upi: 'QZP2D20CSPS7', fisn: 'NA/O Van Put AUD USD' }),
];

/** Verbatim raw MODI line from research 01 §3.3. */
export const RAW_MODI_LINE =
  '"6676467906000000201","6674027939000000301","MODI","TRAD","2026-12-02T09:27:49Z","TRUE","FX","","N","FALSE","2026-12-02T08:42:20Z","2026-12-02","2027-03-02","","FALSE","XOFF","TRUE","FALSE","FALSE","24,754,658","27,000,000","EUR","USD","","","","","","","","","","","","","","","","","24754658","EUR","26999905","USD","1.0907","USD/EUR","2027-03-02","","","321,869.81475","USD","","","","","","","1.0907","EUR/USD","false","","","","","1","","","","","","","","","","","","","","","","","","","","","","","","false","","","","","","","","","","","FALSE","","","","","","","","","QZZB5FDZ539X","NA/O Van Call EUR USD","EUR USD"';
