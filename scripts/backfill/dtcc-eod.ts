/**
 * Mirror DTCC's daily cumulative CFTC FX files to local disk with checksums (plan §10, Phase 0).
 * DTCC keeps roughly two years online and drops a day every day, so run this early and re-run it
 * to top up: files already mirrored are skipped.
 *
 *   pnpm backfill:eod [--from 2024-12-01] [--to yesterday] [--dir data/dtcc/eod] [--concurrency 3] [--verify]
 *
 * Writes <dir>/CFTC_CUMULATIVE_FOREX_YYYY_MM_DD.zip, <dir>/manifest.jsonl (one line per file) and
 * <dir>/SHA256SUMS (check with `sha256sum -c SHA256SUMS`). Raw SDR files stay local: data/ is
 * git-ignored and must never be committed (licensing, plan §11).
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { addDays } from '@volexplorer/quant';
import { eodFileName, fetchEod, unzipCsv } from '@volexplorer/sdr';
import { args, dates, log, pool, retry, sleep, today, yesterday } from './common';

interface Entry {
  file: string;
  date: string;
  bytes: number;
  sha256: string;
  etag: string | null;
  lastModified: string | null;
  fetchedAt: string;
}

const a = args();
const dir = resolve(a.dir ?? 'data/dtcc/eod');
const from = a.from ?? addDays(today(), -735);
const to = a.to ?? yesterday();
const conc = Math.min(4, Math.max(1, Number(a.concurrency ?? 3)));
mkdirSync(dir, { recursive: true });

const manifestPath = join(dir, 'manifest.jsonl');
const manifest = new Map<string, Entry>();
if (existsSync(manifestPath)) {
  for (const line of readFileSync(manifestPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const e = JSON.parse(line) as Entry;
    manifest.set(e.file, e);
  }
}

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

if (a.verify) {
  let bad = 0;
  for (const e of manifest.values()) {
    const p = join(dir, e.file);
    if (!existsSync(p) || sha(readFileSync(p)) !== e.sha256) {
      console.log('MISMATCH', e.file);
      bad++;
    }
  }
  log(`verified ${manifest.size} files, ${bad} bad`);
  process.exit(bad ? 1 : 0);
}

const todo = dates(from, to).filter((d) => {
  const f = eodFileName(d);
  const e = manifest.get(f);
  return !(e && existsSync(join(dir, f)) && statSync(join(dir, f)).size === e.bytes);
});
log(`${dates(from, to).length} days ${from} → ${to}; ${todo.length} to fetch into ${dir} (concurrency ${conc})`);

let fetched = 0;
let bytes = 0;
const missing: string[] = [];
const failed: string[] = [];
await pool(todo, conc, async (date) => {
  try {
    const r = await retry(() => fetchEod(date));
    if (r === 'missing' || r === 'unchanged') {
      missing.push(date);
      return;
    }
    const csv = unzipCsv(r.bytes);
    if (!csv.slice(0, 4000).includes('Dissemination Identifier')) throw new Error('unexpected CSV header');
    const tmp = join(dir, r.fileName + '.part');
    writeFileSync(tmp, r.bytes);
    renameSync(tmp, join(dir, r.fileName));
    const e: Entry = { file: r.fileName, date, bytes: r.bytes.byteLength, sha256: sha(r.bytes), etag: r.etag, lastModified: r.lastModified, fetchedAt: new Date().toISOString() };
    appendFileSync(manifestPath, JSON.stringify(e) + '\n');
    manifest.set(e.file, e);
    fetched++;
    bytes += e.bytes;
    if (fetched % 25 === 0) log(`${fetched}/${todo.length} files, ${(bytes / 1e6).toFixed(0)} MB`);
  } catch (err) {
    failed.push(date);
    console.error(date, String((err as Error).message ?? err));
  }
  await sleep(250); // be polite to the public bucket
});

const sums = [...manifest.values()].sort((x, y) => x.file.localeCompare(y.file)).map((e) => `${e.sha256}  ${e.file}`);
writeFileSync(join(dir, 'SHA256SUMS'), sums.join('\n') + '\n');
log(`fetched ${fetched} (${(bytes / 1e6).toFixed(1)} MB); ${manifest.size} files mirrored in total`);
if (missing.length) log(`not on DTCC (${missing.length}): ${missing.slice(0, 12).join(', ')}${missing.length > 12 ? ', …' : ''}`);
if (failed.length) {
  log(`FAILED (${failed.length}), re-run to retry: ${failed.join(', ')}`);
  process.exit(1);
}
