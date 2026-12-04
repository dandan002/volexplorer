-- Private bucket for the raw DTCC zips (provenance and re-parsing). Service role only: no policies
-- are added, so signed-in users cannot list or read it through the API.
do $$
begin
  if to_regclass('storage.buckets') is null then
    raise notice 'storage schema not present: skipping bucket';
    return;
  end if;
  insert into storage.buckets (id, name, public) values ('sdr-raw', 'sdr-raw', false) on conflict (id) do nothing;
end
$$;
