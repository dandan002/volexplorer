import { getBytes, BROWSER_UA, type FetchFn } from './http';
import type { SpotTick } from './types';
// LZMA-JS: pure JS decoder for the raw LZMA ("alone") streams Dukascopy serves
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore no types published
import lzmaPkg from 'lzma';

/**
 * Dukascopy hourly tick files (research 02 A1): LZMA-compressed 20-byte big-endian records
 * (ms offset u32, ask u32, bid u32, askVol f32, bidVol f32). Prices are integers / 1e5 (1e3 for JPY).
 * Months in the URL are zero-based. Throttled for scripts (429/503): fetch slowly, one at a time.
 */
export function dukascopyUrl(pair: string, hourUtcSec: number): string {
  const d = new Date(hourUtcSec * 1000);
  const p2 = (n: number) => String(n).padStart(2, '0');
  return `https://datafeed.dukascopy.com/datafeed/${pair}/${d.getUTCFullYear()}/${p2(d.getUTCMonth())}/${p2(d.getUTCDate())}/${p2(d.getUTCHours())}h_ticks.bi5`;
}

export function decodeBi5(raw: Uint8Array, pair: string, hourUtcSec: number): SpotTick[] {
  const div = pair.endsWith('JPY') ? 1e3 : 1e5;
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const out: SpotTick[] = [];
  for (let i = 0; i + 20 <= raw.byteLength; i += 20) {
    const ms = dv.getUint32(i);
    const ask = dv.getUint32(i + 4) / div;
    const bid = dv.getUint32(i + 8) / div;
    out.push({ pair, ts: hourUtcSec * 1000 + ms, bid, ask, src: 'dukascopy' });
  }
  return out;
}

type LzmaApi = { compress: (b: number[] | Uint8Array, mode: number) => number[]; decompress: (b: number[] | Uint8Array) => string | number[] };
const LZ = lzmaPkg as unknown as LzmaApi;

/** LZMA-JS returns a string when the output happens to be valid UTF-8; re-encode it losslessly. */
export function lzmaDecompress(bytes: Uint8Array): Uint8Array {
  const out = LZ.decompress(bytes);
  if (typeof out === 'string') return new TextEncoder().encode(out);
  return Uint8Array.from(out.map((b) => (b < 0 ? b + 256 : b)));
}

export function lzmaCompress(bytes: Uint8Array): Uint8Array {
  return Uint8Array.from(LZ.compress(bytes, 1).map((b) => (b < 0 ? b + 256 : b)));
}

export async function fetchDukascopyHour(pair: string, hourUtcSec: number, f: FetchFn = fetch): Promise<SpotTick[]> {
  const bytes = await getBytes(dukascopyUrl(pair, hourUtcSec), f, BROWSER_UA);
  if (!bytes || bytes.byteLength === 0) return []; // no ticks that hour (weekend)
  return decodeBi5(lzmaDecompress(bytes), pair, hourUtcSec);
}
