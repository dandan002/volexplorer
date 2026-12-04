import { getText, type FetchFn } from './http';
import type { SpotTick } from './types';

export const TRUEFX_URL = 'https://webrates.truefx.com/rates/connect.html?f=csv';

/**
 * TrueFX unauthenticated snapshot (research 02 A2):
 * `EUR/USD,1796302284145,1.08,315,1.08,319,low,high,open` → pair, epoch ms, bid big figure,
 * bid points, offer big figure, offer points. Big figure + points concatenate: "1.08"+"315" = 1.08315.
 */
export function parseTrueFx(csv: string): SpotTick[] {
  const out: SpotTick[] = [];
  for (const line of csv.split(/\r?\n/)) {
    const f = line.trim().split(',');
    if (f.length < 6 || !/^[A-Z]{3}\/[A-Z]{3}$/.test(f[0])) continue;
    const ts = Number(f[1]);
    const bid = Number(f[2] + f[3]);
    const ask = Number(f[4] + f[5]);
    if (!Number.isFinite(ts) || !(bid > 0) || !(ask > 0) || ask < bid) continue;
    out.push({ pair: f[0].replace('/', ''), ts, bid, ask, src: 'truefx' });
  }
  return out;
}

export async function fetchTrueFx(f: FetchFn = fetch): Promise<SpotTick[]> {
  return parseTrueFx(await getText(TRUEFX_URL, f));
}
