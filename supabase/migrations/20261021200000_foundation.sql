-- Foundation: default privileges, Claude group role, enums, people and budgets, identity
-- helpers, policies, heartbeat. Implements docs/data-model.md §1 (decisions 6, 7), §2
-- (roles, enums, profiles, budgets, budget_members, heartbeat), §3 (helpers, policies) and
-- §4 (heartbeat()); docs/bank-sync.md §9 (keep-alive).

-- 1. Default privileges (data-model.md decision 7). Supabase grants anon and authenticated
-- everything on new objects in public. The per-schema form below removes those grants; the
-- global form is also needed for functions, because PUBLIC's EXECUTE is a global default
-- that a per-schema ALTER DEFAULT PRIVILEGES cannot revoke. From here on every grant is
-- explicit, and the privileges test asserts anon can execute only heartbeat().
alter default privileges for role postgres in schema public revoke all on tables    from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on sequences from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on functions from anon, authenticated, public;
alter default privileges for role postgres revoke all on tables    from anon, authenticated;
alter default privileges for role postgres revoke all on sequences from anon, authenticated;
alter default privileges for role postgres revoke all on functions from anon, authenticated, public;

-- 2. Claude Code's group role (data-model.md §2). The per-person login roles
-- (claude_m1, claude_m2) are created in M5 together with their passwords.
-- Roles belong to the cluster, so creation is guarded for re-runs on a reset database.
do $$
begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'claude_reader') then
    create role claude_reader nologin;
  end if;
end $$;
alter role claude_reader set statement_timeout = '30s';
alter role claude_reader set idle_in_transaction_session_timeout = '60s';

-- 3. Schema for helpers; never listed in PostgREST's exposed schemas (supabase/config.toml).
create schema private;
revoke all on schema private from public;
grant usage on schema private to authenticated, claude_reader;

-- 4. Enumerations (data-model.md §2), all created now so later migrations only add tables.
create type public.account_kind      as enum ('checking','savings','cash','investment','loan','other_asset','other_liability');
create type public.cleared_state     as enum ('uncleared','cleared','reconciled');
create type public.transaction_kind  as enum ('normal','starting_balance','reconciliation_adjustment','balance_adjustment','fx_adjustment');
create type public.import_source     as enum ('enable_banking','csv','ynab','manual','broker_api');
create type public.bank_status       as enum ('pending','booked');
create type public.target_type       as enum ('spending_monthly','spending_weekly','spending_by_date','balance','balance_by_date');
create type public.target_mode       as enum ('set_aside','refill');
create type public.target_repeat     as enum ('yearly','once');
create type public.match_kind        as enum ('exact','prefix','regex');
create type public.connection_status as enum ('pending','active','expiring','needs_reconsent','error');
create type public.run_status        as enum ('running','ok','partial','error');

-- 5. People and budgets.
create table public.profiles (
  user_id      uuid primary key references auth.users on delete cascade,
  display_name text not null,
  claude_role  name unique check (claude_role ~ '^claude_[a-z0-9_]+$'),
  created_at   timestamptz not null default now()
);
comment on table public.profiles is
  'One row per login, created by a trigger on auth.users. claude_role names the Postgres role that acts as this person in Claude Code (set by the bootstrap SQL).';

create table public.budgets (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  currency    char(3) not null default 'EUR',
  first_month date check (first_month is null or extract(day from first_month) = 1),
  is_staging  boolean not null default false,
  created_at  timestamptz not null default now()
);
comment on table public.budgets is
  'Alice, Bob and Household are independent budgets; nothing links a row in one to a row in another. is_staging marks YNAB migration test loads.';

create table public.budget_members (
  budget_id uuid references public.budgets on delete cascade,
  user_id   uuid references public.profiles on delete cascade,
  primary key (budget_id, user_id)
);
create index budget_members_user on public.budget_members (user_id);
comment on table public.budget_members is
  'Who may see and edit a budget. Written only by the bootstrap SQL Alice runs; app roles have no write grants.';

create table public.heartbeat (at timestamptz not null default now());
create index heartbeat_at on public.heartbeat (at);
comment on table public.heartbeat is
  'Keep-alive pings from the Cloudflare Worker cron and the GitHub schedule (bank-sync.md §9). Written only by heartbeat().';

-- 6. Identity helpers (data-model.md §3). Security definer with an empty search_path and
-- schema-qualified names, so a temp table cannot shadow budget_members. Claude sessions are
-- identified by session_user, never by request.jwt.claims, which a SQL session can set.
create function private.app_user_id() returns uuid
language sql stable security definer set search_path = '' as $$
  select case
    when session_user::text like 'claude\_%'
      then (select p.user_id from public.profiles p where p.claude_role = session_user)
    else nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid
  end $$;

create function private.my_budget_ids() returns setof uuid
language sql stable security definer set search_path = '' as $$
  select m.budget_id from public.budget_members m where m.user_id = private.app_user_id() $$;

create function private.actor() returns text
language sql stable security definer set search_path = '' as $$
  select case
    when session_user::text like 'claude\_%' then 'claude:' || session_user
    when private.app_user_id() is not null then 'user:' || private.app_user_id()
    when nullif(current_setting('request.jwt.claims', true), '') is not null
      then 'service:' || coalesce(nullif(current_setting('app.job', true), ''), 'unknown')
    else 'db:' || session_user end $$;

revoke all on function private.app_user_id(), private.my_budget_ids(), private.actor() from public;
grant execute on function private.app_user_id(), private.my_budget_ids(), private.actor()
  to authenticated, claude_reader;

-- 7. Row-level security: enabled, not forced (forcing makes the helpers recurse). One policy
-- shape, split by command and naming the roles. No delete policies anywhere.
alter table public.profiles       enable row level security;
alter table public.budgets        enable row level security;
alter table public.budget_members enable row level security;
alter table public.heartbeat      enable row level security;

-- profiles: your own row and the rows of people who share a budget with you.
create policy profiles_sel on public.profiles for select to authenticated, claude_reader
  using (user_id = (select private.app_user_id())
         or user_id in (select m.user_id from public.budget_members m
                        where m.budget_id in (select private.my_budget_ids())));
create policy profiles_upd on public.profiles for update to authenticated
  using (user_id = (select private.app_user_id()))
  with check (user_id = (select private.app_user_id()));
grant select on public.profiles to authenticated, claude_reader;
grant update (display_name) on public.profiles to authenticated;

-- budgets and budget_members: members read; nobody in the app writes.
create policy budgets_sel on public.budgets for select to authenticated, claude_reader
  using (id in (select private.my_budget_ids()));
grant select on public.budgets to authenticated, claude_reader;

create policy budget_members_sel on public.budget_members for select to authenticated, claude_reader
  using (budget_id in (select private.my_budget_ids()));
grant select on public.budget_members to authenticated, claude_reader;

-- heartbeat: RLS on with a permissive select, so PostgREST never serves an RLS-off table.
create policy heartbeat_sel on public.heartbeat for select to authenticated using (true);
grant select on public.heartbeat to authenticated;

-- 8. Triggers.
-- A profile for every new login (Supabase Auth inserts into auth.users). Users are created
-- in the dashboard without metadata, so the display name falls back to the email's local part.
create function private.profiles_from_auth_users() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (user_id, display_name)
  values (new.id, coalesce(nullif(new.raw_user_meta_data ->> 'display_name', ''),
                           nullif(split_part(new.email, '@', 1), ''),
                           'user'))
  on conflict (user_id) do nothing;
  return new;
end $$;
revoke all on function private.profiles_from_auth_users() from public;
create trigger profiles_from_auth_users after insert on auth.users
  for each row execute function private.profiles_from_auth_users();

-- Shared by every table with updated_at (attached in M1a).
create function private.set_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  return new;
end $$;
revoke all on function private.set_updated_at() from public;

-- 9. heartbeat() (data-model.md §4): the one function anon may execute. One row a minute at
-- most, rows older than 30 days pruned, nothing returned.
create function public.heartbeat() returns void
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.heartbeat h where h.at > now() - interval '1 minute') then
    return;
  end if;
  insert into public.heartbeat default values;
  delete from public.heartbeat h where h.at < now() - interval '30 days';
end $$;
comment on function public.heartbeat() is
  'Keep-alive ping (bank-sync.md §9). Callable with the publishable key; writes at most one row a minute.';
revoke all on function public.heartbeat() from public;
grant execute on function public.heartbeat() to anon;
