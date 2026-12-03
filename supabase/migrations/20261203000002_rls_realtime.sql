-- Row-level security: one allow-listed reader (plan §2, §11). Jobs and the app's route handlers
-- connect as the service/postgres role and bypass RLS; the browser never writes.

create or replace function public.is_allowed()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.allowed_users
    where lower(email) = lower(coalesce(auth.jwt() ->> 'email', ''))
  );
$$;

revoke all on function public.is_allowed() from public;
grant execute on function public.is_allowed() to authenticated;

do $$
declare
  t text;
begin
  foreach t in array array[
    'allowed_users', 'sdr_files', 'sdr_events', 'option_prints', 'spot_ticks', 'spot_1m', 'spot_daily',
    'rates_daily', 'kf_state', 'kf_daily', 'surface_snapshots', 'kf_events', 'ingest_runs', 'job_cursors'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on table public.%I from anon', t);
  end loop;
  foreach t in array array[
    'sdr_files', 'sdr_events', 'option_prints', 'spot_1m', 'spot_daily', 'rates_daily',
    'surface_snapshots', 'kf_events', 'ingest_runs'
  ] loop
    execute format('grant select on table public.%I to authenticated', t);
    execute format('create policy %I on public.%I for select to authenticated using (public.is_allowed())', 'allowed read ' || t, t);
  end loop;
end $$;

-- Realtime: private broadcast topics `pair:{PAIR}` (snapshots and prints) readable by allowed users.
create policy "allowed users receive pair broadcasts" on realtime.messages
  for select to authenticated
  using (realtime.topic() like 'pair:%' and public.is_allowed());

-- Jobs call this once per pair per run with a small payload; clients refetch through the API.
create or replace function public.notify_pair(p_pair text, p_event text, p_payload jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform realtime.send(p_payload, p_event, 'pair:' || p_pair, true);
exception when others then
  raise warning 'notify_pair(%): %', p_pair, sqlerrm;
end;
$$;
revoke all on function public.notify_pair(text, text, jsonb) from public, anon, authenticated;
