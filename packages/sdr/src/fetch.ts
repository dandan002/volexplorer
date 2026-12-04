import { unzipSync, strFromU8 } from 'fflate';

/** DTCC PPD public bucket (research 01 §2.1.1). Re-read the bucket name if downloads start failing. */
export const DTCC_BUCKET = 'kgc0418-tdw-data-0';
const S3 = `https://${DTCC_BUCKET}.s3.amazonaws.com`;
const PPD = 'https://pddata.dtcc.com/ppd/api';
const UA = 'volexplorer/0.1 (personal research; FX option vol surface)';

const ymd = (date: string) => date.replace(/-/g, '_');

export function sliceFileName(date: string, n: number): string {
  return `CFTC_SLICE_FOREX_${ymd(date)}_${n}.zip`;
}
export function eodFileName(date: string): string {
  return `CFTC_CUMULATIVE_FOREX_${ymd(date)}.zip`;
}
export function sliceUrl(date: string, n: number): string {
  return `${S3}/cftc/slices/${sliceFileName(date, n)}`;
}
export function eodUrl(date: string): string {
  return `${S3}/cftc/eod/${eodFileName(date)}`;
}
export const SLICE_LISTING_URL = `${PPD}/slice/CFTC/FX`;
export const EOD_LISTING_URL = `${PPD}/cumulative/CFTC/FX`;
export const BUCKET_NAME_URL = `${PPD}/general/bucketname`;

export interface FetchedFile {
  fileName: string;
  bytes: Uint8Array;
  etag: string | null;
  lastModified: string | null;
}

export type FetchFn = typeof fetch;

async function getFile(url: string, fileName: string, f: FetchFn, etag?: string | null): Promise<FetchedFile | 'missing' | 'unchanged'> {
  const headers: Record<string, string> = { 'user-agent': UA };
  if (etag) headers['if-none-match'] = etag;
  const res = await f(url, { headers });
  if (res.status === 304) return 'unchanged';
  // S3 answers 403 (not 404) for keys that do not exist yet
  if (res.status === 403 || res.status === 404) return 'missing';
  if (!res.ok) throw new Error(`GET ${fileName}: HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  return { fileName, bytes, etag: res.headers.get('etag'), lastModified: res.headers.get('last-modified') };
}

export function fetchSlice(date: string, n: number, f: FetchFn = fetch) {
  return getFile(sliceUrl(date, n), sliceFileName(date, n), f);
}

export function fetchEod(date: string, f: FetchFn = fetch, etag?: string | null) {
  return getFile(eodUrl(date), eodFileName(date), f, etag);
}

export interface SliceListingEntry {
  fileName: string;
  rowCount: number;
  startTs: string;
  endTs: string;
  dissemDTM: string;
  sliceId?: number;
}

export async function fetchSliceListing(f: FetchFn = fetch): Promise<SliceListingEntry[]> {
  const res = await f(SLICE_LISTING_URL, { headers: { 'user-agent': UA, accept: 'application/json' } });
  if (res.status === 204) return [];
  if (!res.ok) throw new Error(`slice listing: HTTP ${res.status}`);
  return (await res.json()) as SliceListingEntry[];
}

export async function fetchEodListing(f: FetchFn = fetch): Promise<SliceListingEntry[]> {
  const res = await f(EOD_LISTING_URL, { headers: { 'user-agent': UA, accept: 'application/json' } });
  if (!res.ok) throw new Error(`EOD listing: HTTP ${res.status}`);
  return (await res.json()) as SliceListingEntry[];
}

/** Each zip holds one CSV with the same base name. */
export function unzipCsv(bytes: Uint8Array): string {
  const files = unzipSync(bytes);
  const name = Object.keys(files).find((k) => k.toLowerCase().endsWith('.csv'));
  if (!name) throw new Error('zip has no CSV');
  return strFromU8(files[name]);
}

/** Parse `CFTC_SLICE_FOREX_YYYY_MM_DD_n.zip` → { date, n }. */
export function parseSliceName(name: string): { date: string; n: number } | null {
  const m = /CFTC_SLICE_FOREX_(\d{4})_(\d{2})_(\d{2})_(\d+)\.zip$/.exec(name);
  return m ? { date: `${m[1]}-${m[2]}-${m[3]}`, n: Number(m[4]) } : null;
}
