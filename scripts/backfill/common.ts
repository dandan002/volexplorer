/** Shared helpers for the one-off local backfill scripts. */
import { addDays, isoDate } from '@volexplorer/quant';

export function args(): Record<string, string> {
  const out: Record<string, string> = {};
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    if (!a[i].startsWith('--')) continue;
    const [k, v] = a[i].slice(2).split('=', 2);
    if (v !== undefined) out[k] = v;
    else if (a[i + 1] && !a[i + 1].startsWith('--')) out[k] = a[++i];
    else out[k] = 'true';
  }
  return out;
}

export const today = () => isoDate(Date.now() / 1000);
export const yesterday = () => addDays(today(), -1);

export function dates(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function retry<T>(fn: () => Promise<T>, tries = 4, baseMs = 1500): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i + 1 >= tries) throw e;
      await sleep(baseMs * 2 ** i);
    }
  }
}

/** Run `fn` over items with at most `n` in flight. */
export async function pool<T>(items: T[], n: number, fn: (item: T, i: number) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, n) }, worker));
}

export function need(v: string | undefined, what: string): string {
  if (!v) {
    console.error(`missing ${what}`);
    process.exit(2);
  }
  return v;
}

export const log = (...m: unknown[]) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...m);
