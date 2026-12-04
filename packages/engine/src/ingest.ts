import { createHash } from 'node:crypto';
import {
  idPrefix, isTradePrint, markSplitPremiums, nextLifecycle, normalizeRecord, parseFisn, parseSdrCsv, unzipCsv,
  type Lifecycle, type OptionLeg, type SdrRecord,
} from '@volexplorer/sdr';
import { orientPair } from '@volexplorer/quant';
import { chunks, type Sql } from './db';
import type { BlobStore } from './store';

export interface SdrFileIn {
  fileName: string;
  kind: 'slice' | 'eod';
  day: string;
  n: number | null;
  bytes: Uint8Array;
  etag: string | null;
  lastModified: string | null;
}

export interface IngestStats {
  file: string;
  skipped?: boolean;
  records: number;
  optionRecords: number;
  prints: number;
  corrections: number;
  lifecycle: number;
  skips: Record<string, number>;
}

const STATUS_ACTIONS = new Set(['NEWT', 'EROR', 'TERM', 'REVI']);

function printRow(l: OptionLeg, dissemTs: Date | null, termsId: string) {
  return {
    dissemination_id: l.originalId && l.action === 'CORR' ? l.originalId : l.disseminationId,
    terms_id: termsId,
    pair: l.pair,
    base: l.base,
    quote: l.quote,
    product: l.product,
    is_call: l.isCall,
    alt_is_call: l.altIsCall,
    strike: l.strike,
    expiry_date: l.expiryDate,
    delivery_date: l.deliveryDate,
    exec_ts: new Date(l.execTs * 1000),
    dissem_ts: dissemTs,
    base_amounts: l.baseAmounts,
    quote_amounts: l.quoteAmounts,
    notional_base: Number.isFinite(l.notionalBase) ? l.notionalBase : null,
    capped: l.capped,
    premium: Number.isFinite(l.premium) ? l.premium : null,
    premium_ccy: l.premiumCcy || null,
    package_flag: l.packageFlag,
    package_key: l.packageKey,
    platform: l.platform,
    cleared: l.cleared,
    flags: l.flags,
  };
}

const PRINT_COLS = [
  'dissemination_id', 'terms_id', 'pair', 'base', 'quote', 'product', 'is_call', 'alt_is_call', 'strike', 'expiry_date', 'delivery_date',
  'exec_ts', 'dissem_ts', 'base_amounts', 'quote_amounts', 'notional_base', 'capped', 'premium', 'premium_ccy', 'package_flag',
  'package_key', 'platform', 'cleared', 'flags',
] as const;

/**
 * Ingest one DTCC file (slice or EOD) idempotently (plan §4.1–4.2): archive the zip, record every
 * option event, upsert normalized trade prints (corrections replace terms and force re-pricing),
 * and fold lifecycle status onto the root print. EOD files are authoritative and confirm prints.
 */
export async function ingestSdrFile(sql: Sql, store: BlobStore | null, f: SdrFileIn, force = false): Promise<IngestStats> {
  const sha = createHash('sha256').update(f.bytes).digest('hex');
  const [prev] = await sql`select sha256 from sdr_files where file_name = ${f.fileName}`;
  const stats: IngestStats = { file: f.fileName, records: 0, optionRecords: 0, prints: 0, corrections: 0, lifecycle: 0, skips: {} };
  if (prev && prev.sha256 === sha && !force) return { ...stats, skipped: true };

  const storagePath = store ? await store.put(`${f.kind}/${f.day}/${f.fileName}`, f.bytes) : null;
  const { records } = parseSdrCsv(unzipCsv(f.bytes));
  stats.records = records.length;
  const lm = f.lastModified ? new Date(f.lastModified) : null;
  await sql`insert into sdr_files (file_name, kind, day, n, etag, sha256, bytes, row_count, storage_path, last_modified)
            values (${f.fileName}, ${f.kind}, ${f.day}, ${f.n}, ${f.etag}, ${sha}, ${f.bytes.byteLength}, ${records.length}, ${storagePath}, ${lm})
            on conflict (file_name) do update set etag = excluded.etag, sha256 = excluded.sha256, bytes = excluded.bytes,
              row_count = excluded.row_count, storage_path = coalesce(excluded.storage_path, sdr_files.storage_path),
              last_modified = excluded.last_modified, fetched_at = now()`;

  const opt: SdrRecord[] = records.filter((r) => parseFisn(r.fisn) !== null);
  stats.optionRecords = opt.length;
  // events: dissemination ids are immutable; keep the first sighting
  const events = opt.map((r) => {
    const fi = parseFisn(r.fisn);
    const pair = fi?.ccy1 && fi?.ccy2 && fi.ccy1 !== fi.ccy2 ? orientPair(fi.ccy1, fi.ccy2).join('') : null;
    return {
      dissemination_id: r.disseminationId,
      original_id: r.originalId,
      root_id: r.originalId ?? r.disseminationId,
      action: r.action,
      event_type: r.eventType,
      event_ts: r.eventTs ? new Date(r.eventTs * 1000) : null,
      exec_ts: r.execTs ? new Date(r.execTs * 1000) : null,
      dissem_ts: f.kind === 'slice' ? lm : null,
      file_name: f.fileName,
      file_row: r.fileRow,
      product: fi?.product ?? null,
      pair,
      row_sha256: r.rowHash,
    };
  });
  for (const ch of chunks(events, 1000))
    await sql`insert into sdr_events ${sql(ch, 'dissemination_id', 'original_id', 'root_id', 'action', 'event_type', 'event_ts', 'exec_ts', 'dissem_ts', 'file_name', 'file_row', 'product', 'pair', 'row_sha256')}
              on conflict (dissemination_id) do nothing`;

  // normalized legs for trade prints and corrections, in dissemination order
  const sorted = [...opt].sort((a, b) => idPrefix(a.disseminationId) - idPrefix(b.disseminationId) || a.fileRow - b.fileRow);
  const newt: OptionLeg[] = [];
  const corr: OptionLeg[] = [];
  for (const r of sorted) {
    const trade = isTradePrint(r.action, r.eventType);
    if (!trade && r.action !== 'CORR') continue;
    const { leg, skip } = normalizeRecord(r);
    if (!leg) {
      stats.skips[skip ?? 'UNKNOWN'] = (stats.skips[skip ?? 'UNKNOWN'] ?? 0) + 1;
      continue;
    }
    if (trade) newt.push(leg);
    else if (leg.originalId) corr.push(leg);
  }
  markSplitPremiums(newt);
  const dissemTs = f.kind === 'slice' ? lm : null;
  const eod = f.kind === 'eod';
  for (const ch of chunks(newt.map((l) => printRow(l, dissemTs, l.disseminationId)), 500)) {
    await sql`
      insert into option_prints ${sql(ch, ...PRINT_COLS)}
      on conflict (dissemination_id) do update set
        pair = case when option_prints.terms_id = option_prints.dissemination_id then excluded.pair else option_prints.pair end,
        is_call = case when option_prints.terms_id = option_prints.dissemination_id then excluded.is_call else option_prints.is_call end,
        alt_is_call = case when option_prints.terms_id = option_prints.dissemination_id then excluded.alt_is_call else option_prints.alt_is_call end,
        strike = case when option_prints.terms_id = option_prints.dissemination_id then excluded.strike else option_prints.strike end,
        expiry_date = case when option_prints.terms_id = option_prints.dissemination_id then excluded.expiry_date else option_prints.expiry_date end,
        premium = case when option_prints.terms_id = option_prints.dissemination_id then excluded.premium else option_prints.premium end,
        notional_base = case when option_prints.terms_id = option_prints.dissemination_id then excluded.notional_base else option_prints.notional_base end,
        base_amounts = case when option_prints.terms_id = option_prints.dissemination_id then excluded.base_amounts else option_prints.base_amounts end,
        quote_amounts = case when option_prints.terms_id = option_prints.dissemination_id then excluded.quote_amounts else option_prints.quote_amounts end,
        flags = excluded.flags,
        package_key = excluded.package_key,
        dissem_ts = coalesce(option_prints.dissem_ts, excluded.dissem_ts),
        eod_confirmed = option_prints.eod_confirmed or ${eod},
        priced_at = case when option_prints.terms_id = option_prints.dissemination_id
                          and (option_prints.strike, option_prints.premium, option_prints.notional_base, option_prints.expiry_date, option_prints.is_call, option_prints.flags)
                              is distinct from (excluded.strike, excluded.premium, excluded.notional_base, excluded.expiry_date, excluded.is_call, excluded.flags)
                         then null else option_prints.priced_at end,
        updated_at = now()`;
    stats.prints += ch.length;
  }
  // corrections replace the root's terms
  for (const l of corr) {
    const row = printRow(l, dissemTs, l.disseminationId);
    const r = await sql`
      update option_prints set terms_id = ${l.disseminationId}, is_call = ${row.is_call}, alt_is_call = ${row.alt_is_call}, strike = ${row.strike},
        expiry_date = ${row.expiry_date}, delivery_date = ${row.delivery_date}, base_amounts = ${row.base_amounts}, quote_amounts = ${row.quote_amounts},
        notional_base = ${row.notional_base}, capped = ${row.capped}, premium = ${row.premium}, premium_ccy = ${row.premium_ccy},
        flags = ${row.flags}, priced_at = null, updated_at = now()
      where dissemination_id = ${l.originalId} and (terms_id = dissemination_id or terms_id < ${l.disseminationId})`;
    stats.corrections += r.count;
  }
  // lifecycle: the last status-changing event per root in this file decides
  const last = new Map<string, Lifecycle>();
  for (const r of sorted) {
    if (!STATUS_ACTIONS.has(r.action) || !r.originalId || r.action === 'NEWT') continue;
    last.set(r.originalId, nextLifecycle(last.get(r.originalId) ?? 'LIVE', r.action, r.eventType));
  }
  if (last.size) {
    const vals = [...last.entries()];
    for (const ch of chunks(vals, 1000)) {
      const r = await sql`update option_prints p set lifecycle = v.s, updated_at = now()
                          from (values ${sql(ch)}) as v(id, s) where p.dissemination_id = v.id and p.lifecycle <> v.s`;
      stats.lifecycle += r.count;
    }
  }
  if (eod) {
    // the EOD file is authoritative: everything it carries is final once priced
    await sql`update option_prints set status = 'final' where eod_confirmed and priced_at is not null and status <> 'final'`;
  }
  await sql`update sdr_files set option_rows = ${opt.length} where file_name = ${f.fileName}`;
  return stats;
}
