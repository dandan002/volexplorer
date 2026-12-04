import 'server-only';
import { connect, type Sql } from '@volexplorer/engine';
import { env } from './env';

const g = globalThis as unknown as { __vxSql?: Sql };

/** One small pool per server instance (Supabase transaction pooler on Vercel, prepare: false). */
export function db(): Sql {
  if (!env.databaseUrl) throw new Error('DATABASE_URL is not set');
  g.__vxSql ??= connect(env.databaseUrl, 3);
  return g.__vxSql;
}
