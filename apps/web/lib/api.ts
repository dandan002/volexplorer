import 'server-only';
import { isSupportedPair, type PairId } from '@volexplorer/quant';
import { viewer } from './auth';

/** Common guard for data routes: signed-in allow-listed viewer and a supported pair. */
export async function guard(pairParam?: string | null): Promise<{ pair: PairId | null; error: Response | null }> {
  const v = await viewer();
  if (!v) return { pair: null, error: Response.json({ error: 'unauthorized' }, { status: 401 }) };
  if (pairParam === undefined) return { pair: null, error: null };
  const p = (pairParam ?? '').toUpperCase();
  if (!isSupportedPair(p)) return { pair: null, error: Response.json({ error: 'unknown pair' }, { status: 404 }) };
  return { pair: p, error: null };
}

export const noStore = { headers: { 'cache-control': 'private, no-store' } };
