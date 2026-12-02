-- Scheduled transactions (docs/data-model.md §2 scheduled_transactions, §3, §4 "Scheduled
-- transactions", §5 v_scheduled). 2026-10-23, YNAB's scheduled transactions: a row that repeats
-- (rent, salary, a monthly transfer to savings) or one that is due on a later day.
--
-- * scheduled_transactions: one row per schedule. budget_id as on every budget-scoped table and
--   composite foreign keys to accounts, payees and categories (id, budget_id), so a schedule
--   cannot leave its budget. amount is signed in the account's currency, as a transaction's; a
--   transfer names the other account (transfer_account_id; amount < 0 leaves this account) and,
--   when the currencies differ, what moves in the other one (transfer_amount, positive), as
--   save_transfer takes it. next_date is the next occurrence; day_of_month is the day a
--   monthly-type frequency aims for, so the 31st falls on the last day of a shorter month and
--   comes back to the 31st. Row-level security in the one policy shape: members and their Claude
--   roles read it; no app role writes it (the writers below are the only path). Audited;
--   updated_at and version as on transactions; replica identity full for Realtime (the
--   publication is migration 20261023120300, which PGlite skips).
-- * An upcoming occurrence is not a transaction: it changes no number of the engine
--   (budget-rules.md is unchanged; §15 says so). Only an entered occurrence is a row.
-- * Writers (security definer, a signed-in member, explicit grants, the app's only):
--   save_scheduled (insert or update with the version read), delete_scheduled,
--   enter_scheduled_now (today's row, then the next occurrence) and skip_scheduled_once (the next
--   occurrence without a row). Claude reads the table and v_scheduled and calls none of them.
-- * private.run_scheduled(p_today): every occurrence due on or before p_today of each schedule
--   that is not paused and whose accounts are open, one transaction per occurrence (catch-up
--   after missed days), dated the occurrence: approved, uncleared, import_source 'scheduled',
--   source_ref.scheduled_id, memo carried, a transfer as a proper two-sided transfer written as
--   save_transfer writes it (the pricing triggers value it, rules §12). Then next_date advances;
--   a 'once' schedule ends (its row is deleted, the audit log keeps it). pg_cron calls it at
--   23:10 and 00:10 UTC (migration 20261023120200), so it runs at 00:10 Europe/Dublin all year.
--   One sync_runs row per run (job 'scheduled').

-- 1. Frequencies and their arithmetic -------------------------------------------------------------

create type public.schedule_frequency as enum (
  'once', 'weekly', 'every_2_weeks', 'every_4_weeks', 'monthly', 'every_2_months', 'every_3_months', 'every_6_months',
  'yearly');
comment on type public.schedule_frequency is
  'How often a scheduled transaction repeats (data-model.md §4 "Scheduled transactions"): once, every 1, 2 or 4 weeks, every 1, 2, 3 or 6 months, or yearly.';

-- Months between occurrences of a monthly-type frequency; null for once and the weekly ones.
create function private.schedule_months(p_frequency public.schedule_frequency) returns int
language sql immutable strict set search_path = '' as $$
  select case p_frequency
    when 'monthly' then 1 when 'every_2_months' then 2 when 'every_3_months' then 3 when 'every_6_months' then 6
    when 'yearly' then 12 end $$;

-- Day p_day of the month that starts p_month, or that month's last day when it is shorter.
create function private.schedule_day_in(p_month date, p_day int) returns date
language sql immutable strict set search_path = '' as $$
  select p_month + (least(p_day, extract(day from (p_month + interval '1 month' - interval '1 day'))::int) - 1) $$;

-- The occurrence after p_date (null for once). Monthly-type frequencies aim for p_day (the
-- schedule's day_of_month, else p_date's own day) in the month that many months on.
create function private.schedule_next(p_date date, p_frequency public.schedule_frequency, p_day int) returns date
language sql immutable set search_path = '' as $$
  select case
    when p_date is null or p_frequency is null or p_frequency = 'once' then null
    when p_frequency = 'weekly' then p_date + 7
    when p_frequency = 'every_2_weeks' then p_date + 14
    when p_frequency = 'every_4_weeks' then p_date + 28
    else private.schedule_day_in(private.add_months(private.month_of(p_date), private.schedule_months(p_frequency)),
                                 coalesce(p_day, extract(day from p_date)::int))
  end $$;

-- 2. The table ------------------------------------------------------------------------------------

create table public.scheduled_transactions (
  id                  uuid primary key default gen_random_uuid(),
  budget_id           uuid not null references public.budgets,
  account_id          uuid not null,
  payee_id            uuid,
  transfer_account_id uuid,                     -- a scheduled transfer: the other account
  category_id         uuid,
  amount              bigint not null check (amount <> 0),   -- signed, the account's currency
  transfer_amount     bigint check (transfer_amount > 0),    -- what moves in the other account when the currencies differ
  memo                text,
  frequency           public.schedule_frequency not null,
  next_date           date not null,
  day_of_month        smallint check (day_of_month between 1 and 31),
  paused              boolean not null default false,
  version             int not null default 1,
  created_by          text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  foreign key (account_id, budget_id) references public.accounts (id, budget_id),
  foreign key (transfer_account_id, budget_id) references public.accounts (id, budget_id),
  foreign key (payee_id, budget_id) references public.payees (id, budget_id),
  foreign key (category_id, budget_id) references public.categories (id, budget_id),
  check (transfer_account_id is distinct from account_id),
  check (transfer_account_id is null or payee_id is null),
  check (transfer_account_id is not null or transfer_amount is null),
  check ((day_of_month is not null)
         = (frequency in ('monthly', 'every_2_months', 'every_3_months', 'every_6_months', 'yearly')))
);
create index scheduled_transactions_budget on public.scheduled_transactions (budget_id, next_date);
create index scheduled_transactions_due on public.scheduled_transactions (next_date) where not paused;
comment on table public.scheduled_transactions is
  'Scheduled (repeating or future) transactions (data-model.md §4 "Scheduled transactions"): amount signed in the account''s currency, a transfer by transfer_account_id (and transfer_amount when the currencies differ), the next occurrence and, for monthly-type frequencies, the day of the month it aims for. An occurrence is a transaction only once entered (by the nightly run, Enter now); upcoming ones change no budget number. Written only by save_scheduled, delete_scheduled, enter_scheduled_now and skip_scheduled_once.';

alter table public.scheduled_transactions enable row level security;
create policy scheduled_transactions_sel on public.scheduled_transactions for select to authenticated, claude_reader
  using (budget_id in (select private.my_budget_ids()));
grant select on public.scheduled_transactions to authenticated, claude_reader;

create trigger set_updated_at before update on public.scheduled_transactions
  for each row execute function private.set_updated_at();
create trigger bump_version before update on public.scheduled_transactions
  for each row execute function private.bump_version();
create trigger audit after insert or update or delete on public.scheduled_transactions
  for each row execute function private.audit('id');
alter table public.scheduled_transactions replica identity full;

-- 3. The view -------------------------------------------------------------------------------------

create view public.v_scheduled with (security_invoker = true) as
select s.id, s.budget_id, b.name as budget_name,
       s.account_id, a.name as account_name, a.currency as account_currency, a.on_budget, a.closed_at is not null as account_closed,
       s.payee_id, p.name as payee_name,
       s.transfer_account_id, ta.name as transfer_account_name, ta.currency as transfer_account_currency,
       ta.on_budget as transfer_on_budget,
       s.category_id, c.name as category_name,
       s.amount, s.transfer_amount, s.memo, s.frequency, s.next_date, s.day_of_month, s.paused, s.version,
       s.created_by, s.created_at, s.updated_at
from public.scheduled_transactions s
join public.budgets b on b.id = s.budget_id
join public.accounts a on a.id = s.account_id
left join public.accounts ta on ta.id = s.transfer_account_id
left join public.payees p on p.id = s.payee_id
left join public.categories c on c.id = s.category_id;
comment on view public.v_scheduled is
  'Scheduled transactions with their names (data-model.md §5): account, payee, the other account of a transfer, category; amount signed in the account''s currency; next_date the next occurrence. Filter by budget_id; order by next_date.';
grant select on public.v_scheduled to authenticated, claude_reader;

-- 4. Entering an occurrence -----------------------------------------------------------------------

-- One occurrence of a schedule as a register row dated p_date, written as add_transaction and
-- save_transfer write theirs (the pricing, transfer, closed-account and audit triggers fire):
-- approved, uncleared, import_source 'scheduled', source_ref.scheduled_id, the memo carried. A
-- category deleted since the schedule was saved is left off (Uncategorised). The caller holds
-- the schedule's lock. Returns {transaction_id, transfer_id}.
create function private.enter_scheduled_occurrence(p_id uuid, p_date date) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  s record;
  f record;
  t record;
  v_category uuid;
  v_ref jsonb := jsonb_build_object('scheduled_id', p_id);
  v_from_amount bigint;
  v_to_amount bigint;
  v_transfer uuid;
  v_id uuid;
begin
  select x.*, a.on_budget as account_on_budget into s
  from public.scheduled_transactions x join public.accounts a on a.id = x.account_id
  where x.id = p_id;
  if not found then
    raise exception 'no scheduled transaction %', p_id using errcode = 'P0002';
  end if;
  select c.id into v_category from public.categories c where c.id = s.category_id and c.deleted_at is null;

  if s.transfer_account_id is null then
    insert into public.transactions (budget_id, account_id, date, payee_id, amount, amount_budget, amount_budget_overridden,
                                     category_id, memo, cleared, approved, import_source, source_ref)
    values (s.budget_id, s.account_id, p_date, s.payee_id, s.amount, null, false,
            case when s.account_on_budget then v_category end, s.memo, 'uncleared', true, 'scheduled', v_ref)
    returning id into v_id;
    return jsonb_build_object('transaction_id', v_id, 'transfer_id', null);
  end if;

  -- a transfer: amount < 0 leaves the schedule's account
  if s.amount < 0 then
    select a.id, a.on_budget into f from public.accounts a where a.id = s.account_id;
    select a.id, a.on_budget into t from public.accounts a where a.id = s.transfer_account_id;
    v_from_amount := -s.amount;
    v_to_amount := coalesce(s.transfer_amount, -s.amount);
  else
    select a.id, a.on_budget into f from public.accounts a where a.id = s.transfer_account_id;
    select a.id, a.on_budget into t from public.accounts a where a.id = s.account_id;
    v_from_amount := coalesce(s.transfer_amount, s.amount);
    v_to_amount := s.amount;
  end if;
  insert into public.transfers (budget_id, date) values (s.budget_id, p_date) returning id into v_transfer;
  insert into public.transactions (budget_id, account_id, date, amount, amount_budget, amount_budget_overridden,
                                   category_id, transfer_id, memo, cleared, approved, import_source, source_ref)
  values (s.budget_id, f.id, p_date, -v_from_amount, null, false,
          case when f.on_budget and not t.on_budget then v_category end, v_transfer, s.memo, 'uncleared', true, 'scheduled', v_ref),
         (s.budget_id, t.id, p_date, v_to_amount, null, false,
          case when t.on_budget and not f.on_budget then v_category end, v_transfer, s.memo, 'uncleared', true, 'scheduled', v_ref);
  select x.id into v_id from public.transactions x where x.transfer_id = v_transfer and x.account_id = s.account_id;
  return jsonb_build_object('transaction_id', v_id, 'transfer_id', v_transfer);
end $$;

-- Moves a schedule past its next occurrence, or ends it (a 'once' schedule, deleted). The caller
-- holds the lock. Returns the new next date, null when the schedule ended.
create function private.advance_scheduled(p_id uuid) returns date
language plpgsql security definer set search_path = '' as $$
declare
  s record;
  v_next date;
begin
  select x.next_date, x.frequency, x.day_of_month into s from public.scheduled_transactions x where x.id = p_id;
  v_next := private.schedule_next(s.next_date, s.frequency, s.day_of_month);
  if v_next is null then
    delete from public.scheduled_transactions where id = p_id;
  else
    update public.scheduled_transactions set next_date = v_next where id = p_id;
  end if;
  return v_next;
end $$;

-- A schedule of the caller's budgets, locked. Another budget's is reported exactly like a missing one.
create function private.member_scheduled(p_id uuid)
returns table (id uuid, budget_id uuid, account_id uuid, transfer_account_id uuid, next_date date, frequency public.schedule_frequency,
               day_of_month smallint, paused boolean, version int, accounts_open boolean)
language plpgsql security definer set search_path = '' as $$
begin
  return query
    select x.id, x.budget_id, x.account_id, x.transfer_account_id, x.next_date, x.frequency, x.day_of_month, x.paused, x.version,
           not exists (select 1 from public.accounts a where a.id in (x.account_id, x.transfer_account_id) and a.closed_at is not null)
    from public.scheduled_transactions x
    where x.id = p_id and x.budget_id in (select private.my_budget_ids())
    for update of x;
  if not found then
    raise exception 'no scheduled transaction % in your budgets', p_id using errcode = 'P0002';
  end if;
end $$;

-- 5. The writers ----------------------------------------------------------------------------------

-- Insert (p_id null) or update (p_id and the version read; EE409 when stale) a schedule of a
-- budget the caller belongs to, with its whole state as the form holds it.
-- * p_amount is signed in p_account's currency (outflows negative), never 0.
-- * A transfer names p_transfer_account (open, of the budget, not p_account); p_transfer_amount
--   is what moves in it when the currencies differ (required then; ignored when they match);
--   a transfer has no payee. A category goes only on a plain row of an on-budget account, or on
--   a transfer between an on-budget and an off-budget account (the on-budget side takes it).
-- * p_next_date is the next occurrence; a new schedule, or a changed date, may not be before
--   today (Europe/Dublin). Resuming a paused schedule whose next date has passed moves it to its
--   first occurrence on or after today: occurrences while paused are skipped.
-- * p_day_of_month (monthly-type frequencies) keeps the day a schedule aims for when p_next_date
--   is that day or, in a shorter month, the month's last day; otherwise the date's own day.
-- Returns the schedule as stored.
create function public.save_scheduled(p_budget uuid, p_id uuid default null, p_version int default null,
                                      p_account uuid default null, p_next_date date default null,
                                      p_frequency public.schedule_frequency default null, p_amount bigint default null,
                                      p_payee text default null, p_category uuid default null, p_memo text default null,
                                      p_transfer_account uuid default null, p_transfer_amount bigint default null,
                                      p_paused boolean default false, p_day_of_month int default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_old public.scheduled_transactions;  -- all null for a new schedule
  a record;
  t record;
  v_today date := (pg_catalog.now() at time zone 'Europe/Dublin')::date;
  v_next date := p_next_date;
  v_dom int;
  v_hint int;
  v_transfer_amount bigint;
  v_payee uuid;
  v_paused boolean := coalesce(p_paused, false);
  v_row public.scheduled_transactions;
  n int := 0;
begin
  perform private.require_user();
  perform private.require_member(p_budget);
  if p_account is null or p_next_date is null or p_frequency is null or p_amount is null then
    raise exception 'a scheduled transaction needs an account, a next date, a frequency and an amount' using errcode = '22004';
  end if;
  if p_amount = 0 then
    raise exception 'a scheduled transaction moves money: the amount is not 0' using errcode = '22023';
  end if;
  if p_id is not null then
    select x.* into v_old from public.scheduled_transactions x
    where x.id = p_id and x.budget_id = p_budget and x.budget_id in (select private.my_budget_ids())
    for update of x;
    if not found then
      raise exception 'no scheduled transaction % in this budget', p_id using errcode = 'P0002';
    end if;
    if p_version is distinct from v_old.version then
      raise exception 'this scheduled transaction changed since it was read (version % now, % read)', v_old.version, p_version
        using errcode = 'EE409', hint = 'Reload and try again.';
    end if;
  end if;

  select x.id, x.on_budget, x.currency, x.closed_at is not null as closed, x.name into a
  from public.accounts x where x.id = p_account and x.budget_id = p_budget;
  if not found then
    raise exception 'account % is not in this budget', p_account using errcode = '23503';
  end if;
  if a.closed then
    raise exception 'account % is closed', a.name using errcode = '22023';
  end if;
  if p_transfer_account is not null then
    select x.id, x.on_budget, x.currency, x.closed_at is not null as closed, x.name into t
    from public.accounts x where x.id = p_transfer_account and x.budget_id = p_budget;
    if not found then
      raise exception 'account % is not in this budget', p_transfer_account using errcode = '23503';
    end if;
    if t.closed then
      raise exception 'account % is closed', t.name using errcode = '22023';
    end if;
    if t.id = a.id then
      raise exception 'a transfer never joins an account to itself' using errcode = '22023';
    end if;
    if p_category is not null and a.on_budget = t.on_budget then
      raise exception 'only a transfer between an on-budget and an off-budget account has a category' using errcode = '22023';
    end if;
    if a.currency <> t.currency then
      if p_transfer_amount is null or p_transfer_amount <= 0 then
        raise exception 'say what moves in the % account (p_transfer_amount, positive)', t.currency using errcode = '22023';
      end if;
      v_transfer_amount := p_transfer_amount;
    end if;
  elsif p_category is not null and not a.on_budget then
    raise exception 'rows in off-budget accounts have no category' using errcode = '22023';
  end if;
  perform private.require_category(p_budget, p_category);

  if p_id is null or p_next_date is distinct from v_old.next_date then
    if p_next_date < v_today then
      raise exception 'the next date % has passed; choose today or a later day', p_next_date using errcode = '22023';
    end if;
  elsif not v_paused and v_old.paused and v_next < v_today then
    -- resumed: the occurrences while it was paused are skipped
    while v_next < v_today and n < 1000 loop
      v_next := private.schedule_next(v_next, p_frequency, coalesce(p_day_of_month, v_old.day_of_month));
      exit when v_next is null;
      n := n + 1;
    end loop;
    v_next := coalesce(v_next, v_today);
  end if;

  if private.schedule_months(p_frequency) is not null then
    v_hint := coalesce(p_day_of_month, v_old.day_of_month);
    v_dom := case when v_hint between 1 and 31
                   and private.schedule_day_in(private.month_of(v_next), v_hint) = v_next then v_hint
                  else extract(day from v_next)::int end;
  end if;
  v_payee := case when p_transfer_account is null then private.payee_by_name(p_budget, p_payee) end;

  if p_id is null then
    insert into public.scheduled_transactions (budget_id, account_id, payee_id, transfer_account_id, category_id, amount,
                                               transfer_amount, memo, frequency, next_date, day_of_month, paused, created_by)
    values (p_budget, a.id, v_payee, p_transfer_account, p_category, p_amount, v_transfer_amount,
            nullif(btrim(p_memo), ''), p_frequency, v_next, v_dom, v_paused, private.actor())
    returning * into v_row;
  else
    update public.scheduled_transactions
    set account_id = a.id, payee_id = v_payee, transfer_account_id = p_transfer_account, category_id = p_category,
        amount = p_amount, transfer_amount = v_transfer_amount, memo = nullif(btrim(p_memo), ''), frequency = p_frequency,
        next_date = v_next, day_of_month = v_dom, paused = v_paused
    where id = p_id
    returning * into v_row;
  end if;
  return to_jsonb(v_row);
end $$;
comment on function public.save_scheduled(uuid, uuid, int, uuid, date, public.schedule_frequency, bigint, text, uuid, text, uuid, bigint, boolean, int) is
  'Insert (p_id null) or update (p_id with the version read, EE409 when stale) a scheduled transaction of your budget: account, next date (today or later in Europe/Dublin when new or changed), frequency, signed amount (not 0), payee, category, memo, or a transfer to p_transfer_account (p_transfer_amount when the currencies differ), paused, and the day of the month a monthly-type frequency aims for. Resuming a paused schedule whose date has passed moves it to its first occurrence on or after today. Returns the row. The app only; audited.';

-- Remove a schedule (no app role deletes rows; the audit log keeps it). Rows it entered stay.
create function public.delete_scheduled(p_id uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  s record;
begin
  perform private.require_user();
  select * into s from private.member_scheduled(p_id);
  perform private.require_member(s.budget_id);
  delete from public.scheduled_transactions where id = s.id;
  return true;
end $$;
comment on function public.delete_scheduled(uuid) is
  'Remove a scheduled transaction of your budget (P0002 otherwise); the transactions it entered stay. Returns true. The app only; audited.';

-- "Enter now": the next occurrence as a row dated today (Europe/Dublin), then the schedule moves
-- to the occurrence after it (a 'once' schedule ends). p_next_date, when given, is the occurrence
-- the caller saw: another one means the other phone entered or skipped it a moment ago (EE409).
-- Paused schedules may be entered too. Refused while an account is closed.
create function public.enter_scheduled_now(p_id uuid, p_next_date date default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  s record;
  v_today date := (pg_catalog.now() at time zone 'Europe/Dublin')::date;
  v_entered jsonb;
  v_next date;
begin
  perform private.require_user();
  select * into s from private.member_scheduled(p_id);
  perform private.require_member(s.budget_id);
  if p_next_date is not null and p_next_date <> s.next_date then
    raise exception 'this scheduled transaction moved on since it was read (next %, % read)', s.next_date, p_next_date
      using errcode = 'EE409', hint = 'Reload and try again.';
  end if;
  if not s.accounts_open then
    raise exception 'an account of this scheduled transaction is closed' using errcode = '22023';
  end if;
  v_entered := private.enter_scheduled_occurrence(s.id, v_today);
  v_next := private.advance_scheduled(s.id);
  return v_entered || jsonb_build_object('date', v_today, 'occurrence', s.next_date, 'next_date', v_next, 'ended', v_next is null);
end $$;
comment on function public.enter_scheduled_now(uuid, date) is
  'Enter now: the next occurrence of a scheduled transaction of your budget becomes a row dated today (Europe/Dublin), approved and uncleared (a transfer both sides), and the schedule moves to the following occurrence (a once schedule ends). p_next_date is the occurrence read (EE409 when it moved on). Returns {transaction_id, transfer_id, date, occurrence, next_date, ended}. The app only; audited.';

-- "Skip this one": the schedule moves past its next occurrence without a row (a 'once' schedule ends).
create function public.skip_scheduled_once(p_id uuid, p_next_date date default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  s record;
  v_next date;
begin
  perform private.require_user();
  select * into s from private.member_scheduled(p_id);
  perform private.require_member(s.budget_id);
  if p_next_date is not null and p_next_date <> s.next_date then
    raise exception 'this scheduled transaction moved on since it was read (next %, % read)', s.next_date, p_next_date
      using errcode = 'EE409', hint = 'Reload and try again.';
  end if;
  v_next := private.advance_scheduled(s.id);
  return jsonb_build_object('skipped', s.next_date, 'next_date', v_next, 'ended', v_next is null);
end $$;
comment on function public.skip_scheduled_once(uuid, date) is
  'Skip this one: a scheduled transaction of your budget moves past its next occurrence without entering it (a once schedule ends). p_next_date is the occurrence read (EE409 when it moved on). Returns {skipped, next_date, ended}. The app only; audited.';

-- 6. The nightly run ------------------------------------------------------------------------------

-- Every occurrence due on or before p_today (the Europe/Dublin date; the cron passes it) of each
-- schedule that is not paused and whose accounts are open, oldest first, one row per occurrence
-- dated the occurrence (catch-up after missed days), then the next date (a 'once' schedule
-- ends). At most 400 occurrences of one schedule a run (over a year of weekly ones); the rest
-- come the next night. A schedule that cannot be entered (no FX rate for the day yet, a refusal
-- of a trigger) keeps its date and is tried again the next run; the others go on. Running twice
-- for one day enters nothing the second time. One sync_runs row (job 'scheduled'). Returns
-- {run_id, today, schedules, entered, ended, failed}.
create function private.run_scheduled(p_today date) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  s record;
  v_date date;
  v_next date;
  v_n int;
  n_schedules int := 0;
  n_entered int := 0;
  n_ended int := 0;
  n_failed int := 0;
  v_first_error text;
  v_run uuid;
begin
  if p_today is null then
    raise exception 'p_today is required (the Europe/Dublin date)' using errcode = '22004';
  end if;
  perform pg_catalog.set_config('app.job', 'scheduled', true);
  for s in
    select x.id from public.scheduled_transactions x
    where not x.paused and x.next_date <= p_today
      and not exists (select 1 from public.accounts a where a.id in (x.account_id, x.transfer_account_id) and a.closed_at is not null)
    order by x.next_date, x.created_at, x.id
  loop
    begin
      perform 1 from public.scheduled_transactions x where x.id = s.id and not x.paused and x.next_date <= p_today
        for update of x skip locked;
      continue when not found;
      n_schedules := n_schedules + 1;
      v_n := 0;
      loop
        select x.next_date into v_date from public.scheduled_transactions x where x.id = s.id;
        exit when not found or v_date > p_today or v_n >= 400;
        perform private.enter_scheduled_occurrence(s.id, v_date);
        v_next := private.advance_scheduled(s.id);
        v_n := v_n + 1;
        if v_next is null then
          n_ended := n_ended + 1;
          exit;
        end if;
      end loop;
      n_entered := n_entered + v_n;
    exception when others then
      n_failed := n_failed + 1;
      v_first_error := coalesce(v_first_error, sqlstate || ': ' || sqlerrm);
      raise warning 'scheduled transaction % was not entered: % %', s.id, sqlstate, sqlerrm;
    end;
  end loop;
  insert into public.sync_runs (job, status, finished_at, rows_new, rows_updated, error_code, error_message)
  values ('scheduled', case when n_failed = 0 then 'ok' when n_failed < n_schedules then 'partial' else 'error' end::public.run_status,
          pg_catalog.now(), n_entered, n_schedules,
          case when n_failed > 0 then 'scheduled_failed' end, v_first_error)
  returning id into v_run;
  return jsonb_build_object('run_id', v_run, 'today', p_today, 'schedules', n_schedules, 'entered', n_entered,
                            'ended', n_ended, 'failed', n_failed);
end $$;

-- 7. Grants ---------------------------------------------------------------------------------------

revoke all on function private.schedule_months(public.schedule_frequency), private.schedule_day_in(date, int),
  private.schedule_next(date, public.schedule_frequency, int), private.enter_scheduled_occurrence(uuid, date),
  private.advance_scheduled(uuid), private.member_scheduled(uuid), private.run_scheduled(date) from public;
revoke all on function
  public.save_scheduled(uuid, uuid, int, uuid, date, public.schedule_frequency, bigint, text, uuid, text, uuid, bigint, boolean, int),
  public.delete_scheduled(uuid), public.enter_scheduled_now(uuid, date), public.skip_scheduled_once(uuid, date)
  from public, anon;
grant execute on function
  public.save_scheduled(uuid, uuid, int, uuid, date, public.schedule_frequency, bigint, text, uuid, text, uuid, bigint, boolean, int),
  public.delete_scheduled(uuid), public.enter_scheduled_now(uuid, date), public.skip_scheduled_once(uuid, date)
  to authenticated;
