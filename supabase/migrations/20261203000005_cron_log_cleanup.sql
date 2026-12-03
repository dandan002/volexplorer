-- pg_cron logs every run in cron.job_run_details and never purges it. spot-poll alone adds about
-- 8,600 rows a day, so keep three days of history.
do $outer$
begin
  if to_regclass('cron.job_run_details') is null then
    raise notice 'pg_cron not installed: skipping log cleanup';
    return;
  end if;
  perform cron.schedule('cron-log-cleanup', '10 3 * * *',
    $$delete from cron.job_run_details where end_time < now() - interval '3 days'$$);
end
$outer$;
