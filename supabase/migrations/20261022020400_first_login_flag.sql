-- The first-login flag lives in app metadata (AGENTS.md decision 5; supabase/seed/
-- prod-bootstrap.sql.example sets it). It was in user metadata, which the user can rewrite
-- with auth.updateUser({ data }), so the forced password change could be skipped without
-- changing the password. Only the server writes app metadata; Supabase Auth copies it into
-- the session's token and user.
--
-- clear_must_change_password() is how the app clears it after a successful password change:
-- security definer, for the signed-in user (aal2, like every writer: the app asks for the new
-- password after the TOTP step) and only for that user's own flag. Not granted to Claude. The
-- app refreshes its session afterwards so the token no longer carries the flag.
--
-- A flag the bootstrap already wrote to user metadata moves to app metadata, so a login that
-- has not changed its one-time password yet is still asked to. Re-runnable.
create or replace function public.clear_must_change_password() returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := private.require_user();
begin
  update auth.users u
  set raw_app_meta_data = u.raw_app_meta_data - 'must_change_password'
  where u.id = v_user and u.raw_app_meta_data ? 'must_change_password';
end $$;
comment on function public.clear_must_change_password() is
  'Clears the caller''s first-login flag (app metadata) after the app changed the password. The app then refreshes the session.';
revoke all on function public.clear_must_change_password() from public;
grant execute on function public.clear_must_change_password() to authenticated;

update auth.users u
set raw_app_meta_data = coalesce(u.raw_app_meta_data, '{}'::jsonb)
                        || case when u.raw_user_meta_data ->> 'must_change_password' = 'true'
                                then '{"must_change_password": true}'::jsonb else '{}'::jsonb end,
    raw_user_meta_data = u.raw_user_meta_data - 'must_change_password'
where u.raw_user_meta_data ? 'must_change_password';
