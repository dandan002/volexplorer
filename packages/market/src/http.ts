export type FetchFn = typeof fetch;
/** Generic client name; no personal details are sent to data providers. */
export const UA = 'volexplorer/0.1 (personal research)';
export const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

class HttpError extends Error {
  constructor(readonly status: number, url: string) {
    super(`GET ${url}: HTTP ${status}`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Retry transient failures (network errors, 429, 5xx) with backoff; 4xx fail at once. */
async function withRetry<T>(fn: () => Promise<T>, tries = 3, baseMs = 800): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const st = e instanceof HttpError ? e.status : 0;
      const transient = st === 0 || st === 429 || st >= 500;
      if (!transient || i >= tries - 1) throw e;
      await sleep(baseMs * 2 ** i);
    }
  }
}

export async function getText(url: string, f: FetchFn = fetch, ua = UA, timeoutMs = 20000): Promise<string> {
  return withRetry(async () => {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await f(url, { headers: { 'user-agent': ua }, signal: ctl.signal });
      if (!res.ok) throw new HttpError(res.status, url);
      return await res.text();
    } finally {
      clearTimeout(t);
    }
  });
}

export async function getBytes(url: string, f: FetchFn = fetch, ua = UA, timeoutMs = 30000): Promise<Uint8Array | null> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await f(url, { headers: { 'user-agent': ua }, signal: ctl.signal });
    if (res.status === 404 || res.status === 403) return null;
    if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  } finally {
    clearTimeout(t);
  }
}
