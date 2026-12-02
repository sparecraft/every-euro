-- A signed-in user is one who passed the TOTP step (AGENTS.md decision 5; docs/data-model.md
-- §1 decision 6, §3). The app opens only at aal2, but row-level security did not ask, so a
-- stolen password alone could read and write every budget of its owner through PostgREST.
-- From here private.app_user_id() returns null for a JWT caller whose claims lack
-- "aal": "aal2", and with it my_budget_ids(), every policy and every writer's
-- require_user() refuse that caller: an aal1 session sees and changes nothing.
--
-- Unaffected: the Claude roles, identified by session_user and never by the JWT (decision 7);
-- the service role, whose JWT has no sub and was never a user; anon. The way to aal2 needs no
-- database: sign-in, MFA enrolment and challenge, and password changes are Supabase Auth
-- calls, and the app queries nothing before the TOTP step.
create or replace function private.app_user_id() returns uuid
language sql stable security definer set search_path = '' as $$
  select case
    when session_user::text like 'claude\_%'
      then (select p.user_id from public.profiles p where p.claude_role = session_user)
    else (select case when x.claims ->> 'aal' = 'aal2' then nullif(x.claims ->> 'sub', '')::uuid end
          from (select nullif(current_setting('request.jwt.claims', true), '')::jsonb as claims) x)
  end $$;
