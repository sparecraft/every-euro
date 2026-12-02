-- Budget data: category groups and categories, accounts, payees and aliases, transfers,
-- transactions and split lines, assignments, targets, FX rates and the month summary cache,
-- each created with its row-level security and grants. Implements docs/data-model.md §1
-- (decisions 3–7), §2 (tables, keys, indexes) and §3 (one policy shape split by command,
-- column-level updates, no deletes).
--
-- Every budget-scoped row carries budget_id and points at other budget-scoped rows through
-- composite (id, budget_id) foreign keys, so no row can mix budgets (CLAUDE.md hard rule).
-- Beyond §2: transactions and transfers also get unique (id, budget_id) so split lines
-- reference both through composite keys; a line can no more leave its parent's budget than
-- a transaction can.
--
-- Grants: select to authenticated and claude_reader, insert and column-level update to
-- authenticated only, delete to nobody. budget_id, ids, accounts.on_budget and currency are
-- never updatable. Assignments are written only by assign() (write functions migration), so
-- the EE409 version check cannot be bypassed.

-- Categories ------------------------------------------------------------------------------

create table public.category_groups (
  id         uuid primary key default gen_random_uuid(),
  budget_id  uuid not null references public.budgets,
  name       text not null,
  sort_order int not null default 0,
  hidden     boolean not null default false,
  deleted_at timestamptz,
  unique (id, budget_id)
);
comment on table public.category_groups is 'Groups of categories; affect no number (budget-rules.md §1).';

create table public.categories (
  id         uuid primary key default gen_random_uuid(),
  budget_id  uuid not null references public.budgets,
  group_id   uuid,
  name       text not null,
  is_inflow  boolean not null default false,
  hidden     boolean not null default false,
  sort_order int not null default 0,
  note       text,
  deleted_at timestamptz,
  unique (id, budget_id),
  foreign key (group_id, budget_id) references public.category_groups (id, budget_id)
);
create unique index categories_one_inflow on public.categories (budget_id) where is_inflow;
comment on table public.categories is
  'Budget categories. is_inflow marks "Inflow: Ready to Assign" (one per budget). Uncategorised is not a row: it is category_id null. Hidden categories compute like visible ones; deleted ones must be empty (rules §10).';

-- Accounts --------------------------------------------------------------------------------

create table public.accounts (
  id         uuid primary key default gen_random_uuid(),
  budget_id  uuid not null references public.budgets,
  name       text not null,
  kind       public.account_kind not null,
  on_budget  boolean not null,                 -- immutable: no update grant, trigger guard
  currency   char(3) not null default 'EUR',   -- immutable as well (rules §12 amounts depend on it)
  opened_on  date not null,
  closed_at  timestamptz,
  note       text,
  sort_order int not null default 0,
  unique (id, budget_id)
);
create index accounts_budget on public.accounts (budget_id);
comment on table public.accounts is
  'On- or off-budget accounts, fixed at creation (rules §1, §10). Closing needs a zero balance in native and budget currency.';

-- Payees and rules ------------------------------------------------------------------------

create table public.payees (
  id                  uuid primary key default gen_random_uuid(),
  budget_id           uuid not null references public.budgets,
  name                text not null,
  default_category_id uuid,
  consistent_count    int not null default 0,
  unique (budget_id, name),
  unique (id, budget_id),
  foreign key (default_category_id, budget_id) references public.categories (id, budget_id)
);
comment on table public.payees is 'Clean payee names per budget, with the learned default category (bank-sync.md §5–§6).';

create table public.payee_aliases (
  id           uuid primary key default gen_random_uuid(),
  budget_id    uuid not null references public.budgets,
  pattern      text not null,
  match_kind   public.match_kind not null default 'exact',
  priority     int not null default 100,       -- lower runs first within a kind
  payee_id     uuid not null,
  category_id  uuid,
  auto_approve boolean not null default false,
  hits         int not null default 0,
  created_by   text,
  created_at   timestamptz not null default now(),
  unique (budget_id, match_kind, pattern),
  foreign key (payee_id, budget_id) references public.payees (id, budget_id),
  foreign key (category_id, budget_id) references public.categories (id, budget_id)
);
comment on table public.payee_aliases is
  'Rules on the raw bank payee: exact, then prefix, then regex, by priority; first hit wins (bank-sync.md §5).';

-- Transfers and transactions --------------------------------------------------------------

create table public.transfers (
  id         uuid primary key default gen_random_uuid(),
  budget_id  uuid not null references public.budgets,
  date       date not null,
  created_at timestamptz not null default now(),
  unique (id, budget_id, date),
  unique (id, budget_id)
);
comment on table public.transfers is
  'Parent of the two sides of a transfer: same budget and same date are foreign-key facts; re-dating the parent re-dates both sides (data-model.md decision 4).';

create table public.transactions (
  id                       uuid primary key default gen_random_uuid(),
  budget_id                uuid not null references public.budgets,
  account_id               uuid not null,
  date                     date not null,       -- budget date (rules §1); for a transfer = transfers.date
  bank_date                date,                -- the bank's own booking date, used for matching
  payee_id                 uuid,
  amount                   bigint not null,     -- account currency, cents
  amount_budget            bigint not null,     -- budget currency, cents (rules §12; set by trigger unless overridden)
  fx_rate_micro            bigint,              -- rate used or implied, units of account currency per 1 EUR × 10⁶
  amount_budget_overridden boolean not null default false,
  category_id              uuid,                -- null = Uncategorised, split parent, or on-budget transfer
  transfer_id              uuid,
  is_split                 boolean not null default false,
  cleared                  public.cleared_state not null default 'uncleared',
  approved                 boolean not null default false,
  kind                     public.transaction_kind not null default 'normal',
  memo                     text,
  bank_memo                text,
  bank_payee_raw           text,
  bank_status              public.bank_status,
  import_source            public.import_source,
  bank_reference           text,                -- eb:<identification_hash>:<entry_reference>
  source_id                text,                -- ynab:<id> | csv:<account>:<date>:<amount>:<n>
  pending_key              text,
  last_seen_at             timestamptz,
  source_ref               jsonb,               -- source extras (YNAB import_id, flag, bank codes)
  import_batch_id          uuid,
  needs_review             text,
  version                  int not null default 1,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  deleted_at               timestamptz,
  unique (account_id, bank_reference),
  unique (account_id, source_id),
  unique (account_id, pending_key),
  unique (id, budget_id),
  check (not (is_split and (category_id is not null or transfer_id is not null))),
  check (kind = 'normal' or (transfer_id is null and not is_split)),
  foreign key (account_id, budget_id) references public.accounts (id, budget_id),
  foreign key (payee_id, budget_id) references public.payees (id, budget_id),
  foreign key (category_id, budget_id) references public.categories (id, budget_id),
  foreign key (transfer_id, budget_id, date) references public.transfers (id, budget_id, date) on update cascade
);
create index transactions_budget_date on public.transactions (budget_id, date) where deleted_at is null;
create index transactions_match on public.transactions (account_id, amount, bank_date) where deleted_at is null;
create index transactions_transfer on public.transactions (transfer_id) where transfer_id is not null;
comment on table public.transactions is
  'Register rows. amount is in the account currency, amount_budget in the budget currency (rules §12). Soft delete only (deleted_at). A split parent carries no category; its lines do.';

create table public.transaction_lines (
  id             uuid primary key default gen_random_uuid(),
  transaction_id uuid not null,
  budget_id      uuid not null references public.budgets,
  amount         bigint not null,
  amount_budget  bigint not null,
  category_id    uuid,
  transfer_id    uuid,
  memo           text,
  sort_order     int not null default 0,
  foreign key (transaction_id, budget_id) references public.transactions (id, budget_id) on delete cascade,
  foreign key (category_id, budget_id) references public.categories (id, budget_id),
  foreign key (transfer_id, budget_id) references public.transfers (id, budget_id)
);
create index transaction_lines_txn on public.transaction_lines (transaction_id);
create index transaction_lines_transfer on public.transaction_lines (transfer_id) where transfer_id is not null;
comment on table public.transaction_lines is
  'Split lines: two or more, summing to the parent in both currencies (checked at commit). A line has a category, an on-budget transfer partner, or both for an off-budget partner (rules §6).';

-- Budgeting -------------------------------------------------------------------------------

create table public.assignments (
  budget_id   uuid not null references public.budgets,
  category_id uuid not null,
  month       date not null check (extract(day from month) = 1),
  amount      bigint not null,
  version     int not null default 1,
  updated_at  timestamptz not null default now(),
  updated_by  text,
  primary key (category_id, month),
  foreign key (category_id, budget_id) references public.categories (id, budget_id)
);
create index assignments_budget_month on public.assignments (budget_id, month);
comment on table public.assignments is
  'Money assigned to a category in a month; may be negative (rules §2). Written only through assign(), which checks version.';

create table public.targets (
  category_id       uuid primary key,
  budget_id         uuid not null references public.budgets,
  type              public.target_type not null,
  amount            bigint not null check (amount >= 0),
  mode              public.target_mode,
  weekday           smallint check (weekday between 1 and 7),
  due_month         date check (due_month is null or extract(day from due_month) = 1),
  repeat            public.target_repeat,
  created_month     date not null check (extract(day from created_month) = 1),
  linked_account_id uuid,
  updated_at        timestamptz not null default now(),
  foreign key (category_id, budget_id) references public.categories (id, budget_id),
  foreign key (linked_account_id, budget_id) references public.accounts (id, budget_id),
  check (case type
    when 'spending_monthly' then mode is not null and weekday is null and due_month is null and repeat is null
    when 'spending_weekly'  then mode is not null and weekday is not null and due_month is null and repeat is null
    when 'spending_by_date' then mode is not null and weekday is null and due_month is not null and repeat is not null
    when 'balance'          then mode is null and weekday is null and due_month is null and repeat is null
    when 'balance_by_date'  then mode is null and weekday is null and due_month is not null and repeat is null end)
);
comment on table public.targets is
  'At most one target per category (rules §13). due_month is the anchor and is never advanced in storage.';

create table public.fx_rates (
  currency   char(3) not null,
  date       date not null,
  rate_micro bigint not null check (rate_micro > 0),
  primary key (currency, date)
);
comment on table public.fx_rates is
  'ECB reference rates: units of the currency per 1 EUR × 10⁶, on TARGET working days. The rate for a date is the latest on or before it (rules §12).';

create table public.month_summary_cache (
  budget_id    uuid not null references public.budgets on delete cascade,
  month        date not null,
  payload      jsonb not null,
  refreshed_at timestamptz not null default now(),
  primary key (budget_id, month)
);
comment on table public.month_summary_cache is
  'Nightly copy of budget_months() for v_month_summary. A convenience: the live functions are the truth.';

-- Row-level security: enabled, not forced; one shape, split by command ---------------------

alter table public.category_groups     enable row level security;
alter table public.categories          enable row level security;
alter table public.accounts            enable row level security;
alter table public.payees              enable row level security;
alter table public.payee_aliases       enable row level security;
alter table public.transfers           enable row level security;
alter table public.transactions        enable row level security;
alter table public.transaction_lines   enable row level security;
alter table public.assignments         enable row level security;
alter table public.targets             enable row level security;
alter table public.fx_rates            enable row level security;
alter table public.month_summary_cache enable row level security;

create policy category_groups_sel on public.category_groups for select to authenticated, claude_reader
  using (budget_id in (select private.my_budget_ids()));
create policy category_groups_ins on public.category_groups for insert to authenticated
  with check (budget_id in (select private.my_budget_ids()));
create policy category_groups_upd on public.category_groups for update to authenticated
  using (budget_id in (select private.my_budget_ids())) with check (budget_id in (select private.my_budget_ids()));
grant select on public.category_groups to authenticated, claude_reader;
grant insert on public.category_groups to authenticated;
grant update (name, sort_order, hidden, deleted_at) on public.category_groups to authenticated;

create policy categories_sel on public.categories for select to authenticated, claude_reader
  using (budget_id in (select private.my_budget_ids()));
create policy categories_ins on public.categories for insert to authenticated
  with check (budget_id in (select private.my_budget_ids()));
create policy categories_upd on public.categories for update to authenticated
  using (budget_id in (select private.my_budget_ids())) with check (budget_id in (select private.my_budget_ids()));
grant select on public.categories to authenticated, claude_reader;
grant insert on public.categories to authenticated;
grant update (group_id, name, hidden, sort_order, note, deleted_at) on public.categories to authenticated;

create policy accounts_sel on public.accounts for select to authenticated, claude_reader
  using (budget_id in (select private.my_budget_ids()));
create policy accounts_ins on public.accounts for insert to authenticated
  with check (budget_id in (select private.my_budget_ids()));
create policy accounts_upd on public.accounts for update to authenticated
  using (budget_id in (select private.my_budget_ids())) with check (budget_id in (select private.my_budget_ids()));
grant select on public.accounts to authenticated, claude_reader;
grant insert on public.accounts to authenticated;
grant update (name, kind, opened_on, closed_at, note, sort_order) on public.accounts to authenticated;

create policy payees_sel on public.payees for select to authenticated, claude_reader
  using (budget_id in (select private.my_budget_ids()));
create policy payees_ins on public.payees for insert to authenticated
  with check (budget_id in (select private.my_budget_ids()));
create policy payees_upd on public.payees for update to authenticated
  using (budget_id in (select private.my_budget_ids())) with check (budget_id in (select private.my_budget_ids()));
grant select on public.payees to authenticated, claude_reader;
grant insert on public.payees to authenticated;
grant update (name, default_category_id) on public.payees to authenticated;

create policy payee_aliases_sel on public.payee_aliases for select to authenticated, claude_reader
  using (budget_id in (select private.my_budget_ids()));
create policy payee_aliases_ins on public.payee_aliases for insert to authenticated
  with check (budget_id in (select private.my_budget_ids()));
create policy payee_aliases_upd on public.payee_aliases for update to authenticated
  using (budget_id in (select private.my_budget_ids())) with check (budget_id in (select private.my_budget_ids()));
grant select on public.payee_aliases to authenticated, claude_reader;
grant insert on public.payee_aliases to authenticated;
grant update (pattern, match_kind, priority, payee_id, category_id, auto_approve) on public.payee_aliases to authenticated;

create policy transfers_sel on public.transfers for select to authenticated, claude_reader
  using (budget_id in (select private.my_budget_ids()));
create policy transfers_ins on public.transfers for insert to authenticated
  with check (budget_id in (select private.my_budget_ids()));
create policy transfers_upd on public.transfers for update to authenticated
  using (budget_id in (select private.my_budget_ids())) with check (budget_id in (select private.my_budget_ids()));
grant select on public.transfers to authenticated, claude_reader;
grant insert on public.transfers to authenticated;
grant update (date) on public.transfers to authenticated;

create policy transactions_sel on public.transactions for select to authenticated, claude_reader
  using (budget_id in (select private.my_budget_ids()));
create policy transactions_ins on public.transactions for insert to authenticated
  with check (budget_id in (select private.my_budget_ids()));
create policy transactions_upd on public.transactions for update to authenticated
  using (budget_id in (select private.my_budget_ids())) with check (budget_id in (select private.my_budget_ids()));
grant select on public.transactions to authenticated, claude_reader;
grant insert on public.transactions to authenticated;
grant update (date, bank_date, payee_id, amount, amount_budget, amount_budget_overridden, category_id,
              transfer_id, is_split, cleared, approved, memo, needs_review, deleted_at)
  on public.transactions to authenticated;

create policy transaction_lines_sel on public.transaction_lines for select to authenticated, claude_reader
  using (budget_id in (select private.my_budget_ids()));
create policy transaction_lines_ins on public.transaction_lines for insert to authenticated
  with check (budget_id in (select private.my_budget_ids()));
create policy transaction_lines_upd on public.transaction_lines for update to authenticated
  using (budget_id in (select private.my_budget_ids())) with check (budget_id in (select private.my_budget_ids()));
grant select on public.transaction_lines to authenticated, claude_reader;
grant insert on public.transaction_lines to authenticated;
grant update (amount, amount_budget, category_id, transfer_id, memo, sort_order) on public.transaction_lines to authenticated;

create policy assignments_sel on public.assignments for select to authenticated, claude_reader
  using (budget_id in (select private.my_budget_ids()));
grant select on public.assignments to authenticated, claude_reader;

create policy targets_sel on public.targets for select to authenticated, claude_reader
  using (budget_id in (select private.my_budget_ids()));
create policy targets_ins on public.targets for insert to authenticated
  with check (budget_id in (select private.my_budget_ids()));
create policy targets_upd on public.targets for update to authenticated
  using (budget_id in (select private.my_budget_ids())) with check (budget_id in (select private.my_budget_ids()));
grant select on public.targets to authenticated, claude_reader;
grant insert on public.targets to authenticated;
grant update (type, amount, mode, weekday, due_month, repeat, created_month, linked_account_id) on public.targets to authenticated;

-- Reference data: RLS on with a permissive select, so PostgREST never serves an RLS-off table.
create policy fx_rates_sel on public.fx_rates for select to authenticated, claude_reader using (true);
grant select on public.fx_rates to authenticated, claude_reader;

create policy month_summary_cache_sel on public.month_summary_cache for select to authenticated, claude_reader
  using (budget_id in (select private.my_budget_ids()));
grant select on public.month_summary_cache to authenticated, claude_reader;
