-- Triggers: bookkeeping columns, budget-currency amounts, transfer and split integrity,
-- account and category guards, bank account mapping, and the audit log. Implements
-- docs/data-model.md §2 "Triggers (M1a)" and decisions 4 and 9, with budget-rules.md §1
-- (validation the engine assumes), §5 (transfers), §6 (splits), §10 (closing, deleting) and
-- §12 (amount_budget).
--
-- Every trigger function is security definer with an empty search_path: the deferred checks
-- run at commit, possibly as an app role under row-level security, and must see every side.

-- 1. updated_at and version ----------------------------------------------------------------

create trigger set_updated_at before update on public.transactions
  for each row execute function private.set_updated_at();
create trigger set_updated_at before update on public.assignments
  for each row execute function private.set_updated_at();
create trigger set_updated_at before update on public.targets
  for each row execute function private.set_updated_at();

-- Optimistic concurrency (decision 10): every update bumps version; assign() and the app's
-- transaction updates compare the version they read.
create function private.bump_version() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.version := old.version + 1;
  return new;
end $$;
create trigger bump_version before update on public.transactions
  for each row execute function private.bump_version();
create trigger bump_version before update on public.assignments
  for each row execute function private.bump_version();

-- 2. amount_budget (rules §12) -------------------------------------------------------------

-- The live other side of a transfer, seen from side p_self (a transaction or a split line
-- id). A side that is a split line counts as fixed: its amount_budget comes from the split's
-- allocation.
create function private.transfer_partner(p_transfer uuid, p_self uuid)
returns table (amount bigint, amount_budget bigint, fixed boolean, currency char(3), on_budget boolean)
language sql stable security definer set search_path = '' as $$
  select t.amount, t.amount_budget, t.amount_budget_overridden, a.currency, a.on_budget
  from public.transactions t join public.accounts a on a.id = t.account_id
  where t.transfer_id = p_transfer and t.id is distinct from p_self and t.deleted_at is null
  union all
  select l.amount, l.amount_budget, true, a.currency, a.on_budget
  from public.transaction_lines l
  join public.transactions t on t.id = l.transaction_id
  join public.accounts a on a.id = t.account_id
  where l.transfer_id = p_transfer and l.id is distinct from p_self and t.deleted_at is null and t.is_split
  limit 1 $$;

-- What a transaction's amount_budget and fx_rate_micro must be:
-- * account in budget currency: the amount itself (an override is refused: rules §12 says
--   the two are equal, and reconciliation compares native amounts only);
-- * overridden foreign row: as given, with the implied rate;
-- * plain foreign row: amount at the rate for its date (an error if there is none);
-- * transfer side: computed once for the pair: from the side in budget currency if there is
--   one, else from the outflow side at its rate on the transfer date; the other side is the
--   negation and stores the implied rate. An override on either side applies to both.
create function private.price_row(p_id uuid, p_account uuid, p_date date, p_amount bigint,
                                  p_amount_budget bigint, p_overridden boolean, p_transfer uuid,
                                  out amount_budget bigint, out fx_rate_micro bigint)
language plpgsql stable security definer set search_path = '' as $$
declare
  v_currency text;
  v_budget_currency text;
  v_rate bigint;
  p record;
begin
  select a.currency, b.currency into v_currency, v_budget_currency
  from public.accounts a join public.budgets b on b.id = a.budget_id
  where a.id = p_account;
  if not found then  -- the account foreign key rejects the row; nothing to price
    amount_budget := coalesce(p_amount_budget, p_amount);
    return;
  end if;

  if v_currency = v_budget_currency then
    if p_overridden then
      raise exception 'amount_budget can be overridden only on a row in a foreign-currency account'
        using errcode = '22023';
    end if;
    amount_budget := p_amount;
    return;
  end if;

  if p_overridden then
    if p_amount_budget is null then
      raise exception 'an overridden row needs amount_budget' using errcode = '23502';
    end if;
    amount_budget := p_amount_budget;
    fx_rate_micro := private.implied_rate(p_amount, p_amount_budget);
    return;
  end if;
  if v_budget_currency <> 'EUR' then
    raise exception 'ECB rates convert to EUR only; budget currency is %', v_budget_currency using errcode = '0A000';
  end if;

  if p_transfer is not null then
    select * into p from private.transfer_partner(p_transfer, p_id);
    if found then
      if p.fixed then
        amount_budget := -p.amount_budget;
      elsif p.currency = v_budget_currency then
        amount_budget := -p.amount;
      elsif p_amount < 0 then  -- this side is the outflow: it prices the pair
        v_rate := private.fx_rate(v_currency, p_date);
        amount_budget := private.to_budget(p_amount, v_rate);
        fx_rate_micro := v_rate;
        return;
      else
        amount_budget := -private.to_budget(p.amount, private.fx_rate(p.currency, p_date));
      end if;
      fx_rate_micro := private.implied_rate(p_amount, amount_budget);
      return;
    end if;
    -- The other side is not written yet: price at this side's own rate if there is one; the
    -- other side's trigger reprices this one, and transfer_check rejects a lone side.
    v_rate := private.fx_rate_or_null(v_currency, p_date);
    if v_rate is null then
      amount_budget := coalesce(p_amount_budget, 0);
      return;
    end if;
  else
    v_rate := private.fx_rate(v_currency, p_date);
  end if;
  amount_budget := private.to_budget(p_amount, v_rate);
  fx_rate_micro := v_rate;
end $$;

create function private.compute_amount_budget() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.deleted_at is not null then
    return new;
  end if;
  if tg_op = 'UPDATE'
     and (new.amount, new.amount_budget, new.amount_budget_overridden, new.date, new.account_id, new.transfer_id)
         is not distinct from
         (old.amount, old.amount_budget, old.amount_budget_overridden, old.date, old.account_id, old.transfer_id)
     and old.deleted_at is null then
    return new;
  end if;
  select p.amount_budget, p.fx_rate_micro into new.amount_budget, new.fx_rate_micro
  from private.price_row(new.id, new.account_id, new.date, new.amount, new.amount_budget,
                         new.amount_budget_overridden, new.transfer_id) p;
  return new;
end $$;
create trigger compute_amount_budget before insert or update on public.transactions
  for each row execute function private.compute_amount_budget();

-- After a transfer side's amount, pricing, date, account or link changes, bring the other side
-- in line (it may have been written first, priced alone). Updates only when the value
-- differs, so the pair settles in one hop. Other edits (memo, approval, cleared) never fire
-- it: conversion happens when a row is written (rules §12), not when a rate arrives later.
create function private.reprice_transfer_partner() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  r record;
  v record;
begin
  for r in
    select t.id, t.account_id, t.date, t.amount, t.amount_budget, t.fx_rate_micro, t.transfer_id
    from public.transactions t
    where t.transfer_id = new.transfer_id
      and t.id is distinct from (case when tg_table_name = 'transactions' then new.id end)
      and t.deleted_at is null and not t.amount_budget_overridden
  loop
    select * into v from private.price_row(r.id, r.account_id, r.date, r.amount, r.amount_budget, false, r.transfer_id);
    if (v.amount_budget, v.fx_rate_micro) is distinct from (r.amount_budget, r.fx_rate_micro) then
      update public.transactions set amount_budget = v.amount_budget, fx_rate_micro = v.fx_rate_micro
      where id = r.id;
    end if;
  end loop;
  return null;
end $$;
create trigger transfer_reprice after insert on public.transactions
  for each row when (new.transfer_id is not null and new.deleted_at is null)
  execute function private.reprice_transfer_partner();
create trigger transfer_reprice_on_update after update on public.transactions
  for each row when (new.transfer_id is not null and new.deleted_at is null
    and (new.amount, new.amount_budget, new.amount_budget_overridden, new.date, new.account_id, new.transfer_id,
         new.deleted_at)
        is distinct from
        (old.amount, old.amount_budget, old.amount_budget_overridden, old.date, old.account_id, old.transfer_id,
         old.deleted_at))
  execute function private.reprice_transfer_partner();
create trigger transfer_reprice after insert on public.transaction_lines
  for each row when (new.transfer_id is not null)
  execute function private.reprice_transfer_partner();
create trigger transfer_reprice_on_update after update on public.transaction_lines
  for each row when (new.transfer_id is not null
    and (new.amount, new.amount_budget, new.transfer_id) is distinct from (old.amount, old.amount_budget, old.transfer_id))
  execute function private.reprice_transfer_partner();

-- Split lines in the budget currency carry their own amount; foreign-currency lines must be
-- given an allocation of the parent's amount_budget (save_split computes one).
create function private.line_amount_budget() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_same boolean;
begin
  select a.currency = b.currency into v_same
  from public.transactions t
  join public.accounts a on a.id = t.account_id
  join public.budgets b on b.id = t.budget_id
  where t.id = new.transaction_id;
  if v_same then
    new.amount_budget := new.amount;
  elsif new.amount_budget is null then
    raise exception 'a split line in a foreign-currency account needs amount_budget' using errcode = '23502';
  end if;
  return new;
end $$;
create trigger line_amount_budget before insert or update on public.transaction_lines
  for each row execute function private.line_amount_budget();

-- 3. Transfer and split integrity, checked at commit (decision 4) --------------------------

-- Exactly two live sides (or none: a deleted transfer), in two different accounts, dated on
-- the transfer's date, netting to zero in the budget currency (and natively when both
-- accounts share a currency); between two on-budget accounts neither side has a category.
-- The advisory lock serialises two transactions validating the same transfer, so each sees
-- the other's committed sides.
create function private.check_transfer(p_transfer uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_date date;
  s record;
begin
  perform pg_advisory_xact_lock(4201, hashtext(p_transfer::text));
  select x.date into v_date from public.transfers x where x.id = p_transfer;
  select count(*) as sides, count(distinct d.account_id) as accounts,
         coalesce(sum(d.amount_budget), 0) as net_budget, coalesce(sum(d.amount), 0) as net_native,
         count(distinct d.currency) as currencies, bool_and(d.on_budget) as all_on_budget,
         count(d.category_id) as categorised, count(*) filter (where d.date is distinct from v_date) as off_date
    into s
  from (
    select t.account_id, t.amount, t.amount_budget, t.category_id, t.date, a.currency, a.on_budget
    from public.transactions t join public.accounts a on a.id = t.account_id
    where t.transfer_id = p_transfer and t.deleted_at is null
    union all
    select t.account_id, l.amount, l.amount_budget, l.category_id, t.date, a.currency, a.on_budget
    from public.transaction_lines l
    join public.transactions t on t.id = l.transaction_id
    join public.accounts a on a.id = t.account_id
    where l.transfer_id = p_transfer and t.deleted_at is null and t.is_split
  ) d;

  if s.sides = 0 then
    return;
  end if;
  if s.sides <> 2 then
    raise exception 'transfer % has % live sides; a transfer has exactly two', p_transfer, s.sides
      using errcode = '23514', hint = 'Delete a transfer by soft-deleting both sides in one statement.';
  end if;
  if s.accounts <> 2 then
    raise exception 'transfer % joins an account to itself', p_transfer using errcode = '23514';
  end if;
  if s.off_date > 0 then
    raise exception 'both sides of transfer % must be dated %', p_transfer, v_date using errcode = '23514';
  end if;
  if s.net_budget <> 0 or (s.currencies = 1 and s.net_native <> 0) then
    raise exception 'the sides of transfer % do not net to zero', p_transfer
      using errcode = '23514', hint = 'Edit both sides in one request (save_transfer).';
  end if;
  if s.all_on_budget and s.categorised > 0 then
    raise exception 'transfer % is between two on-budget accounts and cannot have a category', p_transfer
      using errcode = '23514';
  end if;
end $$;

-- A split has two or more lines summing to the parent in both currencies; a row that is not
-- a split has no lines. Soft-deleted parents are not checked.
create function private.check_split(p_txn uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  t record;
  s record;
begin
  perform pg_advisory_xact_lock(4202, hashtext(p_txn::text));
  select x.is_split, x.amount, x.amount_budget, x.deleted_at into t from public.transactions x where x.id = p_txn;
  if not found or t.deleted_at is not null then
    return;
  end if;
  select count(*) as n, coalesce(sum(l.amount), 0) as amount, coalesce(sum(l.amount_budget), 0) as amount_budget
    into s
  from public.transaction_lines l where l.transaction_id = p_txn;
  if not t.is_split then
    if s.n > 0 then
      raise exception 'transaction % has split lines but is not a split', p_txn using errcode = '23514';
    end if;
    return;
  end if;
  if s.n < 2 then
    raise exception 'split % has % line(s); a split has at least two', p_txn, s.n using errcode = '23514';
  end if;
  if s.amount <> t.amount or s.amount_budget <> t.amount_budget then
    raise exception 'the lines of split % do not sum to its amount', p_txn
      using errcode = '23514', hint = 'Save the parent and its lines together (save_split).';
  end if;
end $$;

create function private.transfer_check() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_ids uuid[] := '{}';
  v_id uuid;
begin
  if tg_op in ('UPDATE', 'DELETE') then
    v_ids := v_ids || old.transfer_id;
  end if;
  if tg_op in ('INSERT', 'UPDATE') then
    v_ids := v_ids || new.transfer_id;
    -- re-dating or deleting a split parent moves its transfer lines with it (nested ifs:
    -- transaction_lines has no is_split for PL/pgSQL to resolve)
    if tg_table_name = 'transactions' then
      if new.is_split then
        v_ids := v_ids || array(select l.transfer_id from public.transaction_lines l
                                where l.transaction_id = new.id and l.transfer_id is not null);
      end if;
    end if;
  end if;
  foreach v_id in array coalesce((select array_agg(distinct x) from unnest(v_ids) x where x is not null), '{}') loop
    perform private.check_transfer(v_id);
  end loop;
  return null;
end $$;
create constraint trigger transfer_check after insert or update or delete on public.transactions
  deferrable initially deferred for each row execute function private.transfer_check();
create constraint trigger transfer_check after insert or update or delete on public.transaction_lines
  deferrable initially deferred for each row execute function private.transfer_check();

create function private.line_sum_check() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_table_name = 'transaction_lines' then
    if tg_op in ('UPDATE', 'DELETE') then
      perform private.check_split(old.transaction_id);
    end if;
    if tg_op in ('INSERT', 'UPDATE') then
      perform private.check_split(new.transaction_id);
    end if;
  elsif tg_op = 'INSERT' then
    if new.is_split then
      perform private.check_split(new.id);
    end if;
  elsif tg_op = 'UPDATE' then
    if new.is_split or old.is_split then
      perform private.check_split(new.id);
    end if;
  end if;
  return null;
end $$;
create constraint trigger line_sum_check after insert or update or delete on public.transactions
  deferrable initially deferred for each row execute function private.line_sum_check();
create constraint trigger line_sum_check after insert or update or delete on public.transaction_lines
  deferrable initially deferred for each row execute function private.line_sum_check();

-- 4. Account and category guards ----------------------------------------------------------

-- On- or off-budget is chosen at creation and never flipped (rules §10); the currency is
-- fixed too, because every stored amount_budget depends on it. Holds for postgres as well.
create function private.account_on_budget_immutable() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.on_budget is distinct from old.on_budget then
    raise exception 'an account is on- or off-budget for life; close it and open a new one' using errcode = '23514';
  end if;
  if new.currency is distinct from old.currency then
    raise exception 'an account''s currency cannot change' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger account_on_budget_immutable before update on public.accounts
  for each row execute function private.account_on_budget_immutable();

-- Validation the engine assumes (rules §1, §6): a row or split line in an off-budget account
-- has no category, and a split parent carries none (its lines do). Nested ifs: each table's
-- fields are resolved only in its own branch.
create function private.category_placement_check() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.category_id is null then
    return new;
  end if;
  if tg_table_name = 'transactions' then
    if new.is_split then
      raise exception 'a split carries its categories on its lines' using errcode = '23514';
    end if;
    if exists (select 1 from public.accounts a where a.id = new.account_id and not a.on_budget) then
      raise exception 'rows in off-budget accounts have no category' using errcode = '23514';
    end if;
  elsif exists (select 1 from public.transactions t join public.accounts a on a.id = t.account_id
                where t.id = new.transaction_id and not a.on_budget) then
    raise exception 'split lines in off-budget accounts have no category' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger category_placement_check before insert or update of category_id, account_id, is_split
  on public.transactions for each row execute function private.category_placement_check();
create trigger category_placement_check before insert or update of category_id, transaction_id
  on public.transaction_lines for each row execute function private.category_placement_check();

-- Closing needs a zero balance in both native and budget currency (rules §10, §12).
create function private.account_close_check() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  s record;
begin
  select coalesce(sum(t.amount), 0) as native, coalesce(sum(t.amount_budget), 0) as budget into s
  from public.transactions t where t.account_id = new.id and t.deleted_at is null;
  if s.native <> 0 or s.budget <> 0 then
    raise exception 'account % has a balance of % (native) and % (budget currency) cents; close it at zero',
      new.id, s.native, s.budget
      using errcode = '23514', hint = 'Transfer the money out, then write an FX Adjustment for any budget-currency remainder.';
  end if;
  return new;
end $$;
create trigger account_close_check before update of closed_at on public.accounts
  for each row when (old.closed_at is null and new.closed_at is not null)
  execute function private.account_close_check();

-- Deleting a category first moves every row, line and assignment elsewhere (rules §10); the
-- engine then ignores it. Inflow: Ready to Assign is never deleted.
create function private.category_delete_check() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.is_inflow then
    raise exception 'Inflow: Ready to Assign cannot be deleted' using errcode = '23514';
  end if;
  if exists (select 1 from public.transactions t where t.category_id = new.id and t.deleted_at is null)
     or exists (select 1 from public.transaction_lines l join public.transactions t on t.id = l.transaction_id
                where l.category_id = new.id and t.deleted_at is null)
     or exists (select 1 from public.assignments a where a.category_id = new.id and a.amount <> 0) then
    raise exception 'category % still has transactions or assignments; move them to another category first', new.id
      using errcode = '23514';
  end if;
  return new;
end $$;
create trigger category_delete_check before update of deleted_at on public.categories
  for each row when (old.deleted_at is null and new.deleted_at is not null)
  execute function private.category_delete_check();

-- 5. Bank account mapping -------------------------------------------------------------------

-- A bank account may be mapped only to an account in a budget the connection owner belongs
-- to; a shared budget's joint account syncs through one member's connection (AGENTS.md decision 2).
create function private.bank_account_mapping_check() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (
    select 1
    from public.accounts a
    join public.budget_members m on m.budget_id = a.budget_id
    join public.bank_connections c on c.owner_user_id = m.user_id
    where a.id = new.account_id and c.id = new.connection_id
  ) then
    raise exception 'bank account % can only map to an account in a budget its connection owner belongs to', new.id
      using errcode = '42501';
  end if;
  return new;
end $$;
create trigger bank_account_mapping_check before insert or update of account_id on public.bank_accounts
  for each row when (new.account_id is not null)
  execute function private.bank_account_mapping_check();

-- 6. Audit (decision 9) -----------------------------------------------------------------------

-- One row per change: the whole row on insert and delete, only the changed keys on update
-- (bookkeeping columns ignored), the budget, a jsonb key (trigger arguments name the key
-- columns), the actor and the transaction id. app.skip_audit = 'on' skips rows for bulk loads
-- by postgres or service_role, which then write one 'bulk' row; it is ignored for Claude
-- roles and signed-in users, so neither can write unaudited.
create function private.audit() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_old jsonb;
  v_new jsonb;
  v_row jsonb;
  v_key jsonb := '{}';
  v_budget uuid;
  k text;
begin
  if coalesce(current_setting('app.skip_audit', true), '') = 'on'
     and session_user::text not like 'claude\_%'
     and private.app_user_id() is null then
    return null;
  end if;

  if tg_op = 'INSERT' then
    v_new := to_jsonb(new);
    v_row := v_new;
  elsif tg_op = 'DELETE' then
    v_old := to_jsonb(old);
    v_row := v_old;
  else
    v_row := to_jsonb(new);
    select jsonb_object_agg(o.key, o.value), jsonb_object_agg(o.key, v_row -> o.key)
      into v_old, v_new
    from jsonb_each(to_jsonb(old)) o
    where o.value is distinct from v_row -> o.key
      and o.key not in ('updated_at', 'version', 'last_seen_at');
    if v_old is null then
      return null;
    end if;
  end if;

  foreach k in array tg_argv loop
    v_key := v_key || jsonb_build_object(k, v_row -> k);
  end loop;
  v_budget := case
    when v_row ? 'budget_id' then (v_row ->> 'budget_id')::uuid
    when tg_table_name = 'bank_accounts' then
      (select a.budget_id from public.accounts a where a.id = (v_row ->> 'account_id')::uuid)
  end;

  insert into public.audit_log (budget_id, actor, table_name, row_key, action, old, new)
  values (v_budget, private.actor(), tg_table_name, v_key, lower(tg_op), v_old, v_new);
  return null;
end $$;

create trigger audit after insert or update or delete on public.transactions
  for each row execute function private.audit('id');
create trigger audit after insert or update or delete on public.transaction_lines
  for each row execute function private.audit('id');
create trigger audit after insert or update or delete on public.assignments
  for each row execute function private.audit('category_id', 'month');
create trigger audit after insert or update or delete on public.targets
  for each row execute function private.audit('category_id');
create trigger audit after insert or update or delete on public.categories
  for each row execute function private.audit('id');
create trigger audit after insert or update or delete on public.category_groups
  for each row execute function private.audit('id');
create trigger audit after insert or update or delete on public.accounts
  for each row execute function private.audit('id');
create trigger audit after insert or update or delete on public.payees
  for each row execute function private.audit('id');
create trigger audit after insert or update or delete on public.payee_aliases
  for each row execute function private.audit('id');
create trigger audit after insert or update or delete on public.budget_members
  for each row execute function private.audit('budget_id', 'user_id');
create trigger audit after insert or update or delete on public.bank_accounts
  for each row execute function private.audit('id');

revoke all on function private.bump_version(), private.transfer_partner(uuid, uuid),
  private.price_row(uuid, uuid, date, bigint, bigint, boolean, uuid), private.compute_amount_budget(),
  private.reprice_transfer_partner(), private.line_amount_budget(), private.check_transfer(uuid),
  private.check_split(uuid), private.transfer_check(), private.line_sum_check(),
  private.account_on_budget_immutable(), private.account_close_check(), private.category_delete_check(),
  private.bank_account_mapping_check(), private.audit() from public;
