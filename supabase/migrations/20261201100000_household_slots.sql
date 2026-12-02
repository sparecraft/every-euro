-- Household member slots 1–4 (docs/data-model.md §1 decision 13, §2 profiles and
-- roles, §3, §4; docs/bank-sync.md §3, §10; AGENTS.md decisions 2, 5 and 7).
--
-- An instance serves one household of one to four people. A person's slot N ties together what
-- is theirs outside the database: the agent role claude_mN, the Enable Banking key secret
-- EB_PRIVATE_KEY_N_B64 and the Trading 212 secrets T212_N_KEY / T212_N_SECRET.
--
-- 1. profiles.member_slot (1–4, unique), set by the setup CLI (scripts/setup.ts bootstrap) as
--    postgres. Every member and agent role may read it under the profiles policy; nobody in the
--    app may change it (authenticated keeps its update grant on display_name only).
-- 2. claude_m3 and claude_m4, exactly as claude_m1 and claude_m2 are by now: LOGIN, INHERIT,
--    members of claude_reader only, connection limit 6, the 30 s statement and 60 s idle
--    timeouts, no password and no VALID UNTIL. Until scripts/claude-role-password.sh installs a
--    verifier no password can match, so an unused slot's role cannot log in.
-- 3. Bank connections: the key may be any of EB_PRIVATE_KEY_1_B64 … EB_PRIVATE_KEY_4_B64 (or the
--    sandbox key, as postgres). A member with a slot may insert or fix a connection only with
--    their own slot's key; a member without one (an instance bootstrapped before slots) keeps
--    the four production names, and the key-owner trigger still refuses a key another person's
--    connection uses.
-- 4. Trading 212 links: T212_1 … T212_4, tied to the caller's slot in the same way.
-- 5. my_profile(): the signed-in person's display name and slot, for the key pickers.

-- 1. profiles.member_slot -------------------------------------------------------------------------------

alter table public.profiles
  add column member_slot smallint unique check (member_slot between 1 and 4);
comment on column public.profiles.member_slot is
  'The person''s household slot (1–4): agent role claude_m<N>, Enable Banking key EB_PRIVATE_KEY_<N>_B64, Trading 212 secrets T212_<N>. Set by scripts/setup.ts bootstrap; null for a login made before slots.';

-- 2. claude_m3, claude_m4 -------------------------------------------------------------------------------

-- Roles belong to the cluster, so creation is guarded for re-runs on a reset database.
do $$
begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'claude_m3') then
    create role claude_m3 login inherit nosuperuser nocreaterole nocreatedb connection limit 6;
  end if;
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'claude_m4') then
    create role claude_m4 login inherit nosuperuser nocreaterole nocreatedb connection limit 6;
  end if;
end $$;
grant claude_reader to claude_m3, claude_m4;
-- Role settings apply only to the role that logs in, never through membership.
alter role claude_m3 set statement_timeout = '30s';
alter role claude_m3 set idle_in_transaction_session_timeout = '60s';
alter role claude_m4 set statement_timeout = '30s';
alter role claude_m4 set idle_in_transaction_session_timeout = '60s';

-- The new roles hold nothing of their own: everything comes through claude_reader.
do $$
declare
  v_bad text;
begin
  select string_agg(x.problem, ', ' order by x.problem) into v_bad
  from (
    select r.rolname || ' is a member of ' || g.rolname as problem
    from pg_catalog.pg_roles r
    join pg_catalog.pg_auth_members m on m.member = r.oid
    join pg_catalog.pg_roles g on g.oid = m.roleid
    where r.rolname in ('claude_m3', 'claude_m4') and g.rolname <> 'claude_reader'
    union all
    select r.rolname || ' has role attributes'
    from pg_catalog.pg_roles r
    where r.rolname in ('claude_m3', 'claude_m4')
      and (r.rolsuper or r.rolcreaterole or r.rolcreatedb or r.rolreplication or r.rolbypassrls or not r.rolinherit)
    union all
    select r.rolname || ' on ' || c.oid::regclass::text
    from pg_catalog.pg_class c, aclexplode(c.relacl) a join pg_catalog.pg_roles r on r.oid = a.grantee
    where c.relnamespace in ('public'::regnamespace, 'private'::regnamespace) and r.rolname in ('claude_m3', 'claude_m4')
    union all
    select r.rolname || ' on ' || p.oid::regprocedure::text
    from pg_catalog.pg_proc p, aclexplode(p.proacl) a join pg_catalog.pg_roles r on r.oid = a.grantee
    where p.pronamespace in ('public'::regnamespace, 'private'::regnamespace) and r.rolname in ('claude_m3', 'claude_m4')
  ) x;
  if v_bad is not null then
    raise exception 'a Claude login role is not as docs/data-model.md §3 describes: %', v_bad;
  end if;
end $$;

-- 3. Bank connections: four production keys, tied to the caller's slot ---------------------------------

alter table public.bank_connections drop constraint bank_connections_key_secret_name;
alter table public.bank_connections add constraint bank_connections_key_secret_name
  check (key_secret_name ~ '^EB_PRIVATE_KEY_[1-4]_B64$' or key_secret_name = 'EB_SANDBOX_KEY_B64');

-- The caller's own profile row is visible to them under profiles_sel. `'…' || null` is null, so a
-- caller without a slot falls back to the name itself (any of the four).
drop policy bank_connections_ins on public.bank_connections;
create policy bank_connections_ins on public.bank_connections for insert to authenticated
  with check (owner_user_id = (select private.app_user_id())
              and key_secret_name ~ '^EB_PRIVATE_KEY_[1-4]_B64$'
              and key_secret_name = coalesce(
                    'EB_PRIVATE_KEY_' || (select p.member_slot from public.profiles p
                                          where p.user_id = (select private.app_user_id())) || '_B64',
                    key_secret_name));
drop policy bank_connections_upd on public.bank_connections;
create policy bank_connections_upd on public.bank_connections for update to authenticated
  using (owner_user_id = (select private.app_user_id()) and status = 'pending')
  with check (owner_user_id = (select private.app_user_id()) and status = 'pending'
              and key_secret_name ~ '^EB_PRIVATE_KEY_[1-4]_B64$'
              and key_secret_name = coalesce(
                    'EB_PRIVATE_KEY_' || (select p.member_slot from public.profiles p
                                          where p.user_id = (select private.app_user_id())) || '_B64',
                    key_secret_name));

comment on column public.bank_connections.key_secret_name is
  'The Edge Function secret holding this application''s private key (base64 PKCS#8): EB_PRIVATE_KEY_<slot>_B64 for the owner''s household slot (1–4), or EB_SANDBOX_KEY_B64. A name, never the key.';

-- 4. Trading 212 links: T212_1 … T212_4, tied to the caller's slot --------------------------------------

drop policy broker_links_ins on public.broker_links;
create policy broker_links_ins on public.broker_links for insert to authenticated
  with check (owner_user_id = (select private.app_user_id()) and provider = 'trading212'
              and secret_prefix ~ '^T212_[1-4]$'
              and secret_prefix = coalesce(
                    'T212_' || (select p.member_slot from public.profiles p
                                where p.user_id = (select private.app_user_id())),
                    secret_prefix));

comment on column public.broker_links.secret_prefix is
  'Names the Edge Function secrets <prefix>_KEY and <prefix>_SECRET holding the owner''s Trading 212 API key and secret: T212_<slot> for the owner''s household slot (1–4). A name, never the key.';

-- 5. my_profile() ---------------------------------------------------------------------------------------

create function public.my_profile()
returns table (display_name text, member_slot smallint)
language sql stable security definer set search_path = '' as $$
  select p.display_name, p.member_slot from public.profiles p where p.user_id = private.app_user_id() $$;
comment on function public.my_profile() is
  'The signed-in person''s display name and household slot (null before slots), for the app''s key pickers. The app only.';
revoke all on function public.my_profile() from public;
grant execute on function public.my_profile() to authenticated;
