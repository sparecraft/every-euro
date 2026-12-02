-- Password-only login (AGENTS.md decision 5; docs/
-- data-model.md §3). Members sign in with email and password alone: TOTP enrolment and
-- verification are off in Supabase Auth (supabase/config.toml [auth.mfa.totp]), so no session
-- reaches aal2 any more, and the rule of migration 20261022020000 (a JWT caller is a user only
-- at "aal": "aal2") would lock both people out. From here a JWT caller is identified by its
-- "sub" claim whatever its "aal" claim says, as in the foundation migration; a JWT without a
-- sub (anon, the service role) is still nobody, so every policy, my_budget_ids() and every
-- writer's require_user() still refuse it. A stolen password now reads its owner's budgets:
-- accepted by the owner, with "sign out everywhere" in settings as the answer.
--
-- Unchanged: the Claude roles, identified by session_user through profiles.claude_role and
-- never by the JWT (decision 7).
create or replace function private.app_user_id() returns uuid
language sql stable security definer set search_path = '' as $$
  select case
    when session_user::text like 'claude\_%'
      then (select p.user_id from public.profiles p where p.claude_role = session_user)
    else nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid
  end $$;
