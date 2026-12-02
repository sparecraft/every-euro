-- Stand-ins for what a Supabase database already has before our migrations run, so that
-- PGlite can load supabase/migrations unchanged. Only what the migrations and tests touch.

-- Roles PostgREST switches between. authenticator logs in and becomes one of the others.
create role anon nologin noinherit;
create role authenticated nologin noinherit;
create role service_role nologin noinherit bypassrls;
create role authenticator noinherit;
grant anon, authenticated, service_role to authenticator;

create schema extensions;
grant usage on schema extensions to anon, authenticated, service_role;

-- Supabase Auth: the users table (columns we read) and the claim helpers, which read the
-- JWT claims PostgREST puts in request.jwt.claims.
create schema auth;
grant usage on schema auth to anon, authenticated, service_role;

create table auth.users (
  id                 uuid primary key default gen_random_uuid(),
  email              text unique,
  raw_user_meta_data jsonb not null default '{}',
  raw_app_meta_data  jsonb not null default '{}',
  last_sign_in_at    timestamptz,
  created_at         timestamptz not null default now()
);

create function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
create function auth.uid() returns uuid language sql stable as $$
  select nullif(auth.jwt() ->> 'sub', '')::uuid $$;
create function auth.role() returns text language sql stable as $$
  select nullif(auth.jwt() ->> 'role', '') $$;
grant execute on all functions in schema auth to anon, authenticated, service_role;

-- Supabase's defaults in public, which our first migration revokes. Reproducing them here is
-- what makes the privileges test meaningful.
grant usage on schema public to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on tables    to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on functions to anon, authenticated, service_role;
