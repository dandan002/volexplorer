-- Login role for the app and its jobs (DATABASE_URL on Vercel). Like the service role it bypasses
-- RLS, but it can only read and write the public tables. Its password is set once, outside the
-- migrations, and the role connects through the pooler as volexplorer_app.<project-ref>:
--   alter role volexplorer_app with login password '<random>';
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'volexplorer_app') then
    create role volexplorer_app nologin bypassrls;
  end if;
end
$$;

grant usage on schema public to volexplorer_app;
grant select, insert, update, delete on all tables in schema public to volexplorer_app;
grant usage, select on all sequences in schema public to volexplorer_app;
grant execute on function public.notify_pair(text, text, jsonb) to volexplorer_app;
alter default privileges in schema public grant select, insert, update, delete on tables to volexplorer_app;
alter default privileges in schema public grant usage, select on sequences to volexplorer_app;
