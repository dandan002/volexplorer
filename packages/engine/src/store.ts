import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** Where raw DTCC zips are archived (plan §4.1: "store each raw zip in Storage"). */
export interface BlobStore {
  /** Stores bytes at `path` (overwriting) and returns the stored path. */
  put(path: string, bytes: Uint8Array, contentType?: string): Promise<string>;
}

export const nullStore: BlobStore = { put: async () => '' };

export function fsStore(root: string): BlobStore {
  return {
    async put(path, bytes) {
      const p = join(root, path);
      await mkdir(dirname(p), { recursive: true });
      await writeFile(p, bytes);
      return p;
    },
  };
}

/** Supabase Storage via its REST API with the service-role key (server-side only). */
export function supabaseStore(url: string, serviceKey: string, bucket = 'sdr-raw', f: typeof fetch = fetch): BlobStore {
  return {
    async put(path, bytes, contentType = 'application/zip') {
      const res = await f(`${url.replace(/\/$/, '')}/storage/v1/object/${bucket}/${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${serviceKey}`, apikey: serviceKey, 'content-type': contentType, 'x-upsert': 'true' },
        body: bytes as unknown as BodyInit,
      });
      if (!res.ok) throw new Error(`storage put ${path}: HTTP ${res.status} ${await res.text()}`);
      return `${bucket}/${path}`;
    },
  };
}
