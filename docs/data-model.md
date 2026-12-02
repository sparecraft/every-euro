# Data model

Postgres schema for an Every Euro Supabase project (Postgres 17). Status: **v2, 2026-10-21**,
after three independent reviews (SQL correctness tested in a local Postgres, cross-document
consistency, builder and security). Column lists are the intent; M1a turns them into
migrations and may rename within reason. budget-rules.md defines every number; this file
defines where the inputs live and who may read or write them.

## 1. Decisions

1. **The engine is SQL**, in `budget_months()` and `category_months()`, so the app, both
   Claude Codes and the tests read one implementation. No recursion is needed: the rollover
   `available(m) = max(0, available(m−1)) + x(m)` has the closed form "running sum minus its
   running minimum", so two window passes compute every category and month. A reviewer's
   sketch reproduced the rules' examples to the cent in about 0.25 s on 50k transactions,
   100 categories and 60 months. The functions are `security definer` with one membership
   check up front, so their plans never run under row-level security, and they take
   `p_today date` (rules §0). Tests run the 45 examples in PGlite without Docker.
2. **Money is `bigint` cents, rates `bigint` micro-units, months `date` first-of-month.**
   Rounding uses `numeric`, never `float8` (`round()` on float is half-even).
3. **Every budget-scoped row carries `budget_id`, enforced by composite foreign keys**
   `(id, budget_id)` from accounts, categories, groups and payees, so a row can't mix
   budgets. `budget_id` is never updatable by app roles.
4. **Transfers have a parent row** (`transfers`: budget and date) referenced by both sides
   through a composite key, so same budget and same date are foreign-key facts and re-dating
   the parent cascades. Deferred constraint triggers check "exactly two live sides, amounts
   net to zero, different accounts" at commit; splits use the same shape (lines sum to the
   parent). Consequence: a transfer or split is saved in one request (an RPC: save_transfer,
   save_split), and "delete a transfer" soft-deletes both sides in one statement.
5. **Three identity columns for imports**, all plain unique constraints per account
   (PostgREST upserts can't target partial indexes): `bank_reference` for booked bank rows,
   `source_id` for YNAB and CSV ids, `pending_key` for pending rows. A bank row claiming a
   migrated or CSV row sets `bank_reference` and keeps `source_id`.
6. **Access is by budget membership through one policy shape**:
   `budget_id in (select private.my_budget_ids())`, which Postgres evaluates once per
   statement (a per-row `is_member()` call was measured at 10–30× slower). App users come
   through PostgREST as `authenticated`; each person's Claude Code logs in as its own role
   (`claude_m1` … `claude_m4`, one per household slot, decision 13) inheriting from the group
   `claude_reader`. Identity:
   for `claude_%` session users the helper maps `session_user` to a profile and **ignores
   the JWT setting**, because a raw SQL session can set `request.jwt.claims` and would
   otherwise impersonate anyone. Helpers live in schema `private` (not exposed by
   PostgREST), are `security definer` with `search_path = ''` and schema-qualified names
   (a temp table named `budget_members` shadowed the real one in testing otherwise). Views
   are `security_invoker`. Row-level security is enabled, **not forced** (forced RLS makes
   the helper recurse). `postgres` owns everything, as Supabase assumes.
7. **Supabase's default privileges are revoked in the first migration.** They grant `anon`
   and `authenticated` everything on new tables and let PUBLIC execute every new function.
   After the revoke, grants are explicit and column-level for updates; no app role may
   delete rows (soft delete only); `budgets` and `budget_members` are not writable by app
   roles at all, and neither are the register's tables (`transactions`,
   `transaction_lines`, `transfers`): those change only through the writers of decision 8,
   so no PostgREST PATCH can skip the version check or a rule (M1b review). A CI test
   asserts `anon` can execute only `heartbeat()`.
8. **Writers are `security definer` functions** that refuse a null user, check membership of
   every referenced row, write through the ordinary tables so triggers fire, and record the
   actor via `private.actor()`. Claude's set covers categorisation, approval, payees, rules
   and transfer links; the app's adds `assign()`, `save_transfer()`, `save_split()`,
   `import_rows()` and (M1b) the register and account writers of §4. `import_rows()` is
   security definer like the rest and checks the caller's membership of the batch's budget
   itself.
9. **Audit stores diffs, not rows**: changed keys only on update, with `budget_id`, a jsonb
   row key (assignments have a composite key) and the transaction id so "move money" shows
   as one event. Readable by budget members under RLS. Bulk loads set `app.skip_audit` and
   write one summary row. Pruned after 24 months.
10. **Concurrency is optimistic**: `version` on `assignments` and `transactions`, an RPC that
    raises SQLSTATE `EE409` on a stale version, Realtime on `assignments`, `transactions`,
    `transaction_lines`, `sync_runs` and `alerts` (all under RLS, `replica identity full`) to
    refresh the other members' screens; from 2026-10-23 also `scheduled_transactions`, which the
    app hears on a channel of its own (§4 "Scheduled transactions").
11. **Secrets never touch tables.** Rows reference Edge Function secrets by name. The
    hosting (`instance.json`, the Worker) holds only public values (URL and publishable key).
12. **Staging lives in the production database** as budgets with `is_staging = true`; the
    migration script loads and deletes them by id and refuses to reload a budget that holds
    bank or CSV rows.
13. **Household member slots.** An instance serves one household of one to four people.
    `profiles.member_slot` (1–4, unique) is a person's place in it and names what is theirs
    outside the database: the agent role `claude_m<N>`, the Enable Banking key secret
    `EB_PRIVATE_KEY_<N>_B64` and the Trading 212 secrets `T212_<N>_KEY` / `T212_<N>_SECRET`.
    `scripts/setup.ts bootstrap` sets it from `setup.local.json` (as `postgres`); members and
    agents read it, nobody in the app writes it. A member with a slot may add a bank connection
    or a Trading 212 link only with their own slot's names (RLS); a login made before slots
    (no slot) may use any of the four, and the key-owner triggers still refuse a name another
    person uses. All four agent roles exist on every instance; a slot nobody uses has a role
    with no password, which nobody can log in as (migration 20261201100000).

## 2. Schema

```sql
-- Roles (M0/M1a; Claude roles stay nologin until M5)
create role claude_reader nologin;
create role claude_m1 login inherit nosuperuser nocreaterole nocreatedb connection limit 6 in role claude_reader;
create role claude_m2 login inherit nosuperuser nocreaterole nocreatedb connection limit 6 in role claude_reader;
create role claude_m3 login inherit nosuperuser nocreaterole nocreatedb connection limit 6 in role claude_reader;
create role claude_m4 login inherit nosuperuser nocreaterole nocreatedb connection limit 6 in role claude_reader;
-- one per household slot (decision 13); each also gets the 30 s / 60 s timeouts below, since
-- role settings are not inherited; no password until scripts/claude-role-password.sh
-- 6, not 2 (migration 20261025110000): two MCP servers per person, each a pool that opens 1–2 connections as it starts
-- inherit, not noinherit: policies and grants are written `to claude_reader` and must apply without `set role`
alter role claude_reader set statement_timeout = '30s';
alter role claude_reader set idle_in_transaction_session_timeout = '60s';
create schema private;                      -- helpers; never in PostgREST's exposed schemas
revoke all on schema private from public;
grant usage on schema private to authenticated, claude_reader;

-- Default privileges (first migration, as postgres), then explicit grants only
alter default privileges for role postgres in schema public revoke all on tables    from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on sequences from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on functions from anon, authenticated;
alter default privileges for role postgres revoke execute on functions from public;  -- the PUBLIC execute default is global, not per schema (M0 found the per-schema form does nothing)

-- Enumerations
create type account_kind      as enum ('checking','savings','cash','investment','loan','other_asset','other_liability');
create type cleared_state     as enum ('uncleared','cleared','reconciled');
create type transaction_kind  as enum ('normal','starting_balance','reconciliation_adjustment','balance_adjustment','fx_adjustment');
create type import_source     as enum ('enable_banking','csv','ynab','manual','broker_api');  -- 2026-10-23 adds 'scheduled'
create type bank_status       as enum ('pending','booked');
create type target_type       as enum ('spending_monthly','spending_weekly','spending_by_date','balance','balance_by_date');
create type target_mode       as enum ('set_aside','refill');
create type target_repeat     as enum ('yearly','once');
create type match_kind        as enum ('exact','prefix','regex');
create type connection_status as enum ('pending','active','expiring','needs_reconsent','error');  -- M3c adds 'revoked'
create type run_status        as enum ('running','ok','partial','error');
create type schedule_frequency as enum ('once','weekly','every_2_weeks','every_4_weeks','monthly','every_2_months',
                                        'every_3_months','every_6_months','yearly');  -- 2026-10-23, §4 "Scheduled transactions"

-- People and budgets
create table profiles (
  user_id      uuid primary key references auth.users on delete cascade,
  display_name text not null,
  claude_role  name unique check (claude_role ~ '^claude_[a-z0-9_]+$'),
  member_slot  smallint unique check (member_slot between 1 and 4),  -- decision 13; set by the setup CLI
  created_at   timestamptz not null default now()
);  -- authenticated may update display_name only; a trigger on auth.users creates the row
create table budgets (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  currency    char(3) not null default 'EUR',
  first_month date,
  is_staging  boolean not null default false,
  created_at  timestamptz not null default now()
);  -- 2026-10-24: auto_approve_from_history boolean not null default true (bank-sync.md §6 "Categories from history")
create table budget_members (
  budget_id uuid references budgets on delete cascade,
  user_id   uuid references profiles on delete cascade,
  primary key (budget_id, user_id)
);  -- written only by the owner's bootstrap (scripts/setup.ts bootstrap); no app-role grants

-- Categories and accounts (each gets unique (id, budget_id) for composite FKs)
create table category_groups (
  id uuid primary key default gen_random_uuid(),
  budget_id uuid not null references budgets,
  name text not null, sort_order int not null default 0,
  hidden boolean not null default false, deleted_at timestamptz,
  unique (id, budget_id)
);
create table categories (
  id uuid primary key default gen_random_uuid(),
  budget_id uuid not null references budgets,
  group_id uuid, name text not null,
  is_inflow boolean not null default false,
  hidden boolean not null default false, sort_order int not null default 0,
  note text, deleted_at timestamptz,
  unique (id, budget_id),
  foreign key (group_id, budget_id) references category_groups (id, budget_id)
);
create unique index categories_one_inflow on categories (budget_id) where is_inflow;
create table accounts (
  id uuid primary key default gen_random_uuid(),
  budget_id uuid not null references budgets,
  name text not null, kind account_kind not null,
  on_budget boolean not null,               -- immutable: no update grant, trigger guard
  currency char(3) not null default 'EUR',
  opened_on date not null, closed_at timestamptz, note text, sort_order int not null default 0,
  cutover_on date,                          -- migrated accounts: the YNAB export date; no update grant
  unique (id, budget_id)
);

-- Payees and rules
create table payees (
  id uuid primary key default gen_random_uuid(),
  budget_id uuid not null references budgets,
  name text not null,
  default_category_id uuid,
  consistent_count int not null default 0,
  unique (budget_id, name), unique (id, budget_id),
  foreign key (default_category_id, budget_id) references categories (id, budget_id)
);
create table payee_aliases (
  id uuid primary key default gen_random_uuid(),
  budget_id uuid not null references budgets,
  pattern text not null, match_kind match_kind not null default 'exact',
  priority int not null default 100,          -- lower runs first within a kind
  payee_id uuid not null, category_id uuid,
  auto_approve boolean not null default false,
  hits int not null default 0, created_by text, created_at timestamptz not null default now(),
  unique (budget_id, match_kind, pattern),
  foreign key (payee_id, budget_id) references payees (id, budget_id),
  foreign key (category_id, budget_id) references categories (id, budget_id)
);
-- Payee identity (2026-10-24, migration 20261024100100; bank-sync.md §5 "Payee identity"):
-- payees.key text, the payee_key() of its name (trigger payee_set_key), index (budget_id, key)
-- and a gin_trgm_ops index; transactions.counterparty_key text check (~ '^[0-9a-f]{16}$')
create table payee_keys (                     -- learned aliases: the other side's account, or a text's key
  id uuid primary key default gen_random_uuid(),
  budget_id uuid not null references budgets,
  kind text not null check (kind in ('counterparty', 'name')),
  key text not null,                          -- 16 hex for counterparty, else a payee_key()
  payee_id uuid not null,
  source text not null,                       -- bank | import | match | merge | ynab
  created_by text, created_at timestamptz not null default now(), last_seen_at timestamptz,
  unique (budget_id, kind, key),
  foreign key (payee_id, budget_id) references payees (id, budget_id)   -- merge_payees moves them
);
create table payee_merges (                   -- look-alike pairs: open (on v_review) or apart
  id uuid primary key default gen_random_uuid(),
  budget_id uuid not null references budgets,
  payee_id uuid not null, into_payee_id uuid not null,   -- the one that would go, the one it joins
  similarity numeric(4,3) not null,
  status text not null default 'open' check (status in ('open', 'apart')),
  created_by text, created_at timestamptz not null default now(), decided_by text, decided_at timestamptz,
  check (payee_id <> into_payee_id),
  foreign key (payee_id, budget_id) references payees (id, budget_id) on delete cascade,
  foreign key (into_payee_id, budget_id) references payees (id, budget_id) on delete cascade
);
create unique index payee_merges_pair on payee_merges
  (budget_id, least(payee_id, into_payee_id), greatest(payee_id, into_payee_id));
-- Categories from history (2026-10-24, migration 20261024110000; bank-sync.md §6 "Categories
-- from history"): index transactions (payee_id, date desc) where deleted_at is null
create table mcc_categories (                 -- merchant category code → a category name (47 rows)
  mcc text primary key check (mcc ~ '^[0-9]{4}$'),
  category_name text not null,                -- matched to a budget's category ignoring case, accents, & and punctuation
  note text
);
create table category_corrections (           -- a person's change away from a signal's category
  id uuid primary key default gen_random_uuid(),
  budget_id uuid not null references budgets,
  transaction_id uuid not null unique,        -- one per row: a later change moves it, back to the suggestion removes it
  payee_id uuid,                              -- follows the row's payee (trigger category_correction_payee)
  signal text not null check (signal in ('refund', 'amount_band', 'history', 'mcc')),
  from_category uuid not null, to_category uuid,
  created_by text, at timestamptz not null default now(),
  check (from_category is distinct from to_category),
  foreign key (transaction_id, budget_id) references transactions (id, budget_id) on delete cascade,
  foreign key (payee_id, budget_id) references payees (id, budget_id) on delete set null (payee_id),
  foreign key (from_category, budget_id) references categories (id, budget_id),
  foreign key (to_category, budget_id) references categories (id, budget_id)
);

-- Transfers (parent) and transactions
create table transfers (
  id uuid primary key default gen_random_uuid(),
  budget_id uuid not null references budgets,
  date date not null,
  created_at timestamptz not null default now(),
  unique (id, budget_id, date)
);
create table transactions (
  id uuid primary key default gen_random_uuid(),
  budget_id uuid not null references budgets,
  account_id uuid not null,
  date date not null,                         -- budget date (rules §1); for a transfer = transfers.date
  bank_date date,                             -- the bank's own booking date, used for matching
  payee_id uuid,
  amount bigint not null,                     -- account currency, cents
  amount_budget bigint not null,              -- budget currency, cents
  fx_rate_micro bigint,
  amount_budget_overridden boolean not null default false,
  category_id uuid,                           -- null = Uncategorised, split parent, or on-budget transfer
  transfer_id uuid,
  is_split boolean not null default false,
  cleared cleared_state not null default 'uncleared',
  approved boolean not null default false,
  kind transaction_kind not null default 'normal',
  memo text, bank_memo text, bank_payee_raw text,
  bank_status bank_status, import_source import_source,
  bank_reference text,                        -- eb:<identification_hash>:<entry_reference>
  source_id text,                             -- ynab:<id> | csv:<account>:<date>:<amount>:<payee tag>:<n>
  pending_key text, last_seen_at timestamptz,
  pending_missed_at timestamptz,              -- M3b: last covering fetch that did not list this pending row
  source_ref jsonb,                           -- source extras (YNAB import_id, flag, bank codes)
  import_batch_id uuid, needs_review text,
  version int not null default 1,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (account_id, bank_reference), unique (account_id, source_id), unique (account_id, pending_key),
  check (not (is_split and (category_id is not null or transfer_id is not null))),
  check (kind = 'normal' or (transfer_id is null and not is_split)),
  foreign key (account_id, budget_id) references accounts (id, budget_id),
  foreign key (payee_id, budget_id) references payees (id, budget_id),
  foreign key (category_id, budget_id) references categories (id, budget_id),
  foreign key (transfer_id, budget_id, date) references transfers (id, budget_id, date) on update cascade
);
create index transactions_budget_date on transactions (budget_id, date) where deleted_at is null;
create index transactions_match on transactions (account_id, amount, bank_date) where deleted_at is null;
create index transactions_transfer on transactions (transfer_id) where transfer_id is not null;
create table transaction_lines (
  id uuid primary key default gen_random_uuid(),
  transaction_id uuid not null references transactions on delete cascade,
  budget_id uuid not null references budgets,
  amount bigint not null, amount_budget bigint not null,
  category_id uuid, transfer_id uuid references transfers, memo text,
  sort_order int not null default 0,
  foreign key (category_id, budget_id) references categories (id, budget_id)
);
create index transaction_lines_txn on transaction_lines (transaction_id);

-- Budgeting
create table assignments (
  budget_id uuid not null references budgets,
  category_id uuid not null,
  month date not null check (extract(day from month) = 1),
  amount bigint not null,
  version int not null default 1,
  updated_at timestamptz not null default now(), updated_by text,
  primary key (category_id, month),
  foreign key (category_id, budget_id) references categories (id, budget_id)
);
create table targets (
  category_id uuid primary key,
  budget_id uuid not null references budgets,
  type target_type not null, amount bigint not null check (amount >= 0),
  mode target_mode, weekday smallint check (weekday between 1 and 7),
  due_month date check (due_month is null or extract(day from due_month) = 1),
  repeat target_repeat, created_month date not null,
  linked_account_id uuid,
  updated_at timestamptz not null default now(),
  foreign key (category_id, budget_id) references categories (id, budget_id),
  foreign key (linked_account_id, budget_id) references accounts (id, budget_id),
  check (case type
    when 'spending_monthly' then mode is not null and weekday is null and due_month is null and repeat is null
    when 'spending_weekly'  then mode is not null and weekday is not null and due_month is null and repeat is null
    when 'spending_by_date' then mode is not null and weekday is null and due_month is not null and repeat is not null
    when 'balance'          then mode is null and weekday is null and due_month is null and repeat is null
    when 'balance_by_date'  then mode is null and weekday is null and due_month is not null and repeat is null end)
);
create table target_snoozes (                     -- 2026-10-23: rules §13 "Snooze"
  budget_id uuid not null references budgets,
  category_id uuid not null references targets (category_id) on delete cascade,
  month date not null check (extract(day from month) = 1),
  created_by text, created_at timestamptz not null default now(),
  primary key (budget_id, category_id, month),
  foreign key (category_id, budget_id) references categories (id, budget_id)
);
create table scheduled_transactions (            -- 2026-10-23: §4 "Scheduled transactions"
  id uuid primary key default gen_random_uuid(),
  budget_id uuid not null references budgets,
  account_id uuid not null,
  payee_id uuid,
  transfer_account_id uuid,                   -- a scheduled transfer: the other account (then no payee)
  category_id uuid,
  amount bigint not null check (amount <> 0), -- signed, the account's currency; a transfer leaves the account when < 0
  transfer_amount bigint check (transfer_amount > 0),   -- what moves in the other account when the currencies differ
  memo text,
  frequency schedule_frequency not null,
  next_date date not null,                    -- the next occurrence
  day_of_month smallint check (day_of_month between 1 and 31),   -- monthly-type frequencies only: the day aimed for
  paused boolean not null default false,
  version int not null default 1,
  created_by text, created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  foreign key (account_id, budget_id) references accounts (id, budget_id),
  foreign key (transfer_account_id, budget_id) references accounts (id, budget_id),
  foreign key (payee_id, budget_id) references payees (id, budget_id),
  foreign key (category_id, budget_id) references categories (id, budget_id),
  check (transfer_account_id is distinct from account_id),
  check (transfer_account_id is null or payee_id is null),
  check (transfer_account_id is not null or transfer_amount is null),
  check ((day_of_month is not null) = (frequency in ('monthly','every_2_months','every_3_months','every_6_months','yearly')))
);
create table fx_rates (
  currency char(3) not null, date date not null, rate_micro bigint not null check (rate_micro > 0),
  primary key (currency, date)
);
create table month_summary_cache (                -- refreshed nightly by plain SQL in pg_cron
  budget_id uuid not null references budgets on delete cascade, month date not null,
  payload jsonb not null, refreshed_at timestamptz not null default now(),
  primary key (budget_id, month)
);

-- Bank sync
create table bank_connections (
  id uuid primary key default gen_random_uuid(),
  owner_user_id uuid not null references profiles,        -- M3c: defaults to the caller
  eb_application_id uuid not null,            -- the owner's Enable Banking application (not a secret)
  key_secret_name text not null,              -- M3c: EB_PRIVATE_KEY_<slot>_B64 (slots 1–4) or EB_SANDBOX_KEY_B64 (check)
  aspsp_name text not null, aspsp_country char(2) not null default 'IE',   -- M3c: name 1–100 chars, country ^[A-Z]{2}$
  session_id text, valid_until timestamptz,
  status connection_status not null default 'pending',
  auth_state text, auth_state_expires_at timestamptz,   -- single-use nonce for the callback
  last_success_at timestamptz, last_error_code text,
  created_at timestamptz not null default now()
);
create table bank_accounts (
  id uuid primary key default gen_random_uuid(),
  connection_id uuid not null references bank_connections on delete cascade,
  identification_hash text not null,
  eb_account_uid text, name text, iban_masked text, currency char(3),
  account_id uuid references accounts,        -- null until mapped; must be in an owner's budget (trigger)
  balance_amount bigint, balance_type text, balance_date date, balance_fetched_at timestamptz,
  last_booked_date date,
  unique (connection_id, identification_hash)
);
create table sync_runs (                          -- every scheduled or triggered job
  id uuid primary key default gen_random_uuid(),
  job text not null,                          -- eb-sync | eb-initial | eb-sync-now | eb-reconsent | fx-rates | broker-balances | alerts-check | heartbeat | scheduled
  connection_id uuid references bank_connections on delete cascade,
  status run_status not null default 'running',
  started_at timestamptz not null default now(), finished_at timestamptz,
  error_code text, error_message text,
  rows_new int default 0, rows_updated int default 0, rows_pending int default 0, rows_held int default 0,
  state jsonb,                                -- remaining accounts and continuation keys for re-invocation
  hop int not null default 0,
  lease_expires_at timestamptz,               -- M3b: the holder's lease ends here (reap_stale_runs)
  triggered_by uuid references profiles,
  check ((job like 'eb-%') = (connection_id is not null))
);
create table import_batches (
  id uuid primary key default gen_random_uuid(),
  budget_id uuid not null references budgets, account_id uuid,
  source import_source not null, file_name text,
  status text not null default 'preview' check (status in ('preview','confirmed','cancelled')),
  row_count int, rows_new int, rows_dup int, rows_held int,
  created_by text, created_at timestamptz not null default now(),
  foreign key (account_id, budget_id) references accounts (id, budget_id)
);
create table bank_rows (                          -- staging: unmapped, future-dated, previews
  id uuid primary key default gen_random_uuid(),
  bank_account_id uuid references bank_accounts on delete cascade,
  import_batch_id uuid references import_batches on delete cascade,
  bank_status bank_status not null,
  booking_date date, value_date date, transaction_date date,
  amount bigint not null, currency char(3) not null,
  payee_raw text, memo text, entry_reference text,
  payload jsonb not null,
  fetched_at timestamptz not null default now(),
  transaction_id uuid references transactions,
  held_reason text,                           -- unmapped | future_date | before_opening | preview | possible_duplicate | dismissed
  check (num_nonnulls(bank_account_id, import_batch_id) = 1)
);
create table broker_links (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references accounts,
  owner_user_id uuid not null references profiles,
  provider text not null,                     -- trading212
  secret_prefix text not null,                -- T212_<slot> → T212_<slot>_KEY, T212_<slot>_SECRET
  last_balance_at timestamptz, last_error_code text
);

-- Operations
create table alerts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references profiles, budget_id uuid references budgets,
  kind text not null check (kind in ('sync_failed','consent_expiring','needs_reconsent','unmapped_bank_account',
       'review_pile','pending_stale','held_rows','over_assigned','history_gap','possible_duplicate')),
  message text not null, dedupe_key text not null,
  created_at timestamptz not null default now(), resolved_at timestamptz
);
create unique index alerts_open on alerts (user_id, dedupe_key) where resolved_at is null;
create table audit_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  xact xid8 not null default pg_current_xact_id(),
  budget_id uuid, actor text not null,
  table_name text not null, row_key jsonb not null,
  action text not null check (action in ('insert','update','delete','bulk')),
  old jsonb, new jsonb
);
create index audit_log_budget on audit_log (budget_id, at desc);
create table heartbeat (at timestamptz not null default now());
```

Triggers (M1a): `set_updated_at`; `bump_version` on transactions and assignments;
`transfer_check` and `line_sum_check` as deferred constraint triggers on both tables (decision
4); `account_on_budget_immutable`; `profiles_from_auth_users`; `bank_account_mapping_check`
(the mapped account's budget must contain the connection owner); `audit` on transactions,
lines, assignments, targets, categories, groups, accounts, payees, aliases, budget_members,
bank_accounts (2026-10-23: and scheduled_transactions, which has `set_updated_at` and
`bump_version` too; 2026-10-24: and payee_keys, payee_merges and category_corrections); `compute_amount_budget` (rules
§12) when `amount_budget_overridden` is false; `payee_set_key` (2026-10-24) keeps `payees.key`.
M1b review: `guard_closed_account` on transactions refuses, for every role, an insert into a
closed account and any change to amount, amount_budget, account, date or deleted_at of its
rows, reading the account `for share` so it serialises with `close_account` (rules §10).
M3c: `bank_connection_key_owner` (before insert, or update of the owner, application id or key
name) refuses, for a signed-in user, a connection whose key name or application id another
person's connection already uses (42501), so one person's key never signs for another's banks.

## 3. Access model

Identity helpers (all `security definer`, `set search_path = ''`, owned by `postgres`,
executable by `authenticated` and `claude_reader` only). A JWT caller is the user its `sub`
claim names. Login is password-only (AGENTS.md decision 5;
migration `20261022100000`), so a password session reads and writes its owner's
budgets, and "sign out everywhere" in settings is the answer to a lost phone or a leaked
password. A JWT without `sub` (anon, the service role) is nobody: every policy and writer
refuses it. Sign-in and password changes are Supabase Auth calls. The Claude roles are
identified by `session_user` and never by the JWT (decision 7).

```sql
create function private.app_user_id() returns uuid language sql stable security definer set search_path = '' as $$
  select case
    when session_user::text like 'claude\_%'
      then (select p.user_id from public.profiles p where p.claude_role = session_user)
    else nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid
  end $$;
create function private.my_budget_ids() returns setof uuid language sql stable security definer set search_path = '' as $$
  select m.budget_id from public.budget_members m where m.user_id = private.app_user_id() $$;
create function private.actor() returns text language sql stable security definer set search_path = '' as $$
  select case
    when session_user::text like 'claude\_%' then 'claude:' || session_user
    when private.app_user_id() is not null then 'user:' || private.app_user_id()
    when nullif(current_setting('request.jwt.claims', true), '') is not null
      then 'service:' || coalesce(nullif(current_setting('app.job', true), ''), 'unknown')
    else 'db:' || session_user end $$;
```

Policies, one shape everywhere, split by command and naming the roles:

```sql
alter table categories enable row level security;
create policy categories_sel on categories for select to authenticated, claude_reader
  using (budget_id in (select private.my_budget_ids()));
create policy categories_ins on categories for insert to authenticated
  with check (budget_id in (select private.my_budget_ids()));
create policy categories_upd on categories for update to authenticated
  using (budget_id in (select private.my_budget_ids())) with check (budget_id in (select private.my_budget_ids()));
-- no delete policy: soft delete only
grant select on categories to authenticated, claude_reader;
grant insert on categories to authenticated;
grant update (group_id, name, hidden, sort_order, note, deleted_at) on categories to authenticated;

-- the register: read by members, written only through the §4 writers (security definer)
create policy transactions_sel on transactions for select to authenticated, claude_reader
  using (budget_id in (select private.my_budget_ids()));
grant select on transactions to authenticated, claude_reader;   -- likewise transaction_lines, transfers
```

Per table: `profiles` (own row plus co-members' rows; update `display_name` only), `budgets`
and `budget_members` (select for members; no writes), category tables, accounts, payees,
aliases, targets (member policies; column-level updates; `accounts.on_budget` and every
`budget_id` excluded from updates), assignments, transactions, lines and transfers (select
for members; written only by the writers, which check versions), `target_snoozes` (select
for members and their Claude roles; written only by `snooze_target`), `scheduled_transactions`
(2026-10-23: select for members and their Claude roles; written only by the §4 "Scheduled
transactions" writers), `payee_keys` and `payee_merges` (2026-10-24: select for members and
their Claude roles; written only by `import_rows()`, the §4 payee writers and `migrate-ynab
aliases` as `postgres`), `category_corrections` (2026-10-24: select for members and their
Claude roles; written only by `set_category()` and `update_transaction()`), `mcc_categories`
(2026-10-24: select for every signed-in user and Claude role, as it holds no budget's data;
written only as `postgres`), `bank_connections`,
`bank_accounts`, `sync_runs`, `broker_links`, `bank_rows` (owner only, or the batch's budget
members for CSV previews), `alerts` (own `user_id`), `audit_log` (select for members; no
writes by any app role), `fx_rates` and `heartbeat` (RLS on with a permissive select so
PostgREST never serves an RLS-off table), `month_summary_cache` (members).

`v_connection_health` is a `security definer` function with an explicit owner-or-member
filter, because its join crosses owner-only tables.

M3c: the owner adds their own connections. `bank_connections` gets an insert policy
(`owner_user_id` = the caller, key name `EB_PRIVATE_KEY_<slot>_B64` for the caller's own slot,
any of the four for a login without one; decision 13) and an
update policy for the owner's connection while it is `pending` (fixing a mistyped application
id before the first consent), with column grants: insert `owner_user_id, eb_application_id,
key_secret_name, aspsp_name, aspsp_country`, update the last four. Session, status, nonce and
dates stay with the service role's `eb_*` functions; there is still no delete grant
(`disconnect_connection`, §4).

M6: the owner links their own Trading 212 account. `broker_links` gets an insert policy
(`owner_user_id` = the caller, defaulted; `provider` `trading212`; `secret_prefix` `T212_<slot>`
for the caller's own slot, any of `T212_1` … `T212_4` without one) with column grants `account_id, owner_user_id, provider, secret_prefix`, a check that
any prefix is `T212_` plus 1–16 capitals or digits (it names Edge Function secrets, so it can
never point at another one), one link per account (unique index), and a trigger: the account is
open, off-budget and in a budget the owner belongs to, and a prefix another person's link uses
is theirs. Removal is `delete_broker_link` (§4); `last_balance_at` and `last_error_code` stay with
the service role.

Claude roles connect over the **session-mode pooler** (port 5432) as
`claude_m<slot>.<project-ref>` with `sslmode=verify-full`. Password: 32 random bytes,
installed as a pre-computed SCRAM verifier so the plaintext never goes through the dashboard
editor; connection string in each person's user-level Claude config, never in the repo.
The Postgres MCP server's "restricted" mode wraps calls in read-only transactions, which
blocks the write functions, so M5 either runs it unrestricted with the grants as the only
guard or configures two servers (read-only, and writes). `cron` and `net` schemas get no
grants to any app role.

**As built (M5).** Migration `20261022080000` first checks the grants (it stops naming any
difference): both login roles hold nothing directly and inherit exactly `claude_reader`'s
select on every table and view a member reads (not `heartbeat`; `bank_connections` without
`session_id`, `auth_state`, `auth_state_expires_at`), execute on the eight Claude writers of §4,
the engine and its wrappers, the read functions (`rules_health`, `sync_health`,
`v_connection_health`, `transfer_candidates`, `fx_transfer_candidates`, `normalise_payee`) and
the policy helpers, no write privilege anywhere, no CREATE on `public` or `private` (it also
revokes CREATE on `public` from PUBLIC), membership of `claude_reader` only, no superuser,
createrole, createdb, replication or bypassrls; usage on `auth`, `vault`, `cron`, `net` or
`storage` is a warning. Then it turns on LOGIN with `connection limit 2` (6 since migration 20261025110000: each
of the two MCP servers is a connection pool that opens one or two as it starts), no VALID UNTIL and no
password: `scripts/claude-role-password.sh` stores a 32-byte password in the person's keychain
and prints the SCRAM verifier's `alter role` line for the instance owner to run (SETUP.md
"Add-on 3"). Each person runs two crystaldba/postgres-mcp servers (`docs/db-guide.md` §8): `every-euro`
(restricted) for analysis and `every-euro-write` (unrestricted, Claude Code asks before each
call, `.claude/settings.json`) for function calls and the writers; the connection string without
the password is in `~/.claude.json`, the password comes from the keychain at start.

**2026-10-25: Claude restructures categories.** Migration `20261025100000` grants
`claude_reader` execute on the six category writers of §4 (`add_category_group`, `add_category`,
`update_category_group`, `delete_category_group`, `update_category`, `delete_category`), so both
login roles have them through membership, in their person's budgets and Household only: the
same rights the person has on the budget screen. The tables stay unwritable for every Claude
role. The migration then checks the whole set again as `20261022080000` did (the functions
each role executes, no write privilege, no grant held by a login role directly) and stops
naming any difference.

Privacy outcome: member 1's agent sees member 1's budgets and the shared ones; member 2's sees
member 2's and the shared ones; a slot with no member sees nothing. The developer path is outside
this: whoever holds the `postgres` password, the dashboard or a dump sees everything, and that is
the instance owner (whoever owns the Supabase project). A member's consent to another member's
analysis of their budget is implemented, if they want it, by adding that member to their
budget's `memberSlots` in `setup.local.json` and re-running the bootstrap.

## 4. Write functions

All `security definer`, `set search_path = ''`, `revoke execute from public`, explicit
grants. Each starts with `if private.app_user_id() is null then raise` and checks that every
referenced row belongs to a budget the caller is a member of.

| Function | Who | Effect |
|---|---|---|
| `set_category(p_row uuid, p_category uuid)` | Claude, app | categorise a transaction or line; null clears; never on off-budget rows |
| `set_payee(p_txn uuid, p_name text)` | Claude, app | rename, creating the payee if new |
| `set_memo(p_txn uuid, p_memo text)` | Claude, app | |
| `approve(p_ids uuid[])` | Claude, app | accepts rows as they are: a person's approval clears `needs_review`, Claude's clears only `transfer_ambiguous` (a reverted or changed bank row waits for a person); a newly approved categorised row teaches its payee's default (bank-sync §6; never Inflow, transfers, splits or off-budget rows) |
| `add_payee_alias(p_budget uuid, p_pattern text, p_kind match_kind, p_payee text, p_category uuid, p_auto_approve bool)` | Claude, app | a rule |
| `link_transfer(p_a uuid, p_b uuid)` / `unlink_transfer(p_transfer uuid)` | Claude, app | one budget only; creates/removes the parent; re-dates per rules §5; linking clears `transfer_ambiguous`. `unlink_transfer` keeps both sides as they are (Claude's way to end a transfer; a side only the transfer made is left for the person to delete in the app) |
| `transfer_candidates(p_txn uuid)` | Claude, app | read only: the bank-sync §7 candidates for a row (the review screen's "pick the transfer partner") |
| `transfer_partners(p_txn uuid, p_amount bigint default null, p_date date default null)` | Claude, app (2026-10-25) | read only: the rows the payee field's "Transfer to/from" offers to link (bank-sync §7 "Transfers in the payee field"): live plain rows in the budget's other open accounts of the same currency, the opposite amount, `bank_date` (else `date`) within ±4 days of the row's, not in a transfer, booked, pending or typed by hand; with account, payee, the bank's text, category, `pending` and `from_bank`; closest date first. `p_amount` and `p_date` stand in for the row's own while the edit form changes them |
| `set_transfer(p_txn, p_version, p_account, p_partner, p_category, p_other_amount)` | app (2026-10-25) | makes a plain row (or a transfer side, which is first ended as `undo_transfer` ends it) a transfer with `p_account`: linked to `p_partner` (a row `transfer_partners` or `fx_transfer_candidates` lists; dated as `link_transfer` dates it) or, with none, a new other side there (typed by hand, uncleared, the opposite amount; `p_other_amount` required across currencies); `p_category` goes on the on-budget side of an on/off-budget transfer and must be null otherwise; the row and a linked partner become approved; `EE409` on a stale version; returns `{transfer_id, partner_id, created, version}` |
| `undo_transfer(p_txn uuid, p_version int)` | app (2026-10-25) | ends the row's transfer (rules §5 "Ending a transfer"): the row stays as a plain row, the other side is deleted when only the transfer made it (not from the bank feed or a CSV, booked or pending, no CSV id, not a YNAB row with an import id, not reconciled) and otherwise stays as a plain row; a side with a "(dated …)" note gets that date back, others keep theirs; refused when a split line is in the transfer or the other side's account is closed; `EE409` on a stale version; returns `{version, date, partner_id, partner_deleted}` |
| `normalise_payee(p_raw text)` | Claude, app | read only, immutable: the clean payee name of bank-sync §5 |
| `apply_rules(p_budget uuid)` | Claude, app | re-run bank-sync §5–§6 over unapproved imported rows: an alias sets payee, category and approval; otherwise an uncategorised row takes the payee's learned default; returns rows changed |
| `assign(p_category uuid, p_month date, p_amount bigint, p_version int)` | app | upsert; SQLSTATE `EE409` on stale version |
| `save_transfer(...)`, `save_split(...)` | app | atomic edits (decision 4). `save_transfer`'s `p_client_id` (2026-10-23, optional) names a new transfer as `add_transaction`'s names a row; an edit ignores it. `save_split` (2026-10-26) ends the transfer of a line it removes, turns into a category line or moves to another account as `undo_transfer` does (rules §6, Example 52), refused while that other side is in a closed account, and returns `{id, ended: [{partner_id, account_id, account_name, partner_deleted}]}` |
| `add_transaction(p_account, p_date, p_amount, p_payee, p_category, p_memo, p_cleared, p_approved, p_amount_budget, p_client_id)` | app | a plain row by hand; transfers and splits use their own writers. `p_client_id` (2026-10-23, optional): the new row's id, generated by the app when the form opens; a call whose id is already a row of the caller's budgets returns that id and changes nothing (an offline add sent again, below), one of another budget is refused (23505) |
| `update_transaction(p_txn, p_version, p_account, p_date, p_amount, p_payee, p_category, p_memo, p_cleared, p_approved, p_amount_budget)` | app | the whole editable state; `EE409` on a stale version; a transfer side's account, date and amount stay (save_transfer), a split's account, date and amount stay (save_split, which reallocates the lines); an override survives a date change and is dropped when the account or amount changes |
| `delete_transaction(p_txn uuid, p_version int)` | app | soft delete with the version check; both sides of a transfer; a split's transfer-line partners. Since 2026-10-25 a partner the bank or a CSV import confirmed is not deleted with it: it stays as a plain row (rules §5 "Ending a transfer") |
| `open_account(p_budget, p_name, p_kind, p_on_budget, p_opened_on, p_balance, p_currency)` | app | the account and its starting balance row (rules §7) |
| `reconcile_account(p_account uuid, p_bank_balance bigint, p_as_of date)` | app | rules §8: adjustment for the difference, cleared rows through `p_as_of` become reconciled; the account and the summed rows are locked first |
| `set_offbudget_balance(p_account uuid, p_balance bigint, p_as_of date)` | app | rules §9: the difference as an adjustment with no category |
| `close_account(p_account uuid, p_as_of date)` | app | rules §10, §12: refused unless the native balance is zero; writes the FX Adjustment for a budget-currency remainder, then closes |
| `import_rows(p_batch uuid, p_rows jsonb, p_commit bool)` | app, Edge Functions (service role with `app.job`) | the pipeline of bank-sync.md §4–§7; security definer, checking the caller's membership of the batch's budget. `p_rows` is the rows, or `{today, account_id, file_name, source, rows}`; an unknown `p_batch` is created for `account_id` on commit (the app's CSV upload). `p_commit = false` runs the same work in a rolled-back savepoint and returns the counts and held rows; both also return `duplicate_lines`, the file's lines already in the register (duplicate and matched), which the app's preview marks; Claude never imports |
| `clear_must_change_password()` | app | clears the caller's own first-login flag (`auth.users` app metadata, set by the bootstrap) after the app saved a new password; the app then refreshes its session |
| `map_bank_account(p_bank_account uuid, p_account uuid)` | app (M3a) | the connection's owner links one of its bank accounts to an account of the same currency in a budget they belong to (not closed, one feed per account), resolves the `unmapped_bank_account` alert and imports the first 500 waiting rows through `import_rows()`; a row that cannot import yet keeps waiting and the link stays |
| `apply_held_rows(p_connection uuid, p_limit int default 500)` | app (M3a) | the owner: up to `p_limit` waiting rows per linked bank account of the connection, booked oldest first and pending last; returns per-account results and `remaining` |
| `bank_account_summary(p_bank_account uuid)` | app (M3a) | read only, the owner: waiting rows, their dates and sums, the bank balance, and the opening balance and date to offer a new account (bank-sync.md §3 step 4) |
| `eb_auth_begin`, `eb_claim_state`, `eb_note_error`, `eb_store_session`, `eb_run_resume`, `eb_run_checkpoint`, `eb_store_balance`, `eb_import_rows`, `eb_run_finish` | service role only (M3a) | the Edge Functions' steps (bank-sync.md §3 "As built (M3a)"): nonce, claim, session and accounts, the run's compare-and-set takeover, checkpoints and hops, balances, a page into `import_rows()` or held (unmapped, or refused by `import_rows()`), the outcome; the worker's writes take the run's lease (`p_lease`); each sets `app.job` for the audit actor |
| `dismiss_pending(p_txn uuid, p_version int)` | app (M3b) | a pending row, not in a transfer or split, soft-deleted as reverted from the review list (`source_ref.reverted`); `EE409` on a stale version; refreshes the `pending_stale` alert. Since 2026-10-26 any pending row, stale or not; a pending row that was typed or scheduled (`source_ref.matched`) gets its own state back as `unmatch_transaction()` gives it and only the bank's part is removed |
| `resolve_possible_match(p_txn uuid, p_same bool, p_version int)` | app (2026-10-26) | a member answers a bank or CSV row's `possible_match` (bank-sync.md §4 "Rows the app wrote meet the bank's"): the same payment (the typed or scheduled row in `source_ref.match_of` takes the bank row's amount, date, status, keys and bank fields and keeps its payee, category, memo and approval; the bank row is soft-deleted with `source_ref.joined_into`; refused when that row is gone, reconciled or met another bank row, and in a closed account) or a separate one (the flag clears and the typed row keeps the bank row's keys in `source_ref.kept_apart`); `EE409` on a stale version; returns `{id, version}` of the row that stays |
| `unmatch_transaction(p_txn uuid, p_version int)` | app (2026-10-26) | "Not the same payment" on a row a bank or CSV row joined (`source_ref.matched`), not reconciled, not in a closed account: the row gets its amount, date and cleared state back and keeps the bank's keys apart (`source_ref.kept_apart`); a new unapproved row takes the bank's part (the amount the bank sent), with the payee and category the rules give it; returns `{id, version, new_id}` |
| `resolve_possible_duplicate(p_txn uuid, p_same bool)` | app (M3b) | a member answers a PTSB `possible_duplicate` (bank-sync.md §4 "As built (M3b)"): the same payment (the waiting references then map to `p_txn`) or a separate one (imported as new past the check); clears the flag and refreshes the alert |
| `sync_health(p_budget uuid)` | Claude, app (M3b) | read only, the budget's members: (account, date, amount) groups with more than one live row and rows that more than one `eb:` reference points to, at most 100 each, with counts (the M3b acceptance query; the Connections page shows the counts) |
| `reap_stale_runs()`, `run_alerts_check(p_today date)`, `eb_sync_begin(p_today date)`, `eb_sync_now_begin(p_connection, p_user, p_psu, p_today)` | service role only (M3b) | bank-sync.md §8–§9 "As built (M3b)": end runs whose lease ended over 10 minutes ago; the consent lifecycle and every alert kind; create the routine runs; create a Sync now run or say why not. `eb_import_rows` gains `p_fetch {window_from, booked_through}` |
| `disconnect_connection(p_connection uuid)` | app (M3c) | the owner ends a connection that has no bank session (never connected): one that never had a session or bank account is deleted, otherwise it becomes `revoked` (below); refuses one with a session (55000), which goes through `eb-disconnect` |
| `eb_disconnect_begin(p_connection, p_user)`, `eb_disconnect_finish(p_connection, p_user)` | service role only (M3c) | `eb-disconnect`'s steps (bank-sync.md §9 "As built (M3c)"): the owner's session to close at the bank, then the connection `revoked` (session and nonce cleared, `valid_until` = now at the latest), its running runs ended as `disconnected`, its alerts and its feeds' alerts resolved; bank accounts, mappings, waiting rows and transactions stay |
| `eb_store_session(…, p_today date)` | service role only (M3c change) | a callback for a connection that had a session or bank accounts is a renewal: job `eb-reconsent`, known feeds fetch from today − 89 days, new or never-fetched feeds the full history, `consent_expiring`/`needs_reconsent` resolved, `history_gap` when the old `valid_until` is more than 89 days back (bank-sync.md §9 "As built (M3c)") |
| `delete_payee_alias(p_alias uuid)` | app (M4) | removes one rule of the caller's budgets (no app role has a delete grant on `payee_aliases`; the audit trigger keeps the row); rows it renamed stay as they are. Editing a rule's priority, category and auto-approval stays a column-granted update (§3) |
| `clear_review_flag(p_txn uuid, p_flag text)` | app (M4) | a person sets a review flag aside without approving: `transfer_ambiguous` ("Not a transfer"), `bank_reverted` or `bank_amount_changed`; `p_flag` is the flag read (`EE409` when the row has another, 0 when already clear, 1 cleared); `possible_duplicate` is refused (`resolve_possible_duplicate`). Claude's path stays `approve()` |
| `rules_health(p_budget uuid, p_today date default null)` | Claude, app (M4) | read only, the budget's members: for the month of `p_today` (default today in Dublin) `auto_approved` (live rows marked `source_ref.auto_approved` that month) and `imported`, `needs_human` (transactions on `v_review`) with `unapproved`, `uncategorised`, `needs_review`, `pending_stale`, and `payees_without_default`: up to five payees of imported on-budget rows of the last 90 days with no learned default and no rule setting a category (bank-sync.md §12 "As built (M4)") |
| `fx_transfer_candidates(p_txn uuid)` | Claude, app (M4) | read only: the rows a person may pick as the other side of a cross-currency transfer (bank-sync.md §7 "As built (M4)"): other open accounts of the budget in another currency, the opposite way, ±3 days, plain, not pending, closest budget-currency value first, at most 20; linked with `link_transfer` |
| `apply_rules(p_budget uuid)` | Claude, app (M4 change) | as above, and a row it approves gets `source_ref.auto_approved`; an alias's hits count only the rows a run changed; a trigger marks imported rows inserted already approved the same way (bank-sync.md §7 "As built (M4)") |
| `set_target(p_category uuid, p_type target_type, p_amount bigint, p_mode target_mode default null, p_weekday int default null, p_due_month date default null, p_repeat target_repeat default null, p_linked_account uuid default null)` | app (M6) | upsert of the category's one target (budget-rules.md §13): exactly the parameters its type takes (22023 names them), `p_amount` > 0, weekday 1–7, `p_due_month` stored as the month's first day; a `once` or `balance_by_date` due month before the current month is refused unless unchanged; `p_linked_account` only for `spending_monthly`, an open account of the same budget; an insert sets `created_month` to the current month in Dublin, an update keeps it; returns the target with `created` |
| `delete_target(p_category uuid)` | app (M6) | removes the category's target (no app role has a delete grant on `targets`); false when it had none; its snoozes go with it |
| `snooze_target(p_category uuid, p_month date, p_snoozed boolean)` | app (2026-10-23) | budget-rules.md §13 "Snooze": `true` snoozes the category's target for the month of `p_month` (a row in `target_snoozes`, so that month's `underfunded` is 0 and its state `snoozed`), `false` un-snoozes it; snoozing needs a target (22023) and the current month or a later one in Dublin (22023 "has passed"); un-snoozing works for any month; returns whether anything changed; members only (P0002 for another budget's category), audited, not Claude's |
| `merge_payees(p_from uuid, p_into uuid)` | app (2026-10-24) | bank-sync.md §5 "Payee identity": `p_from` becomes `p_into`: its rows (deleted ones too), schedules, rules and learned keys move, its own key stays as a `merge` name key, `p_into` takes its learned default when it has none, its open look-alike pairs move to `p_into` (an `apart` answer wins), and it is deleted; one budget of the caller's (22023 for the same payee twice or two budgets, P0002 otherwise); under the budget's import lock; audited; returns `{payee_id, transactions, scheduled, rules, keys}` |
| `keep_payees_apart(p_a uuid, p_b uuid)` | app (2026-10-24) | records the pair as `apart` in `payee_merges` (from `open` or new), so it leaves `v_review` and is never proposed again; returns 1, or 0 when already apart; same refusals as `merge_payees` |
| `rebuild_payee_keys(p_budget uuid)` | app (2026-10-24) | the backlog: recomputes each payee's `key` from its name and proposes every pair of the budget's payees (not the engine's own) scoring 0.55 or more that has no `payee_merges` row, the one with fewer rows into the one with more; never merges; members only, audited; returns `{budget_id, payees, keys_changed, proposed}` |
| `import_rows(…)` | (2026-10-24 change) | a row may carry `counterparty_key` (16 hex characters, else 22023); a new row's payee is found by bank-sync.md §5 "Payee identity", and `source_ref.payee_match` says how; the key is stored on the row and on a claimed twin |
| `import_rows(…)` | (2026-10-24, categories) | a row may carry `merchant_category_code` (four digits, else 22023; kept as `source_ref.mcc`); a new on-budget row no rule categorised gets bank-sync.md §6 "Categories from history" (refund, amount band, history, learned default, merchant code), approved as its thresholds and `budgets.auto_approve_from_history` say, the signal in `source_ref.rule` with `confidence` and `runner_up`, or `source_ref.suggestions` when history could not decide; the result adds `suggested` (rows categorised by a signal) |
| `apply_rules(p_budget uuid)` | (2026-10-24 change) | the same signals for waiting rows: an uncategorised row takes the suggestion, a categorised one is approved when its history backs it at ≥ 0.9; the learned default's median counts rows without an import batch |
| `import_rows(…)` | (2026-10-26, matching) | bank-sync.md §4 "Rows the app wrote meet the bank's": a pending row keeps its `entry_reference` as `source_ref.pending_ref` and a later fetch with a new amount updates that row (`updated`); a booked row takes its pending row by that reference; a pending row claims a typed or scheduled row of the same amount within 7 days, and step 3 gives such rows 7 days (YNAB and CSV rows keep ±1); the booking of a pending row the bank made meets a typed or scheduled row of the booked amount, and in one batch each booked row reserves the row it would meet; a reconciled row keeps its amount and is flagged; a CSV "reverted" line on a pending row that was typed gives the person's row back; a claim records `source_ref.matched`; a close amount (€2 or 10%) with the same payee inserts the bank row with `needs_review = 'possible_match'` and `source_ref.match_of` (`possible_match`); the result adds `updated` and `possible_match` |
| `set_category(…)`, `update_transaction(…)` | (2026-10-24 change) | a change away from a signal's category records a `category_corrections` row (one per row; going back removes it) and replaces the row's `source_ref.rule` by `source_ref.corrected {signal, from}`; any change drops `source_ref.suggestions` |
| `set_payee(…)`, `update_transaction(…)` | (2026-10-24 change) | a new payee for an imported row takes the learned keys that row carries (its counterparty key, its text's name key) from the old payee, `source` `rename` (bank-sync.md §5 "Renames"); the row's correction follows it |
| `suggest_for_backlog(p_budget uuid)` | app, database owner (2026-10-24) | the rows waiting from before (live, uncategorised, unapproved, plain, on-budget, not a transfer side) get what an import would give them now without a payee rule, oldest first; never a categorised or approved row, never a payee; members from the app (Claude 42501), or `postgres` with no JWT for the one-off run; under the import lock; audited; returns `{budget_id, rows, refund, amount_band, history, learned_default, mcc, approved, suggestions, none}` |
| `quick_assign(p_budget uuid, p_month date, p_mode text, p_category uuid default null, p_today date default null)`, `quick_assign_preview(p_budget uuid, p_month date, p_today date default null)` | app (2026-10-23; `reduce_overfunding` and `p_today` 2026-10-27; down to the target 2026-11-01) | budget-rules.md §17: sets what `p_month` (a first day) assigns from each category's last three months, `p_mode` one of `assigned_last_month`, `spent_last_month`, `average_assigned`, `average_spent`, `reset`, or `reduce_overfunding`, which brings a category down to its target, taking back what it holds beyond it (carry-in included, at most what is available; below zero in `p_today`'s month or an earlier one, never in a later one; migration 20261101100000) with §13's numbers as seen on `p_today` (null, as the app calls it: today in Dublin) (22023 otherwise); for one live category (a hidden one too; never Inflow or a deleted one, 22023; another budget's P0002) or, with no `p_category`, every live category not hidden and not in a hidden group; each category whose amount changes goes through `assign()` with the version read under a lock on the month's rows, so versions, EE409 and the audit are a typed amount's; one transaction, over-assigning allowed; returns `{changed: [{category_id, before, after, version}], total_before, total_after}` over the categories in scope. The preview, read only, is what the app shows first: the month's `rta`, each category's four amounts and the one `reduce_overfunding` would leave it, with its `assigned` and `version`, and per mode for the whole month `changed`, `nonzero`, the totals and `rta_after`: the five modes from history and reset under `modes` (as before 2026-10-27, so an older app lists only modes it knows), `reduce_overfunding` under `target_modes`. Members only, not Claude's |
| `update_account(p_account uuid, p_name text, p_note text, p_opened_on date)` | app (M6) | name (trimmed, 1–100 characters), note (up to 1000) and opening date; null `p_opened_on` keeps it; a date change is refused for a closed account; the date may not be after today nor after the account's earliest live row (22023 names the latest allowed; a trigger on `accounts.opened_on` enforces the same for any writer); returns the account with `held_ready`/`held_ready_from` (rows held `before_opening` that the date now lets in), `held_waiting`/`held_waiting_from` (rows an earlier date would let in) and, 2026-10-24, `cutover_on` and `held_review`/`held_review_from` (a migrated account's rows from before its cutover, which only the review list settles) |
| `apply_account_held_rows(p_account uuid, p_rebase boolean)` | app (M6; 2026-10-24 change) | re-imports the account's `before_opening` rows on or after the later of its opening date and its cutover (never a migrated account's rows from before the cutover), through `import_rows()` in a new batch per source (`file_name` "held before opening"); with `p_rebase` the starting balance row gives up the sum of the new rows dated before it, which it counted (rules §7; its date moves back to the opening date; written if missing, soft-deleted at zero), so today's balance stays; rows on or after it add; returns the counts, the sum, the rebase (with `rows`, the rows it took out) and what still waits (`held_waiting`, `held_review`) |
| `import_rows(…)` | (2026-10-22 change) | bank-sync.md §4 "Migrated history and held rows": steps 2 and 3 claim a split parent by its total (step 2 exact only), which keeps its lines, approval and date; a row of amount 0 is skipped; a row whose key was dismissed (`held_reason = 'dismissed'`) counts as a duplicate; a row with `allow_before_opening` passes step 0; 2026-10-24: step 0 holds rows dated before the later of `opened_on` and `cutover_on` |
| `retry_held_rows(p_account uuid)` | app, database owner (2026-10-22) | the account's `before_opening` rows dated before the later of its opening date and its cutover go through `import_rows()` again (held copies removed first, a new batch per source, `file_name` "held rows retried"): claimed, skipped or held again, never inserted; returns `{account_id, retried, matched, skipped, held}` |
| `resolve_held_row(p_row uuid, p_import boolean)` | app (2026-10-22) | a member answers one `before_opening` row of their budget's review list: false keeps it in `bank_rows` as `dismissed` (its key then counts as a duplicate), true imports it past step 0 in a new batch (claimed if a twin appeared, else a new unapproved row at its date); importing a row dated before the account's earliest starting balance is refused (22023); refreshes the `held_rows` alert; returns `{row_id, dismissed, new, matched, duplicate, held}` |
| `add_category_group(p_budget uuid, p_name text, p_sort_order int default null)` | Claude, app (2026-10-25) | a new group of a member's budget: the name trimmed with its spaces collapsed, 1–100 characters, refused (23505) when a live group of the budget has it in any case; null order puts it after the live groups; returns the id. The app still adds with its insert (§3); Claude has no insert grant, so this is its path |
| `add_category(p_group uuid, p_name text, p_sort_order int default null)` | Claude, app (2026-10-25) | a new spending category in a live group of a member's budget (P0002 for another budget's group, 22023 for a deleted one): the name as above, refused (23505) when a live category of the budget has it in any case, hidden ones included; null order puts it after the group's live ones; never Inflow: Ready to Assign; returns the id |
| `update_category_group(p_group uuid, p_name text default null, p_sort_order int default null, p_hidden boolean default null)` | Claude, app (redesign; Claude 2026-10-25) | rename (trimmed, 1–100 characters), reorder, hide or show a live group; null keeps a field |
| `delete_category_group(p_group uuid, p_move_to uuid default null)` | Claude, app (redesign; Claude 2026-10-25) | soft-deletes a group with no live categories (23514 otherwise); with `p_move_to`, another live group of the budget, its categories move there first (after its own, in order); returns `categories_moved` |
| `update_category(p_category uuid, p_name text default null, p_group uuid default null, p_sort_order int default null, p_hidden boolean default null)` | Claude, app (redesign; Claude 2026-10-25) | rename, move to another live group of the budget, reorder, hide or show a live category; never Inflow: Ready to Assign; null keeps a field |
| `delete_category(p_category uuid, p_move_to uuid default null)` | Claude, app (redesign; Claude 2026-10-25) | budget-rules.md §10: an empty category (no live row or line, no non-zero assignment) is soft-deleted; otherwise `p_move_to` (a live spending category of the budget, not itself) takes every live row and split line and each month's assignment is added to its own, payee defaults and rules follow, the target is removed; 23514 without `p_move_to`; returns the counts. A merge cannot be undone, so Claude proposes it as a table of what moves first (`docs/db-guide.md` §5.1) |
| `delete_broker_link(p_link uuid)` | app (M6) | the owner removes their Trading 212 link (P0002 otherwise); the account's rows stay |
| `broker_begin(p_today date)`, `broker_store_balance(p_run uuid, p_link uuid, p_balance bigint, p_as_of date)`, `broker_note_error(p_run uuid, p_link uuid, p_error_code text)`, `broker_finish(p_run uuid, p_status run_status, p_error_code text)` | service role only (M6) | `broker-balances`' steps (bank-sync.md §10 "As built (M6)"): the run and the open off-budget links; under the account's lock a balance adjustment only when the value moved (rules §9, payee "Trading 212 Balance", `import_source` `broker_api`), `last_balance_at` set and the error cleared; a link's error code; the run's outcome. Each sets `app.job` = `broker-balances` |
| `save_scheduled(p_budget, p_id, p_version, p_account, p_next_date, p_frequency, p_amount, p_payee, p_category, p_memo, p_transfer_account, p_transfer_amount, p_paused, p_day_of_month)` | app (2026-10-23) | insert (`p_id` null) or update (`p_id` with the version read; `EE409` when stale) a schedule of the caller's budget with its whole state: below, "Scheduled transactions"; returns the row |
| `delete_scheduled(p_id uuid)` | app (2026-10-23) | removes a schedule (P0002 for another budget's); the rows it entered stay |
| `enter_scheduled_now(p_id uuid, p_next_date date default null)` | app (2026-10-23) | "Enter now": the next occurrence as a row dated today (Europe/Dublin), then the following occurrence (a `once` schedule ends); `p_next_date` is the occurrence read (`EE409` when it moved on); refused while an account is closed; returns `{transaction_id, transfer_id, date, occurrence, next_date, ended}` |
| `skip_scheduled_once(p_id uuid, p_next_date date default null)` | app (2026-10-23) | "Skip this one": past the next occurrence without a row (a `once` schedule ends); `EE409` as above; returns `{skipped, next_date, ended}` |
| `private.run_scheduled(p_today date)` | pg_cron only (2026-10-23) | the nightly run of "Scheduled transactions" below; no grant to any role |
| `heartbeat()` | `anon` | inserts one row, prunes rows older than 30 days, no-ops if the last row is under a minute old |

Not available to Claude: assignments (beyond what a category merge carries, rules §10), amounts,
dates, accounts, deletes other than a category's or a group's, memberships, schedules.

**Offline adds (2026-10-23).** A row, a split or a transfer added on the phone while the request
cannot reach the server (a fetch that fails, not a refusal) is kept on the phone (IndexedDB) with
the id the form generated, shown in its registers as "Waiting to sync", and sent in the order it
was entered when the connection is back (on `online`, on focus, at launch). Because the id goes
with every attempt (`p_client_id`), an attempt whose answer was lost and the retry after it leave
one row; a split is `add_transaction` then `save_split` (whole list, so repeating it is harmless).
A refusal keeps the row on the phone as "Needs attention" with the database's message until it
is edited and sent again, or discarded. Edits and deletes are never kept: they carry versions.
Until `p_client_id` exists on the server (PostgREST answers PGRST202) the app keeps nothing and
says "You're offline" as before. The rows on the phone are not in the database, so no engine
number counts them until they are sent. For a start without a connection the app also keeps a
small snapshot of what adding a transaction needs (IndexedDB, about 1 MB at most: the budget
list, accounts, categories, groups, payees, the current month's budget and the newest 60 rows
of each register; never reports, the review list, targets, schedules, bank connections or
anything about logins), for the login that loaded it, from the same build, at most two days old,
and deleted at sign-out. Owner's decision, 2026-10-23: the phone is connected nearly all the
time, so the snapshot stays a small chunk. Until 2026-10-23 nothing was kept.

### Scheduled transactions (2026-10-23)

YNAB's scheduled transactions: a row that repeats (rent, salary, a monthly transfer to savings)
or one due on a later day. Migrations `20261023115000` (`import_source` gains `scheduled`),
`20261023120000` (type, table, view, writers, the run), `20261023120100` (bank sync claims a
scheduled row, bank-sync.md §4 step 3), `20261023120200` (`-- pglite: skip`: the cron) and
`20261023120300` (`-- pglite: skip`: the Realtime publication).

- **What a schedule is.** `scheduled_transactions` (§2): an account, a signed amount in its
  currency, a payee or, for a transfer, the other account (`amount` < 0 leaves this account;
  `transfer_amount` is what moves in the other one when the currencies differ, as
  `save_transfer` takes it), a category, a memo, a frequency (`once`, every 1, 2 or 4 weeks,
  every 1, 2, 3 or 6 months, yearly), `next_date` (the next occurrence) and `paused`. A
  category goes where `add_transaction` and `save_transfer` allow one: a plain row of an
  on-budget account, or a transfer between an on-budget and an off-budget account (the
  on-budget side takes it).
- **The month-end rule.** Monthly-type frequencies keep `day_of_month`, the day they aim for:
  the next occurrence is that day of the month that many months on, or that month's last day
  when it is shorter, so the 31st falls on 30 April and 28 (29) February and comes back to the
  31st; a yearly 29 February is 28 February in other years. Weekly-type frequencies add 7, 14
  or 28 days; dates have no time of day, so a DST change moves nothing.
- **Not a transaction until entered.** An upcoming occurrence is not a row: it changes no
  number of the engine (budget-rules.md is unchanged; §15 says so), no balance and no review
  list. The app shows the next 30 days of occurrences greyed at the top of the registers and,
  for the month on screen, a line in the category's detail; it computes them from `next_date`,
  `frequency` and `day_of_month` exactly as `private.schedule_next()` does.
- **The nightly run.** `private.run_scheduled(p_today)` enters every occurrence due on or
  before `p_today` of each schedule that is not paused and whose accounts are open, oldest first
  and one row per occurrence, dated the occurrence (so a missed night is caught up the next):
  approved, uncleared, `import_source = 'scheduled'`, `source_ref.scheduled_id`, the payee,
  category (left off if deleted since) and memo carried; a transfer is a `transfers` parent and
  two sides written as `save_transfer` writes them, so the pricing triggers value it (rules
  §12). Then `next_date` moves on and a `once` schedule ends (its row is deleted; the audit log
  keeps it). A schedule that cannot be entered yet (no FX rate on or before the day) keeps its
  date and is tried again the next run, the others go on; at most 400 occurrences of one
  schedule a run. Running twice for a day enters nothing the second time. One `sync_runs` row
  per run (job `scheduled`, `rows_new` the rows entered, `partial` with `scheduled_failed` when
  a schedule failed). pg_cron runs it at **23:10 and 00:10 UTC** with the Europe/Dublin date
  (`20261023120200`): 23:10 UTC is 00:10 in Dublin in summer time and 00:10 UTC is 00:10 in
  winter, so every night it enters at 00:10 local time and the other run finds nothing new.
  The audit log shows its rows as `db:postgres` with the transaction's `source_ref.scheduled_id`.
- **The writers.** `save_scheduled` takes the whole state, as the form holds it: a new
  schedule, or a changed date, may not be before today (Europe/Dublin), so the run never
  enters a past the person did not ask for; `p_day_of_month` keeps the day aimed for when the
  date is that day or a shorter month's last day, otherwise the date's own day counts.
  Resuming a paused schedule whose date has passed moves it to its first occurrence on or after
  today (occurrences while paused are skipped, as pausing means). `enter_scheduled_now` dates
  its row today, as YNAB's Enter now does, and moves the schedule past the occurrence it
  replaces; `skip_scheduled_once` moves it on without a row. Both take the occurrence the
  person saw, so two phones cannot enter one occurrence twice (`EE409`). All are members only,
  audited, and none is Claude's (it reads the table and `v_scheduled`).
- **Bank sync.** A scheduled row is a row the app wrote before the bank's arrived, like one
  typed by hand: a booked bank row of the same account and amount within ±1 day claims it
  (bank-sync.md §4 step 3) and the row keeps its payee, category, memo and approval. A bank
  that books two or more days after the scheduled date brings a new row, as for a manual one;
  the review list then shows both.
- **The app.** A "Repeat" choice in the add form (none or a frequency) saves the row and a
  schedule from its next occurrence after today; the Scheduled page (`/b/<budget>/scheduled`,
  from More on the phone and the sidebar on a desktop) lists schedules by next date to edit,
  pause or resume, delete, enter now or skip; the registers' Upcoming rows offer Enter now and
  Skip. Realtime: the run's rows are `transactions`, which the budget's channel carries; the
  other phone's schedule edits come on a channel of their own (`scheduled:<budget>`), so a
  database without the table never disturbs the budget's channel.

## 5. Engine functions and views

- `budget_months(p_budget uuid, p_from date, p_to date, p_today date)` → per month:
  `income`, `assigned_total`, `activity_total`, `overspent`, `l`, `a`, `f`, `rta`,
  `over_assigned_months date[]`.
- `category_months(p_budget uuid, p_from date, p_to date, p_today date)` → per category per
  month: `carry_in`, `assigned`, `activity`, `available`, `needed`, `underfunded`,
  `progress`, `state` (funded, underfunded, overdue, complete, on_track, or snoozed: a month
  in `target_snoozes`, which asks for nothing, so `underfunded` is 0; 2026-10-23). In a month
  after `p_today`'s, a monthly or weekly refill target counts no carry-in (`funded` 0), so it
  asks for its whole amount (budget-rules.md §13 Future months; 2026-10-27).
- `account_balances(p_budget uuid, p_as_of date)` → `balance_native`, `balance_budget`,
  `cleared_balance`, `working_balance`.
- Thin `authenticated` wrappers default `p_today` to `(now() at time zone 'Europe/Dublin')::date`;
  the engine itself never reads the clock.

Implementation notes (M1a): `v_budget_lines` is the union of non-split transactions and split
lines with the transfer partner found by a window over `transfer_id`, never a self-join (under
RLS the planner mis-estimated that join by three orders of magnitude). Category rollover by
the Lindley closed form; `spending_by_date` cycles as a partition key; rounding on
`numeric`. If it ever gets slow, a trigger-maintained `category_month_totals` table removes
the scan.

Views (all `with (security_invoker = true)`, every one carrying `budget_id` and
`budget_name`, documented with `comment on`): `v_budget_lines`, `v_transactions` (register
with names, split lines nested as json; the first thing Claude should query, always with a
filter and a `limit`), `v_uncategorised`, `v_unapproved`, `v_review` (everything bank-sync.md
§11 lists), `v_month_summary` (cache-backed, 13 months back and 2 ahead), `v_category_trends`,
`v_payee_monthly`, `v_net_worth`, `v_audit`, from M5 `v_contributions`, and from 2026-10-23
`v_net_worth_monthly` and `v_scheduled` (schedules with their account, payee, transfer account
and category names, §4 "Scheduled transactions"). **`docs/db-guide.md`
(M5) exists**: how Claude queries (filters, limits, cents, placeholders, which MCP server), every
table, view and function with one line of semantics and three example questions, the write
path, and each person's MCP setup; the project skills in `.claude/skills/` build on it, and CI
runs every SQL block of both as `claude_m1` (`engine/tests/claude-docs.test.ts`).

The app's registers read `v_transactions` the same way: one account's newest 200 rows, or the
combined register (`/b/<budget>/accounts/all?scope=cash|tracking`, 2026-10-22) with
`account_id in (…)` the scope's open accounts, newest first, 100 rows at a time.

M5 (migration `20261022080000`): `v_transactions` appends `source_ref` and `auto_approved`
(approved by a payee rule, from `source_ref.auto_approved`, rather than by a person).
`v_contributions(budget_id, budget_name, month, payee_id, payee_name, transactions, total,
first_date, last_date)`: rows and split lines categorised Inflow: Ready to Assign, kind
`normal` (starting balances and adjustments excluded), per month and payee; in Household the two
people's contributions (budget-rules.md Example 26), so "did both contributions arrive this
month?" is one query. Every public table, view and function carries a `comment on`; the
privileges test fails on one without. M1c appended columns to `v_review` for the review
screen: `account_id`, `category_id`, `category_name` (the suggested category), `approved`,
`version`, `on_budget`, `transfer_id` and `rule` (why: `rule "<pattern>"` or `learned from <n>
approvals`, kept in `transactions.source_ref.rule`). M3b: `v_review`'s `pending_stale` item for an Enable Banking row is `pending_missed_at` at least 7 days after `last_seen_at` (bank-sync.md §4 "As built (M3b)"); a CSV row keeps the M1c rule.
2026-10-24 (migration `20261024100300`): `v_review` appends `payee_id` (the row's payee),
`other_payee_id` and `similarity`, and lists each open `payee_merges` pair as item `payee_merge`
(no `transaction_id`; `ref_id` the pair, `date` the proposal's day, `payee_name` the payee that
would go, `detail` the one it would join; bank-sync.md §12 "Look-alike payees").
2026-10-24 (migration `20261024110300`): `v_review`'s `rule` may be a signal (`refund`,
`amount_band`, `history`, `mcc`); it appends `confidence numeric` (`source_ref.confidence`) and
`suggestions jsonb` (`source_ref.suggestions`: `[{category_id, confidence}]`, the top two when
history could not decide; null on split lines and non-transaction items). `rules_health()` adds
`suggested {refund, amount_band, history, mcc, approved, candidates, corrected}` for this month's
imported rows. 2026-10-26 (migration `20261026120000`): `v_review` appends `pending boolean` (the
row is a pending one: "Remove" on its card) and `match jsonb` (for `needs_review =
'possible_match'`: the typed or scheduled row it may be, `{id, date, amount, payee_name, memo,
category_name}`), and its `pending_stale` item, the `pending_stale` alert and the missed-fetch
count treat a typed row that a bank pending row joined as a bank row (`source_ref.matched.source`).
Private: `suggest_category(budget, payee, account, amount, date, mcc)` returns
`(category_id, confidence, reason, runner_up, approve, suggestions)`; `payee_rules()` takes the
row's account, amount, date and code and returns `confidence`, `runner_up` and `suggestions` too.

Report views (migration `20261023010000`, 2026-10-23). `v_net_worth_monthly(budget_id,
budget_name, month, account_id, account_name, kind, on_budget, currency, closed, balance_native,
balance_budget)`: each account's balance at the end of every month, one row per account and month
from the month of its first live transaction to the current month in Europe/Dublin (or its last
transaction's month, if later), carried forward through months without rows; `balance_budget` is
the running Σ `amount_budget`, so a foreign account counts at each row's own rate (budget-rules.md
§12) exactly as `v_net_worth.balance_budget` does today; closed accounts stay in, marked, since
their history is real. Net worth in a month is the sum over the budget's accounts; assets are the
positive balances and debts the negative ones. Its windows partition by `(budget_id, account_id)`
so a `budget_id` filter reaches `transactions_budget_date`. The app's Reports (Spending
breakdown, Spending trends, Net worth, Income v expense) read it with `v_category_trends`
(spending: a category's activity netted per month, refunds inside it; a category with more
coming back than going out is listed as refunds, not spending) and `v_budget_lines` with
`role = 'income'` (income by payee), each filtered by `budget_id` and a month range and read in
pages of 1,000 rows; uncategorised spending is in neither, as in the budget's own activity. Until
the migration reaches the live project the Net worth report finds the view missing (42P01 or
PGRST205) and says it needs the next database update, while the rest of Reports works.

M3c: `v_connection_health(p_today date default null)` (security definer, `authenticated` and
`claude_reader`) returns one row per bank account whose connection the caller owns or whose
mapped account is in one of the caller's budgets: `bank_account_id`, `connection_id`,
`owner_user_id`, `owner_name`, `aspsp_name`, `status`, `valid_until`, `days_to_expiry`
(Europe/Dublin days from `p_today`, default today), `last_success_at`, `last_error_code`,
`feed_name`, `iban_masked`, `currency`, `last_booked_date`, `balance_amount`, `balance_type`,
`balance_date`, `account_id`, `account_name`, `budget_id`, `budget_name`, `waiting_rows` and
`open_alerts` (the owner's open alerts for the connection or the feed). So a Household member
sees the joint feed of another member's connection, never that member's personal feeds; the
Connections page and the M5 monthly review both read it.

## 6. Several people editing a shared budget

Every member of a shared budget is a plain member. `assign()` and transaction updates carry the version the client
read; a stale version raises `EE409`, the app shows "Bob changed this a moment ago" and
reloads the month. Soft deletes win over concurrent edits. Realtime `postgres_changes` on
`assignments`, `transactions`, `sync_runs`, `alerts` filtered by `budget_id` invalidate the
budget's queries; the app debounces refetches to one per second. The audit log answers "who
moved €200 out of Groceries" and "who approved this", the only disputes members have.

## 7. Migration mapping (YNAB → tables)

| YNAB | Here |
|---|---|
| plan | `budgets` (EUR, `first_month`); staging runs set `is_staging` |
| account `type`, `on_budget` | `accounts.kind`: checking, savings, cash → same; otherAsset → investment or other_asset; mortgage, autoLoan, studentLoan, personalLoan, medicalDebt, otherDebt, otherLiability → loan or other_liability; creditCard, lineOfCredit → abort (out of scope) |
| category_group, category | `category_groups`, `categories`; "Inflow: Ready to Assign" → `is_inflow`; YNAB's "Uncategorized" → `category_id = null`; internal groups skipped; deleted categories recovered by delta request become hidden |
| payee | `payees`, merged by name; "Transfer : …" payees skipped |
| transaction | `transactions`: `source_id = ynab:<id>`, `source_ref` = YNAB `import_id`, `flag`; `cleared`, `approved`, `memo`; transfer pairs → one `transfers` row; "Starting Balance", "Reconciliation Balance Adjustment", "Manual Balance Adjustment" payees → `kind`; `deleted` rows skipped |
| subtransaction | `transaction_lines` |
| month.category.budgeted | `assignments`, non-zero only |
| goal fields | `targets` per rules §13; unsupported cadences listed for fix-up |
| a USD account YNAB kept in EUR | migrated as an EUR-denominated account; at cutover a cross-currency transfer (priced from the EUR side, rules §12) moves the balance to the real USD account and the old one closes |

Parity checks from budget-rules.md §16 run after each load and block the cutover on failure.

## 8. Open points for review

- Membership changes are a `setup.local.json` edit and a bootstrap re-run by the instance
  owner, not an app feature, in v1.
- The nightly `month_summary_cache` is a convenience; the live functions are the truth.
- A later "viewer" role for a shared personal budget fits the policy shape; not built now.
