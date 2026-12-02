-- Per-person Claude Code roles (docs/data-model.md §1 decision 6, §2 roles, §3; CLAUDE.md
-- decision 7). Members of claude_reader, created INHERIT so that the policies and grants
-- written "to claude_reader" apply without a `set role`. They stay NOLOGIN until M5, which
-- installs a password (a pre-computed SCRAM verifier) and turns login on. Identity comes from
-- session_user through profiles.claude_role, which the bootstrap SQL sets.
-- Roles belong to the cluster, so creation is guarded for re-runs on a reset database.
do $$
begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'claude_m1') then
    create role claude_m1 nologin inherit nosuperuser nocreaterole nocreatedb connection limit 2;
  end if;
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'claude_m2') then
    create role claude_m2 nologin inherit nosuperuser nocreaterole nocreatedb connection limit 2;
  end if;
end $$;
grant claude_reader to claude_m1, claude_m2;
-- Role settings apply only to the role that logs in, never through membership, so the
-- foundation's timeouts on claude_reader must be repeated on each login role.
alter role claude_m1 set statement_timeout = '30s';
alter role claude_m1 set idle_in_transaction_session_timeout = '60s';
alter role claude_m2 set statement_timeout = '30s';
alter role claude_m2 set idle_in_transaction_session_timeout = '60s';
