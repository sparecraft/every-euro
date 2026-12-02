-- Bank sync, imports, broker links, alerts and the audit log, with row-level security.
-- Implements docs/data-model.md §2 (bank sync and operations tables) and §3 (owner-only
-- policies for connections and their accounts, runs, rows and broker links; budget members
-- for import batches and the audit log; own user_id for alerts).
--
-- These tables are written by Edge Functions as service_role and by the M1c/M3 procedures;
-- app roles read them. The only app writes granted now are mapping a bank account to an
-- account (M3a mapping UI, guarded by bank_account_mapping_check) and resolving an alert.
-- bank_connections hides session_id and the callback nonce from every app role through
-- column-level select grants (CLAUDE.md: no session ids or states anywhere).

create table public.bank_connections (
  id                    uuid primary key default gen_random_uuid(),
  owner_user_id         uuid not null references public.profiles,
  eb_application_id     uuid not null,              -- the owner's Enable Banking application (not a secret)
  key_secret_name       text not null,              -- e.g. EB_PRIVATE_KEY_1_B64
  aspsp_name            text not null,
  aspsp_country         char(2) not null default 'IE',
  session_id            text,
  valid_until           timestamptz,
  status                public.connection_status not null default 'pending',
  auth_state            text,                       -- single-use nonce for the callback
  auth_state_expires_at timestamptz,
  last_success_at       timestamptz,
  last_error_code       text,
  created_at            timestamptz not null default now()
);
create index bank_connections_owner on public.bank_connections (owner_user_id);
comment on table public.bank_connections is
  'One Enable Banking session per bank per owner (bank-sync.md §3). Secrets are referenced by name only.';

create table public.bank_accounts (
  id                  uuid primary key default gen_random_uuid(),
  connection_id       uuid not null references public.bank_connections on delete cascade,
  identification_hash text not null,
  eb_account_uid      text,
  name                text,
  iban_masked         text,
  currency            char(3),
  account_id          uuid references public.accounts,   -- null until mapped; must be in an owner's budget (trigger)
  balance_amount      bigint,
  balance_type        text,
  balance_date        date,
  balance_fetched_at  timestamptz,
  last_booked_date    date,
  unique (connection_id, identification_hash)
);
comment on table public.bank_accounts is
  'Accounts a connection exposes, mapped to an account in a budget the connection owner belongs to.';

create table public.sync_runs (
  id            uuid primary key default gen_random_uuid(),
  job           text not null,       -- eb-sync | eb-initial | eb-sync-now | eb-reconsent | fx-rates | broker-balances | alerts-check | heartbeat
  connection_id uuid references public.bank_connections on delete cascade,
  status        public.run_status not null default 'running',
  started_at    timestamptz not null default now(),
  finished_at   timestamptz,
  error_code    text,
  error_message text,
  rows_new      int default 0,
  rows_updated  int default 0,
  rows_pending  int default 0,
  rows_held     int default 0,
  state         jsonb,               -- remaining accounts and continuation keys for re-invocation
  hop           int not null default 0,
  triggered_by  uuid references public.profiles,
  check ((job like 'eb-%') = (connection_id is not null))
);
create index sync_runs_connection on public.sync_runs (connection_id, started_at desc);
comment on table public.sync_runs is 'Every scheduled or triggered job (bank-sync.md §8–§10).';

create table public.import_batches (
  id         uuid primary key default gen_random_uuid(),
  budget_id  uuid not null references public.budgets,
  account_id uuid,
  source     public.import_source not null,
  file_name  text,
  status     text not null default 'preview' check (status in ('preview', 'confirmed', 'cancelled')),
  row_count  int,
  rows_new   int,
  rows_dup   int,
  rows_held  int,
  created_by text,
  created_at timestamptz not null default now(),
  foreign key (account_id, budget_id) references public.accounts (id, budget_id)
);
comment on table public.import_batches is 'One CSV upload or bank fetch chunk (bank-sync.md §4).';

create table public.bank_rows (
  id               uuid primary key default gen_random_uuid(),
  bank_account_id  uuid references public.bank_accounts on delete cascade,
  import_batch_id  uuid references public.import_batches on delete cascade,
  bank_status      public.bank_status not null,
  booking_date     date,
  value_date       date,
  transaction_date date,
  amount           bigint not null,
  currency         char(3) not null,
  payee_raw        text,
  memo             text,
  entry_reference  text,
  payload          jsonb not null,
  fetched_at       timestamptz not null default now(),
  transaction_id   uuid references public.transactions,
  held_reason      text,             -- unmapped | future_date | before_opening | preview
  check (num_nonnulls(bank_account_id, import_batch_id) = 1)
);
create index bank_rows_bank_account on public.bank_rows (bank_account_id) where bank_account_id is not null;
create index bank_rows_batch on public.bank_rows (import_batch_id) where import_batch_id is not null;
comment on table public.bank_rows is 'Staging for rows not (yet) in the register: unmapped, future-dated, before opening, previews.';

create table public.broker_links (
  id              uuid primary key default gen_random_uuid(),
  account_id      uuid not null references public.accounts,
  owner_user_id   uuid not null references public.profiles,
  provider        text not null,     -- trading212
  secret_prefix   text not null,     -- T212_2 → T212_2_KEY, T212_2_SECRET
  last_balance_at timestamptz,
  last_error_code text
);
comment on table public.broker_links is 'Off-budget accounts whose balance comes from a broker API (rules §9).';

create table public.alerts (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.profiles,
  budget_id   uuid references public.budgets,
  kind        text not null check (kind in ('sync_failed', 'consent_expiring', 'needs_reconsent', 'unmapped_bank_account',
                'review_pile', 'pending_stale', 'held_rows', 'over_assigned', 'history_gap', 'possible_duplicate')),
  message     text not null,
  dedupe_key  text not null,
  created_at  timestamptz not null default now(),
  resolved_at timestamptz
);
create unique index alerts_open on public.alerts (user_id, dedupe_key) where resolved_at is null;
comment on table public.alerts is 'In-app alerts, one open alert per user and dedupe key.';

create table public.audit_log (
  id         bigint generated always as identity primary key,
  at         timestamptz not null default now(),
  xact       xid8 not null default pg_current_xact_id(),
  budget_id  uuid,
  actor      text not null,
  table_name text not null,
  row_key    jsonb not null,
  action     text not null check (action in ('insert', 'update', 'delete', 'bulk')),
  old        jsonb,
  new        jsonb
);
create index audit_log_budget on public.audit_log (budget_id, at desc);
comment on table public.audit_log is
  'Who changed what: changed keys only on update, the whole row on insert and delete, xact groups one request (data-model.md decision 9). Written only by the audit trigger.';

-- Ownership helpers for the policies (security definer, like private.my_budget_ids()).
create function private.my_connection_ids() returns setof uuid
language sql stable security definer set search_path = '' as $$
  select c.id from public.bank_connections c where c.owner_user_id = private.app_user_id() $$;

create function private.my_bank_account_ids() returns setof uuid
language sql stable security definer set search_path = '' as $$
  select ba.id from public.bank_accounts ba
  where ba.connection_id in (select private.my_connection_ids()) $$;

create function private.my_import_batch_ids() returns setof uuid
language sql stable security definer set search_path = '' as $$
  select b.id from public.import_batches b where b.budget_id in (select private.my_budget_ids()) $$;

revoke all on function private.my_connection_ids(), private.my_bank_account_ids(), private.my_import_batch_ids()
  from public;
grant execute on function private.my_connection_ids(), private.my_bank_account_ids(), private.my_import_batch_ids()
  to authenticated, claude_reader;

alter table public.bank_connections enable row level security;
alter table public.bank_accounts    enable row level security;
alter table public.sync_runs        enable row level security;
alter table public.import_batches   enable row level security;
alter table public.bank_rows        enable row level security;
alter table public.broker_links     enable row level security;
alter table public.alerts           enable row level security;
alter table public.audit_log        enable row level security;

create policy bank_connections_sel on public.bank_connections for select to authenticated, claude_reader
  using (owner_user_id = (select private.app_user_id()));
grant select (id, owner_user_id, eb_application_id, key_secret_name, aspsp_name, aspsp_country, valid_until,
              status, last_success_at, last_error_code, created_at)
  on public.bank_connections to authenticated, claude_reader;

create policy bank_accounts_sel on public.bank_accounts for select to authenticated, claude_reader
  using (connection_id in (select private.my_connection_ids()));
create policy bank_accounts_upd on public.bank_accounts for update to authenticated
  using (connection_id in (select private.my_connection_ids()))
  with check (connection_id in (select private.my_connection_ids()));
grant select on public.bank_accounts to authenticated, claude_reader;
grant update (account_id) on public.bank_accounts to authenticated;

create policy sync_runs_sel on public.sync_runs for select to authenticated, claude_reader
  using (connection_id in (select private.my_connection_ids())
         or (connection_id is null and triggered_by = (select private.app_user_id())));
grant select on public.sync_runs to authenticated, claude_reader;

create policy import_batches_sel on public.import_batches for select to authenticated, claude_reader
  using (budget_id in (select private.my_budget_ids()));
grant select on public.import_batches to authenticated, claude_reader;

create policy bank_rows_sel on public.bank_rows for select to authenticated, claude_reader
  using (bank_account_id in (select private.my_bank_account_ids())
         or import_batch_id in (select private.my_import_batch_ids()));
grant select on public.bank_rows to authenticated, claude_reader;

create policy broker_links_sel on public.broker_links for select to authenticated, claude_reader
  using (owner_user_id = (select private.app_user_id()));
grant select on public.broker_links to authenticated, claude_reader;

create policy alerts_sel on public.alerts for select to authenticated, claude_reader
  using (user_id = (select private.app_user_id()));
create policy alerts_upd on public.alerts for update to authenticated
  using (user_id = (select private.app_user_id())) with check (user_id = (select private.app_user_id()));
grant select on public.alerts to authenticated, claude_reader;
grant update (resolved_at) on public.alerts to authenticated;

create policy audit_log_sel on public.audit_log for select to authenticated, claude_reader
  using (budget_id in (select private.my_budget_ids()));
grant select on public.audit_log to authenticated, claude_reader;
