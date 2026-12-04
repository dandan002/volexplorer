import { timingSafeEqual } from 'node:crypto';
import { isJobName, runJob, supabaseStore, nullStore } from '@volexplorer/engine';
import { db } from '@/lib/db';
import { env } from '@/lib/env';

export const maxDuration = 60;

function authorized(req: Request): boolean {
  if (!env.jobsSecret) return false;
  const got = Buffer.from(req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '');
  const want = Buffer.from(env.jobsSecret);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** pg_cron → pg_net POSTs here with the shared secret (plan §4.1). */
export async function POST(req: Request, ctx: { params: Promise<{ job: string }> }) {
  if (!authorized(req)) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const { job } = await ctx.params;
  if (!isJobName(job)) return Response.json({ error: `unknown job ${job}` }, { status: 404 });
  const url = new URL(req.url);
  const store = env.supabaseUrl && env.supabaseServiceKey ? supabaseStore(env.supabaseUrl, env.supabaseServiceKey, env.storageBucket) : nullStore;
  const res = await runJob(job, {
    sql: db(),
    store,
    fetch,
    now: () => Date.now() / 1000,
    env: { twelveDataKey: env.twelveDataKey || undefined },
    budgetSec: maxDuration - 12,
    date: url.searchParams.get('date') ?? undefined,
  });
  return Response.json(res, { status: res.ok ? 200 : 500 });
}
