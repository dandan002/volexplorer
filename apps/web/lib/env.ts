/** Server-side configuration. Never import from client components. */
export const env = {
  databaseUrl: process.env.DATABASE_URL ?? '',
  supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL ?? '',
  supabaseAnonKey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '',
  supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY ?? '',
  jobsSecret: process.env.JOBS_SECRET ?? '',
  twelveDataKey: process.env.TWELVEDATA_API_KEY ?? '',
  /** Comma-separated fallback allow-list (the allowed_users table is the primary one). */
  allowedEmails: (process.env.ALLOWED_EMAILS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  storageBucket: process.env.SDR_STORAGE_BUCKET ?? 'sdr-raw',
};

/**
 * Local development without Supabase Auth: AUTH_MODE=none. Refused on Vercel, so a production
 * deployment can never run unauthenticated by accident.
 */
export function authDisabled(): boolean {
  return process.env.AUTH_MODE === 'none' && !process.env.VERCEL;
}
