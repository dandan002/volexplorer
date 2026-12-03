import 'server-only';
import { authDisabled, env } from './env';
import { db } from './db';
import { supabaseServer } from './supabase-server';

export type Viewer = { email: string; dev: boolean };

/** True when the email is allow-listed (table first, env fallback). */
export async function isAllowed(email: string): Promise<boolean> {
  const e = email.toLowerCase();
  if (env.allowedEmails.includes(e)) return true;
  try {
    const rows = await db()`select 1 from allowed_users where lower(email) = ${e}`;
    return rows.length > 0;
  } catch {
    return false;
  }
}

/** The signed-in, allow-listed viewer, or null. */
export async function viewer(): Promise<Viewer | null> {
  if (authDisabled()) return { email: 'local', dev: true };
  if (!env.supabaseUrl || !env.supabaseAnonKey) return null;
  const sb = await supabaseServer();
  const { data } = await sb.auth.getUser();
  const email = data.user?.email;
  if (!email || !(await isAllowed(email))) return null;
  return { email, dev: false };
}
