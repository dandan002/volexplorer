-- Scheduled jobs (plan §4.1): pg_cron → pg_net POST → https://<app>/api/jobs/<job>.
-- Needs two Vault secrets, created once in the SQL editor (values are not stored in git):
--   select vault.create_secret('https://inferredintuition.com', 'app_url');
--   select vault.create_secret('<random 32+ chars, same as JOBS_SECRET on Vercel>', 'jobs_secret');
-- Skipped automatically where pg_cron / pg_net are not available (plain local Postgres).

do $outer$
begin
  if not exists (select 1 from pg_available_extensions where name = 'pg_cron')
     or not exists (select 1 from pg_available_extensions where name = 'pg_net') then
    raise notice 'pg_cron/pg_net not available: skipping job schedules';
    return;
  end if;

  create extension if not exists pg_cron;
  create extension if not exists pg_net;

  create or replace function public.invoke_job(job text)
  returns bigint
  language plpgsql
  security definer
  set search_path = public
  as $fn$
  declare
    base text;
    secret text;
  begin
    select decrypted_secret into base from vault.decrypted_secrets where name = 'app_url';
    select decrypted_secret into secret from vault.decrypted_secrets where name = 'jobs_secret';
    if base is null or secret is null then
      raise warning 'invoke_job(%): vault secrets app_url/jobs_secret are missing', job;
      return null;
    end if;
    return net.http_post(
      url := rtrim(base, '/') || '/api/jobs/' || job,
      headers := jsonb_build_object('Authorization', 'Bearer ' || secret, 'Content-Type', 'application/json'),
      body := '{}'::jsonb,
      timeout_milliseconds := 60000
    );
  end;
  $fn$;
  revoke all on function public.invoke_job(text) from public;

  perform cron.schedule('spot-poll', '10 seconds', $$select public.invoke_job('spot-poll')$$);
  perform cron.schedule('sdr-slices', '*/5 * * * *', $$select public.invoke_job('sdr-slices')$$);
  perform cron.schedule('surface-step', '2-59/5 * * * *', $$select public.invoke_job('surface-step')$$);
  perform cron.schedule('spot-gapfill', '17 * * * *', $$select public.invoke_job('spot-gapfill')$$);
  perform cron.schedule('rates-daily', '0 21 * * *', $$select public.invoke_job('rates-daily')$$);
  perform cron.schedule('sdr-eod', '45 0 * * *', $$select public.invoke_job('sdr-eod')$$);
  perform cron.schedule('sdr-eod-retry', '*/15 1-5 * * *', $$select public.invoke_job('sdr-eod')$$);
  perform cron.schedule('sdr-reposts', '30 6 * * *', $$select public.invoke_job('sdr-reposts')$$);
  perform cron.schedule('retention-watch', '0 7 * * 1', $$select public.invoke_job('retention-watch')$$);
  -- keep pg_net's response log small
  perform cron.schedule('net-cleanup', '0 3 * * *', $$delete from net._http_response where created < now() - interval '1 day'$$);
end
$outer$;
