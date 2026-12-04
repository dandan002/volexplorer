-- Email + password sign-up is open in Supabase Auth, and the public (anon) key lets anyone call the
-- sign-up API directly. This trigger makes the database refuse any new auth user whose email is not
-- in public.allowed_users, so the allow-list holds no matter how sign-up is called. Supabase Auth
-- then answers "Database error saving new user", which the login form shows as "not on the list".
do $outer$
begin
  if to_regclass('auth.users') is null then
    raise notice 'auth.users not present: skipping sign-up allow-list trigger';
    return;
  end if;

  create or replace function public.enforce_signup_allow_list()
  returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $fn$
  begin
    if new.email is null or not exists (
      select 1 from public.allowed_users a where lower(a.email) = lower(new.email)
    ) then
      raise exception 'sign-up is limited to allow-listed emails' using errcode = '42501';
    end if;
    return new;
  end;
  $fn$;
  revoke all on function public.enforce_signup_allow_list() from public;

  drop trigger if exists enforce_signup_allow_list on auth.users;
  create trigger enforce_signup_allow_list
    before insert on auth.users
    for each row execute function public.enforce_signup_allow_list();
end
$outer$;
