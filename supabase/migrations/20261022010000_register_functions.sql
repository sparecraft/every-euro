-- The register's and the accounts' write functions for the app (M1b): open_account,
-- add_transaction, update_transaction, delete_transaction, reconcile_account,
-- set_offbudget_balance and close_account. Implements docs/data-model.md §4 (writers: security
-- definer, empty search_path, a signed-in user, membership of every referenced row, writes
-- through the ordinary tables so the pricing, transfer, split and audit triggers fire, explicit
-- grants) and §6 (a stale version raises EE409), with docs/budget-rules.md §7 (starting
-- balances), §8 (reconciliation), §9 (off-budget balance updates), §10 (closing) and §12 (the
-- FX Adjustment that closes a foreign account).
--
-- These are the app's only path for plain register edits that carry a version: the column
-- grants on transactions stay (M1a) but cannot compare versions. None is granted to Claude
-- (data-model.md §4: no amounts, dates, accounts or deletes). The adjustment rows match what
-- engine/tests/fixture.ts writes for Examples 23, 24 and 32, which the tests compare.

-- Helpers ---------------------------------------------------------------------------------------

-- An account of one of the caller's budgets, locked (closing, reconciling and balance updates
-- on one account serialise on it), with its budget's currency. Another budget's account is
-- reported exactly like a missing one.
create function private.member_account(p_account uuid)
returns table (id uuid, budget_id uuid, name text, on_budget boolean, currency char(3), closed boolean,
               budget_currency char(3))
language plpgsql security definer set search_path = '' as $$
begin
  return query
    select a.id, a.budget_id, a.name, a.on_budget, a.currency, a.closed_at is not null, b.currency
    from public.accounts a join public.budgets b on b.id = a.budget_id
    where a.id = p_account and a.budget_id in (select private.my_budget_ids())
    for update of a;
  if not found then
    raise exception 'no account % in your budgets', p_account using errcode = 'P0002';
  end if;
end $$;

-- The budget's Inflow: Ready to Assign (one per budget; the bootstrap SQL creates it).
create function private.inflow_category(p_budget uuid) returns uuid
language plpgsql stable security definer set search_path = '' as $$
declare
  v_id uuid;
begin
  select c.id into v_id from public.categories c where c.budget_id = p_budget and c.is_inflow;
  if v_id is null then
    raise exception 'budget % has no Inflow: Ready to Assign category', p_budget
      using errcode = 'P0002', hint = 'Run supabase/seed/prod-bootstrap.sql.example for this budget.';
  end if;
  return v_id;
end $$;

-- A system row the app writes on the user's behalf (rules §7–§9, §12): approved, entered by
-- hand, payee by its YNAB name. A null p_amount_budget lets the pricing trigger compute it.
create function private.write_system_row(p_budget uuid, p_account uuid, p_date date, p_payee text, p_amount bigint,
                                         p_amount_budget bigint, p_kind public.transaction_kind,
                                         p_cleared public.cleared_state, p_category uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
begin
  insert into public.transactions (budget_id, account_id, date, payee_id, amount, amount_budget, amount_budget_overridden,
                                   category_id, kind, cleared, approved, import_source)
  values (p_budget, p_account, p_date, private.payee_by_name(p_budget, p_payee), p_amount, p_amount_budget,
          p_amount_budget is not null, p_category, p_kind, p_cleared, true, 'manual')
  returning id into v_id;
  return v_id;
end $$;

-- Accounts (rules §7, §10) ----------------------------------------------------------------------

-- Open an account, on- or off-budget for life, with its starting balance (rules §7): a row
-- dated the opening date, payee "Starting Balance", cleared, categorised Inflow: Ready to
-- Assign when on-budget (so it is income) and with no category when off-budget. A zero
-- balance writes no row. The currency defaults to the budget's. Returns the account id.
create function public.open_account(p_budget uuid, p_name text, p_kind public.account_kind, p_on_budget boolean,
                                    p_opened_on date, p_balance bigint default 0, p_currency text default null)
returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_name text := nullif(btrim(coalesce(p_name, '')), '');
  v_currency text;
  v_id uuid;
begin
  perform private.require_user();
  perform private.require_member(p_budget);
  if v_name is null then
    raise exception 'an account needs a name' using errcode = '22023';
  end if;
  if p_kind is null or p_on_budget is null or p_opened_on is null then
    raise exception 'an account needs a kind, on- or off-budget, and an opening date' using errcode = '22004';
  end if;
  select coalesce(upper(nullif(btrim(p_currency), '')), b.currency) into v_currency from public.budgets b where b.id = p_budget;
  if v_currency !~ '^[A-Z]{3}$' then
    raise exception 'currency must be a three-letter ISO code, not %', p_currency using errcode = '22023';
  end if;

  insert into public.accounts (budget_id, name, kind, on_budget, currency, opened_on, sort_order)
  values (p_budget, v_name, p_kind, p_on_budget, v_currency, p_opened_on,
          coalesce((select max(a.sort_order) + 1 from public.accounts a where a.budget_id = p_budget), 0))
  returning id into v_id;
  if coalesce(p_balance, 0) <> 0 then
    perform private.write_system_row(p_budget, v_id, p_opened_on, 'Starting Balance', p_balance, null, 'starting_balance',
                                     'cleared', case when p_on_budget then private.inflow_category(p_budget) end);
  end if;
  return v_id;
end $$;

-- Close an account (rules §10, §12). Refused unless the native balance is zero. A foreign
-- account at native zero may still hold a budget-currency remainder (historical rates); it
-- is written off first by an "FX Adjustment" dated p_as_of (default: today in Europe/Dublin):
-- native 0, amount_budget = −balance_budget, Inflow: Ready to Assign on-budget or no category
-- off-budget, so both balances are zero when account_close_check runs. Closed accounts keep
-- their history. Returns {fx_adjustment_id, fx_adjustment} (null and 0 when none was needed).
create function public.close_account(p_account uuid, p_as_of date default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  a record;
  s record;
  v_fx uuid;
begin
  perform private.require_user();
  select * into a from private.member_account(p_account);
  perform private.require_member(a.budget_id);
  if a.closed then
    raise exception 'account % is already closed', a.name using errcode = '22023';
  end if;
  select coalesce(sum(t.amount), 0)::bigint as native, coalesce(sum(t.amount_budget), 0)::bigint as budget into s
  from public.transactions t where t.account_id = a.id and t.deleted_at is null;
  if s.native <> 0 then
    raise exception 'account % has a balance of % cents; move the money out before closing it', a.name, s.native
      using errcode = '23514';
  end if;
  if s.budget <> 0 then
    v_fx := private.write_system_row(a.budget_id, a.id, coalesce(p_as_of, (pg_catalog.now() at time zone 'Europe/Dublin')::date),
                                     'FX Adjustment', 0, -s.budget, 'fx_adjustment', 'cleared',
                                     case when a.on_budget then private.inflow_category(a.budget_id) end);
  end if;
  update public.accounts set closed_at = pg_catalog.now() where id = a.id;
  return jsonb_build_object('fx_adjustment_id', v_fx, 'fx_adjustment', -s.budget);
end $$;

-- Reconciliation (rules §8) ---------------------------------------------------------------------

-- Reconcile an account against the bank's balance on p_as_of (the app passes today), in the
-- account's currency. If it differs from the cleared balance (cleared and reconciled rows
-- dated on or before p_as_of), a "Reconciliation Balance Adjustment" for the difference is
-- written dated p_as_of, reconciled, categorised Inflow: Ready to Assign on-budget and with
-- no category off-budget. Then every cleared row of this account dated on or before p_as_of
-- becomes reconciled; uncleared rows and the other side of any transfer are untouched.
-- Returns {adjustment_id, adjustment, reconciled} (rows newly reconciled, the adjustment
-- not included).
create function public.reconcile_account(p_account uuid, p_bank_balance bigint, p_as_of date) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  a record;
  v_cleared bigint;
  v_diff bigint;
  v_adjustment uuid;
  v_count int;
begin
  perform private.require_user();
  if p_bank_balance is null or p_as_of is null then
    raise exception 'reconciling needs the bank balance and its date' using errcode = '22004';
  end if;
  select * into a from private.member_account(p_account);
  perform private.require_member(a.budget_id);
  if a.closed then
    raise exception 'account % is closed', a.name using errcode = '22023';
  end if;
  select coalesce(sum(t.amount), 0) into v_cleared
  from public.transactions t
  where t.account_id = a.id and t.deleted_at is null and t.cleared <> 'uncleared' and t.date <= p_as_of;
  v_diff := p_bank_balance - v_cleared;
  if v_diff <> 0 then
    v_adjustment := private.write_system_row(a.budget_id, a.id, p_as_of, 'Reconciliation Balance Adjustment', v_diff, null,
                                             'reconciliation_adjustment', 'reconciled',
                                             case when a.on_budget then private.inflow_category(a.budget_id) end);
  end if;
  update public.transactions set cleared = 'reconciled'
  where account_id = a.id and cleared = 'cleared' and date <= p_as_of and deleted_at is null;
  get diagnostics v_count = row_count;
  return jsonb_build_object('adjustment_id', v_adjustment, 'adjustment', v_diff, 'reconciled', v_count);
end $$;

-- Set an off-budget account's balance on p_as_of (rules §9; by hand now, from a broker API in
-- M6): the difference from the balance of the rows dated on or before p_as_of becomes a
-- "Manual Balance Adjustment" row with no category, cleared. No budget number changes. No row
-- when nothing differs. Returns {adjustment_id, adjustment}.
create function public.set_offbudget_balance(p_account uuid, p_balance bigint, p_as_of date) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  a record;
  v_balance bigint;
  v_diff bigint;
  v_adjustment uuid;
begin
  perform private.require_user();
  if p_balance is null or p_as_of is null then
    raise exception 'a balance update needs the balance and its date' using errcode = '22004';
  end if;
  select * into a from private.member_account(p_account);
  perform private.require_member(a.budget_id);
  if a.on_budget then
    raise exception 'account % is on-budget; reconcile it instead (reconcile_account)', a.name using errcode = '22023';
  end if;
  if a.closed then
    raise exception 'account % is closed', a.name using errcode = '22023';
  end if;
  select coalesce(sum(t.amount), 0) into v_balance
  from public.transactions t where t.account_id = a.id and t.deleted_at is null and t.date <= p_as_of;
  v_diff := p_balance - v_balance;
  if v_diff <> 0 then
    v_adjustment := private.write_system_row(a.budget_id, a.id, p_as_of, 'Manual Balance Adjustment', v_diff, null,
                                             'balance_adjustment', 'cleared', null);
  end if;
  return jsonb_build_object('adjustment_id', v_adjustment, 'adjustment', v_diff);
end $$;

-- The register (rules §1, §5, §6, §12; data-model.md decision 10, §6) ----------------------------

-- Add a plain row entered by hand. p_amount is signed (outflows negative) in the account's
-- currency; p_category null is Uncategorised (on-budget) and must be null off-budget;
-- p_amount_budget overrides the budget-currency amount, foreign-currency accounts only.
-- Transfers and splits have their own writers (save_transfer, save_split). Returns the id.
create function public.add_transaction(p_account uuid, p_date date, p_amount bigint, p_payee text default null,
                                       p_category uuid default null, p_memo text default null,
                                       p_cleared public.cleared_state default 'uncleared', p_approved boolean default true,
                                       p_amount_budget bigint default null)
returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  a record;
  v_id uuid;
begin
  perform private.require_user();
  if p_date is null or p_amount is null then
    raise exception 'a transaction needs a date and an amount' using errcode = '22004';
  end if;
  select * into a from private.member_account(p_account);
  perform private.require_member(a.budget_id);
  if a.closed then
    raise exception 'account % is closed', a.name using errcode = '22023';
  end if;
  if p_category is not null and not a.on_budget then
    raise exception 'rows in off-budget accounts have no category' using errcode = '22023';
  end if;
  perform private.require_category(a.budget_id, p_category);
  insert into public.transactions (budget_id, account_id, date, payee_id, amount, amount_budget, amount_budget_overridden,
                                   category_id, memo, cleared, approved, import_source)
  values (a.budget_id, a.id, p_date, private.payee_by_name(a.budget_id, p_payee), p_amount, p_amount_budget,
          p_amount_budget is not null, p_category, nullif(btrim(p_memo), ''), coalesce(p_cleared, 'uncleared'),
          coalesce(p_approved, true), 'manual')
  returning id into v_id;
  return v_id;
end $$;

-- Edit a row: the whole editable state as the form holds it, with the version the client read
-- (a stale version raises EE409 and changes nothing). p_payee is a name (found or created; the
-- current name keeps the current payee); p_category null is Uncategorised; p_amount_budget
-- non-null overrides the budget-currency amount (foreign-currency accounts only), null keeps
-- the stored one when account, date and amount are unchanged and recomputes it otherwise.
-- * A transfer side keeps its account, date and amount here (save_transfer, or save_split for
--   a split's transfer line, edits those); its category follows rules §5.
-- * A split parent keeps its account and amount (save_split edits those) and carries no
--   category; a new date re-dates its transfer lines' partners with it.
-- * Moving a row to or from a closed account, or changing its amount there, is refused.
-- Reconciled rows may be edited (rules §8: the app warns; the audit log records it).
-- Returns the new version.
create function public.update_transaction(p_txn uuid, p_version int, p_account uuid, p_date date, p_amount bigint,
                                          p_payee text, p_category uuid, p_memo text, p_cleared public.cleared_state,
                                          p_approved boolean default true, p_amount_budget bigint default null)
returns int
language plpgsql security definer set search_path = '' as $$
declare
  t record;
  a record;
  v_override bigint;
  v_money_changed boolean;
  v_line_side boolean;
  v_payee uuid;
  v_version int;
begin
  perform private.require_user();
  select x.id, x.budget_id, x.account_id, x.date, x.amount, x.amount_budget, x.amount_budget_overridden, x.payee_id,
         x.transfer_id, x.is_split, x.version, src.on_budget as account_on_budget, src.closed_at is not null as account_closed
    into t
  from public.transactions x join public.accounts src on src.id = x.account_id
  where x.id = p_txn and x.deleted_at is null and x.budget_id in (select private.my_budget_ids())
  for update of x;
  if not found then
    raise exception 'no live transaction % in your budgets', p_txn using errcode = 'P0002';
  end if;
  perform private.require_member(t.budget_id);
  if p_version is distinct from t.version then
    raise exception 'this transaction changed since it was read (version % now, % read)', t.version, p_version
      using errcode = 'EE409', hint = 'Reload the register and try again.';
  end if;
  if p_account is null or p_date is null or p_amount is null or p_cleared is null then
    raise exception 'an edit needs the account, date, amount and cleared state' using errcode = '22004';
  end if;
  select x.id, x.on_budget, x.closed_at is not null as closed into a
  from public.accounts x where x.id = p_account and x.budget_id = t.budget_id;
  if not found then
    raise exception 'account % is not in this budget', p_account using errcode = '23503';
  end if;

  -- an override equal to what is stored, with nothing else moving, is no change
  v_override := case when p_amount_budget is not null
                      and not (p_account = t.account_id and p_date = t.date and p_amount = t.amount
                               and p_amount_budget = t.amount_budget)
                     then p_amount_budget end;
  v_money_changed := p_account <> t.account_id or p_date <> t.date or p_amount <> t.amount or v_override is not null;
  if t.transfer_id is not null then
    v_line_side := exists (select 1 from public.transaction_lines l where l.transfer_id = t.transfer_id);
    if v_money_changed then
      raise exception '%', case when v_line_side
                                then 'this row is the other side of a split''s transfer line; edit the split (save_split)'
                                else 'edit a transfer''s accounts, date and amount with save_transfer' end
        using errcode = '22023';
    end if;
    if p_category is not null
       and exists (select 1 from private.transfer_partner(t.transfer_id, t.id) p where p.on_budget) then
      raise exception 'a transfer between two on-budget accounts has no category' using errcode = '22023';
    end if;
  end if;
  if t.is_split then
    if p_category is not null then
      raise exception 'a split carries its categories on its lines' using errcode = '22023';
    end if;
    if p_account <> t.account_id or p_amount <> t.amount or v_override is not null then
      raise exception 'change a split''s account or amount with save_split' using errcode = '22023';
    end if;
  end if;
  if p_category is not null and not a.on_budget then
    raise exception 'rows in off-budget accounts have no category' using errcode = '22023';
  end if;
  if v_money_changed and (a.closed or t.account_closed) then
    raise exception 'a closed account''s balance cannot change' using errcode = '22023';
  end if;
  perform private.require_category(t.budget_id, p_category);

  v_payee := case when p_payee is not distinct from (select p.name from public.payees p where p.id = t.payee_id)
                  then t.payee_id
                  else private.payee_by_name(t.budget_id, p_payee) end;
  if t.is_split and p_date <> t.date then
    -- the partners of the split's transfer lines follow the parent (on update cascade)
    update public.transfers x set date = p_date
    where x.id in (select l.transfer_id from public.transaction_lines l
                   where l.transaction_id = t.id and l.transfer_id is not null);
  end if;
  update public.transactions
  set account_id = p_account, date = p_date, amount = p_amount,
      amount_budget = coalesce(v_override, amount_budget),
      amount_budget_overridden = case when v_override is not null then true
                                      when p_account <> t.account_id or p_date <> t.date or p_amount <> t.amount then false
                                      else amount_budget_overridden end,
      payee_id = v_payee, category_id = p_category, memo = nullif(btrim(p_memo), ''),
      cleared = p_cleared, approved = coalesce(p_approved, true)
  where id = p_txn
  returning version into v_version;
  return v_version;
end $$;

-- Soft-delete a row with the version the client read (EE409 when stale). Deleting a transfer
-- side deletes both sides (rules §1); deleting a split deletes the partners of its transfer
-- lines. The other side of a split's transfer line is edited through the split. Returns the
-- number of rows deleted.
create function public.delete_transaction(p_txn uuid, p_version int) returns int
language plpgsql security definer set search_path = '' as $$
declare
  t record;
  v_ids uuid[];
  v_count int;
begin
  perform private.require_user();
  select x.id, x.budget_id, x.transfer_id, x.is_split, x.version into t
  from public.transactions x
  where x.id = p_txn and x.deleted_at is null and x.budget_id in (select private.my_budget_ids())
  for update of x;
  if not found then
    raise exception 'no live transaction % in your budgets', p_txn using errcode = 'P0002';
  end if;
  perform private.require_member(t.budget_id);
  if p_version is distinct from t.version then
    raise exception 'this transaction changed since it was read (version % now, % read)', t.version, p_version
      using errcode = 'EE409', hint = 'Reload the register and try again.';
  end if;
  if t.transfer_id is not null
     and exists (select 1 from public.transaction_lines l where l.transfer_id = t.transfer_id) then
    raise exception 'this row is the other side of a split''s transfer line; edit the split (save_split)'
      using errcode = '22023';
  end if;
  v_ids := array(
    select x.id from public.transactions x
    where x.deleted_at is null
      and (x.id = t.id
           or (t.transfer_id is not null and x.transfer_id = t.transfer_id)
           or (t.is_split and x.transfer_id in (select l.transfer_id from public.transaction_lines l
                                                where l.transaction_id = t.id and l.transfer_id is not null))));
  if exists (select 1 from public.transactions x join public.accounts a on a.id = x.account_id
             where x.id = any(v_ids) and a.closed_at is not null) then
    raise exception 'a closed account''s balance cannot change' using errcode = '22023';
  end if;
  update public.transactions x set deleted_at = pg_catalog.now() where x.id = any(v_ids);
  get diagnostics v_count = row_count;
  return v_count;
end $$;

-- Grants ----------------------------------------------------------------------------------------

revoke all on function private.member_account(uuid), private.inflow_category(uuid),
  private.write_system_row(uuid, uuid, date, text, bigint, bigint, public.transaction_kind, public.cleared_state, uuid)
  from public;
revoke all on function public.open_account(uuid, text, public.account_kind, boolean, date, bigint, text),
  public.close_account(uuid, date), public.reconcile_account(uuid, bigint, date),
  public.set_offbudget_balance(uuid, bigint, date),
  public.add_transaction(uuid, date, bigint, text, uuid, text, public.cleared_state, boolean, bigint),
  public.update_transaction(uuid, int, uuid, date, bigint, text, uuid, text, public.cleared_state, boolean, bigint),
  public.delete_transaction(uuid, int) from public;
grant execute on function public.open_account(uuid, text, public.account_kind, boolean, date, bigint, text),
  public.close_account(uuid, date), public.reconcile_account(uuid, bigint, date),
  public.set_offbudget_balance(uuid, bigint, date),
  public.add_transaction(uuid, date, bigint, text, uuid, text, public.cleared_state, boolean, bigint),
  public.update_transaction(uuid, int, uuid, date, bigint, text, uuid, text, public.cleared_state, boolean, bigint),
  public.delete_transaction(uuid, int)
  to authenticated;
