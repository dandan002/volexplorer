export type FetchFn = typeof fetch;
/** Generic client name; no personal details are sent to data providers. */
export const UA = 'volexplorer/0.1 (personal research)';
export const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

export async function getText(url: string, f: FetchFn = fetch, ua = UA, timeoutMs = 20000): Promise<string> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await f(url, { headers: { 'user-agent': ua }, signal: ctl.signal });
    if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(t);
  }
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
