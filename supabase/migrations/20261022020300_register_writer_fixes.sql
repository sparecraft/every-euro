-- Fixes to two M1b writers from the independent review (docs/data-model.md §4, §6;
-- budget-rules.md §6, §8, §12). Same signatures, grants and return values.
--
-- update_transaction:
-- * A split's date changes only through save_split (p_date), which reallocates its lines.
--   Here a new date cleared amount_budget_overridden, so in a foreign-currency account the
--   parent was repriced at the new date's rate while its lines kept the old allocation, and
--   check_split refused the commit (the parent's override, if any, was lost as well).
-- * An override is cleared only when the caller changes what was priced (the account or the
--   amount), never on a date change alone: the override is the bank's own conversion of
--   that amount (rules §12), which a new date does not change.
-- * The row is locked alone, then its account is read. Locking through a join to the account
--   made a concurrent move to another account look like a missing row (P0002) instead of a
--   changed one (EE409).
-- * A category on the off-budget side of a transfer whose other side is on-budget is refused
--   with that reason (the category goes on the on-budget side), not as "two on-budget
--   accounts".
--
-- reconcile_account: the rows the cleared balance is summed from are locked FOR UPDATE in the
-- same query that sums them, after the account. Before, a concurrent edit could clear a row
-- (or change one) between the sum and the update to reconciled, leaving a reconciled balance
-- that differs from the bank's. New rows, moves and amount or date changes wait on the account
-- row anyway (the closed-account guard reads it FOR SHARE, member_account holds it FOR UPDATE).

create or replace function public.update_transaction(p_txn uuid, p_version int, p_account uuid, p_date date, p_amount bigint,
                                                     p_payee text, p_category uuid, p_memo text, p_cleared public.cleared_state,
                                                     p_approved boolean default true, p_amount_budget bigint default null)
returns int
language plpgsql security definer set search_path = '' as $$
declare
  t record;
  src record;
  a record;
  v_override bigint;
  v_money_changed boolean;
  v_line_side boolean;
  v_payee uuid;
  v_version int;
begin
  perform private.require_user();
  -- the row alone: a concurrent edit, even a move to another account, shows as a new version
  select x.id, x.budget_id, x.account_id, x.date, x.amount, x.amount_budget, x.payee_id, x.transfer_id, x.is_split,
         x.version
    into t
  from public.transactions x
  where x.id = p_txn and x.deleted_at is null and x.budget_id in (select private.my_budget_ids())
  for update;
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
  select x.on_budget, x.closed_at is not null as closed into src from public.accounts x where x.id = t.account_id;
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
    -- with an on-budget partner, a category is refused here either way, for its own reason
    -- (between two off-budget accounts, the off-budget check below says it)
    if p_category is not null
       and exists (select 1 from private.transfer_partner(t.transfer_id, t.id) p where p.on_budget) then
      raise exception '%', case when src.on_budget
                                then 'a transfer between two on-budget accounts has no category'
                                else 'this side of the transfer is in an off-budget account; '
                                     'its category goes on the on-budget side' end
        using errcode = '22023';
    end if;
  end if;
  if t.is_split then
    if p_category is not null then
      raise exception 'a split carries its categories on its lines' using errcode = '22023';
    end if;
    if p_account <> t.account_id or p_amount <> t.amount or v_override is not null then
      raise exception 'change a split''s account or amount with save_split' using errcode = '22023';
    end if;
    if p_date <> t.date then
      raise exception 'change a split''s date with save_split (p_date), which reallocates its lines'
        using errcode = '22023', hint = 'save_split(p_txn, <its lines, with their ids>, p_date => <new date>)';
    end if;
  end if;
  if p_category is not null and not a.on_budget then
    raise exception 'rows in off-budget accounts have no category' using errcode = '22023';
  end if;
  if v_money_changed and (a.closed or src.closed) then
    raise exception 'a closed account''s balance cannot change' using errcode = '22023';
  end if;
  perform private.require_category(t.budget_id, p_category);

  v_payee := case when p_payee is not distinct from (select p.name from public.payees p where p.id = t.payee_id)
                  then t.payee_id
                  else private.payee_by_name(t.budget_id, p_payee) end;
  update public.transactions
  set account_id = p_account, date = p_date, amount = p_amount,
      amount_budget = coalesce(v_override, amount_budget),
      amount_budget_overridden = case when v_override is not null then true
                                      when p_account <> t.account_id or p_amount <> t.amount then false
                                      else amount_budget_overridden end,
      payee_id = v_payee, category_id = p_category, memo = nullif(btrim(p_memo), ''),
      cleared = p_cleared, approved = coalesce(p_approved, true)
  where id = p_txn
  returning version into v_version;
  return v_version;
end $$;

create or replace function public.reconcile_account(p_account uuid, p_bank_balance bigint, p_as_of date) returns jsonb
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
  select * into a from private.member_account(p_account);  -- locked FOR UPDATE
  perform private.require_member(a.budget_id);
  if a.closed then
    raise exception 'account % is closed', a.name using errcode = '22023';
  end if;
  -- every live row through p_as_of, cleared or not, is locked while it is summed: none can
  -- become cleared, or change, before the update below
  select coalesce(sum(x.amount) filter (where x.cleared <> 'uncleared'), 0) into v_cleared
  from (select t.amount, t.cleared from public.transactions t
        where t.account_id = a.id and t.deleted_at is null and t.date <= p_as_of
        for update) x;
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
