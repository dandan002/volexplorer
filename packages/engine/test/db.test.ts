import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DTCC_FX_COLUMNS } from '@volexplorer/sdr';
import { NX } from '@volexplorer/quant';
import { connect, ingestSdrFile, loadKfState, surfaceStep, type Sql } from '../src';

/**
 * Integration tests against a real PostgreSQL (the local one from `pnpm db:local`, or
 * TEST_PG_URL). Each run creates and drops its own database. Skipped when no server answers.
 */
const ADMIN = process.env.TEST_PG_URL ?? 'postgres://postgres@127.0.0.1:54329/postgres';
const ROOT = join(__dirname, '../../..');
const dbName = `vx_test_${process.pid}_${Date.now() % 100000}`;
let admin: postgres.Sql | null = null;
let sql: Sql;

async function reachable(): Promise<boolean> {
  try {
    admin = postgres(ADMIN, { max: 1, connect_timeout: 2, onnotice: () => {} });
    await admin`select 1`;
    return true;
  } catch {
    admin = null;
    return false;
  }
}
const up = await reachable();

beforeAll(async () => {
  if (!up || !admin) return;
  await admin.unsafe(`create database ${dbName}`);
  const url = ADMIN.replace(/\/[^/]*$/, `/${dbName}`);
  sql = connect(url, 2);
  await sql.unsafe(readFileSync(join(ROOT, 'supabase/local/bootstrap.sql'), 'utf8'));
  for (const f of readdirSync(join(ROOT, 'supabase/migrations')).sort()) await sql.unsafe(readFileSync(join(ROOT, 'supabase/migrations', f), 'utf8'));
});

afterAll(async () => {
  if (!up || !admin) return;
  await sql?.end();
  await admin.unsafe(`drop database if exists ${dbName} with (force)`);
  await admin.end();
});

const row = (o: Record<string, string>) => DTCC_FX_COLUMNS.map((c) => `"${(o[c] ?? '').replace(/"/g, '""')}"`).join(',');
const csv = (rows: Record<string, string>[]) => [DTCC_FX_COLUMNS.map((c) => `"${c}"`).join(','), ...rows.map(row)].join('\n') + '\n';
const zip = (name: string, text: string) => zipSync({ [name.replace('.zip', '.csv')]: strToU8(text) });

function vanilla(id: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    'Dissemination Identifier': id,
    'Action type': 'NEWT',
    'Event type': 'TRAD',
    'Event timestamp': '2026-12-02T14:03:11Z',
    'Execution Timestamp': '2026-12-02T14:03:10Z',
    'Expiration Date': '2027-01-05',
    'Notional amount-Leg 1': '50,000,000',
    'Notional currency-Leg 1': 'EUR',
    'Notional amount-Leg 2': '54,500,000',
    'Notional currency-Leg 2': 'USD',
    'Call amount': '50,000,000',
    'Call currency': 'EUR',
    'Put amount': '54,500,000',
    'Put currency': 'USD',
    'Strike Price': '1.09',
    'Strike price notation': 'Rate',
    'Option Premium Amount': '312,000',
    'Option Premium Currency': 'USD',
    'Package indicator': 'FALSE',
    'Unique Product Identifier': 'QZXXXXXXXXXX',
    'UPI FISN': 'NA/O Van Call EUR USD',
    ...extra,
  };
}

describe.skipIf(!up)('postgres integration', () => {
  it('row-level security: only allow-listed users read', async () => {
    await sql`insert into allowed_users (email) values ('reader@example.com')`;
    await sql`insert into rates_daily (ccy, d, rate, src) values ('USD', '2026-12-01', 0.0402, 'test')`;
    const as = async (email: string | null) =>
      sql.begin(async (tx) => {
        await tx.unsafe(`set local role ${email === null ? 'anon' : 'authenticated'}`);
        await tx`select set_config('request.jwt.claims', ${JSON.stringify(email ? { email } : {})}, true)`;
        return (await tx`select count(*)::int as n from rates_daily`)[0].n as number;
      });
    expect(await as('Reader@Example.com')).toBe(1);
    expect(await as('someone@else.com')).toBe(0);
    await expect(as(null)).rejects.toThrow(/permission denied/);
  });

  it('refuses new auth users whose email is not allow-listed', async () => {
    await sql`insert into allowed_users (email) values ('owner@example.com') on conflict do nothing`;
    await sql`insert into auth.users (email) values ('Owner@Example.com')`;
    await expect(sql`insert into auth.users (email) values ('stranger@example.com')`).rejects.toThrow(/allow-listed/);
    await expect(sql`insert into auth.users (email) values (null)`).rejects.toThrow(/allow-listed/);
    expect((await sql`select count(*)::int as n from auth.users`)[0].n).toBe(1);
  });

  it('ingests a slice idempotently and applies corrections and cancels', async () => {
    const name = 'CFTC_SLICE_FOREX_2026_12_02_7.zip';
    const bytes = zip(name, csv([vanilla('1001'), vanilla('1002', { 'Strike Price': '1.10', 'Notional amount-Leg 2': '55,000,000', 'Put amount': '55,000,000' })]));
    const f = { fileName: name, kind: 'slice' as const, day: '2026-12-02', n: 7, bytes, etag: 'e1', lastModified: 'Wed, 02 Dec 2026 14:03:40 GMT' };
    const s1 = await ingestSdrFile(sql, null, f);
    expect(s1.prints).toBe(2);
    expect((await ingestSdrFile(sql, null, f)).skipped).toBe(true);
    const [p] = await sql`select pair, strike, is_call, dissem_ts, premium, notional_base from option_prints where dissemination_id = '1001'`;
    expect(p.pair).toBe('EURUSD');
    expect(p.strike).toBe(1.09);
    expect(p.is_call).toBe(true);
    expect(new Date(p.dissem_ts as string).toISOString()).toBe('2026-12-02T14:03:40.000Z');
    // a correction replaces terms, an error cancels
    const name2 = 'CFTC_SLICE_FOREX_2026_12_02_8.zip';
    const corr = vanilla('2001', { 'Action type': 'CORR', 'Original Dissemination Identifier': '1001', 'Option Premium Amount': '300,000' });
    const eror = { 'Dissemination Identifier': '2002', 'Original Dissemination Identifier': '1002', 'Action type': 'EROR', 'Event timestamp': '2026-12-02T15:00:00Z', 'UPI FISN': 'NA/O Van Call EUR USD' };
    const s2 = await ingestSdrFile(sql, null, { ...f, fileName: name2, n: 8, bytes: zip(name2, csv([corr, eror])) });
    expect(s2.corrections).toBe(1);
    expect(s2.lifecycle).toBe(1);
    const rows = await sql`select dissemination_id, terms_id, premium, lifecycle, priced_at from option_prints order by 1`;
    expect(rows.map((r) => [r.dissemination_id, r.terms_id, r.premium, r.lifecycle])).toEqual([
      ['1001', '2001', 300000, 'LIVE'],
      ['1002', '1002', 312000, 'CANCELLED'],
    ]);
    const [ev] = await sql`select count(*)::int as n from sdr_events`;
    expect(ev.n).toBe(4);
  });

  it('surface steps never use a print before its dissemination time', async () => {
    // synthetic priced prints: EURUSD 1M near-ATM around 7%, disseminated 5–40 minutes after execution
    const t0 = Date.UTC(2026, 11, 2, 12) / 1000;
    const rows = Array.from({ length: 60 }, (_, i) => {
      const exec = t0 + i * 180;
      return {
        dissemination_id: `s${i}`, terms_id: `s${i}`, pair: 'EURUSD', base: 'EUR', quote: 'USD', product: 'VANILLA', is_call: i % 2 === 0,
        strike: 1.0875, expiry_date: '2027-01-05', exec_ts: new Date(exec * 1000), dissem_ts: new Date((exec + 300 + (i % 8) * 300) * 1000),
        priced_at: new Date(), tau: 34 / 365, fwd: 1.0875, iv: 0.07 + 0.0005 * Math.sin(i), iv_err: 0.0015, iv_spread: 0.0012, eligible: true,
      };
    });
    await sql`insert into option_prints ${sql(rows)}`;
    for (let now = t0; now <= t0 + 4 * 3600; now += 600) {
      await surfaceStep(sql, 'EURUSD', now);
      const [l] = await sql`select count(*)::int as n from kf_events e join option_prints p using (dissemination_id)
                            where e.pair = 'EURUSD' and p.dissem_ts > ${new Date(now * 1000)}`;
      expect(l.n).toBe(0);
      const [snap] = await sql`select count(*)::int as n from surface_snapshots where pair = 'EURUSD' and ts > ${new Date(now * 1000)}`;
      expect(snap.n).toBe(0);
    }
    const st = await loadKfState(sql, 'EURUSD', 'intraday');
    expect(st!.kf.x.length).toBe(NX);
    expect(st!.t).toBe(t0 + 4 * 3600 - 45 * 60);
    expect(Math.abs(st!.kf.x[10] - 0.07)).toBeLessThan(0.003); // 1M ATM pulled to the prints
    const [ev] = await sql`select count(*)::int as n, count(*) filter (where settled)::int as s from kf_events where pair = 'EURUSD'`;
    expect(ev.n).toBe(60);
    expect(ev.s).toBeGreaterThan(40);
    const [msg] = await sql`select count(*)::int as n from realtime.messages where topic = 'pair:EURUSD'`;
    expect(msg.n).toBeGreaterThan(20);
  });
});
