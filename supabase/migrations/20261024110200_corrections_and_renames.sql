-- Corrections and renames (docs/bank-sync.md §6 "Categories from history (2026-10-24)" and §5
-- "Payee identity (2026-10-24)"; data-model.md §2 category_corrections, §4 rows set_category,
-- set_payee and update_transaction). Same signatures, grants and return values.
--
-- * private.category_corrected(): when a person (or their Claude) changes the category of a row
--   whose source_ref.rule is a history signal (refund, amount_band, history, mcc), the change is a
--   correction: category_corrections gets (budget, row, payee, signal, suggested, chosen), and the
--   row's reason becomes source_ref.corrected {signal, from} (rule, confidence, runner_up and
--   suggestions go, so the review list no longer calls the person's choice a suggestion). A later
--   change of the same row moves the correction to the new choice, or removes it when the row goes
--   back to the suggested category. Choosing a category for a row history could not decide is not
--   a correction; its suggestions go. set_category() and update_transaction() call it; nothing else
--   records corrections (rules, merges, transfers and splits are not a person correcting a row).
-- * private.repoint_payee_keys(): when set_payee() or update_transaction() gives an imported row
--   another payee, the learned keys that row carries (its counterparty key, and its bank text's
--   name key, as any of the import's sources would compute it) move from the old payee to the new
--   one (source 'rename'), so the bank's next row from that counterparty or with that text lands on
--   the payee the person chose. Only learned keys of the old payee: a key another payee holds, and
--   the old payee's own name key, stay (merge_payees() is the answer for two payees that are one).

create function private.category_corrected(p_txn uuid, p_budget uuid, p_payee uuid, p_from uuid, p_to uuid,
                                           p_ref jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_signal text := p_ref ->> 'rule';
  k record;
begin
  if p_from is not distinct from p_to then
    return p_ref;
  end if;
  if v_signal in ('refund', 'amount_band', 'history', 'mcc') and p_from is not null then
    insert into public.category_corrections (budget_id, transaction_id, payee_id, signal, from_category, to_category,
                                             created_by)
    values (p_budget, p_txn, p_payee, v_signal, p_from, p_to, private.actor())
    on conflict (transaction_id) do update
      set signal = excluded.signal, from_category = excluded.from_category, to_category = excluded.to_category,
          payee_id = excluded.payee_id, created_by = excluded.created_by, at = pg_catalog.now();
    return (p_ref - 'rule' - 'confidence' - 'runner_up' - 'suggestions')
           || jsonb_build_object('corrected', jsonb_build_object('signal', v_signal, 'from', p_from));
  end if;
  -- corrected before: the correction follows the person's latest choice
  select x.id, x.from_category into k from public.category_corrections x where x.transaction_id = p_txn;
  if found then
    if p_to is not distinct from k.from_category then
      delete from public.category_corrections where id = k.id;  -- back to the suggestion: no correction
      return p_ref - 'corrected' - 'suggestions';
    end if;
    update public.category_corrections set to_category = p_to, created_by = private.actor(), at = pg_catalog.now()
    where id = k.id;
  end if;
  return case when p_ref ? 'suggestions' then p_ref - 'suggestions' else p_ref end;
end $$;
comment on function private.category_corrected(uuid, uuid, uuid, uuid, uuid, jsonb) is
  'A person''s category change of one row (bank-sync.md §6 "Categories from history"): from a history signal''s category it records a correction and returns the row''s source_ref with source_ref.corrected in place of the suggestion; a corrected row''s later change moves or removes its correction. Called by set_category() and update_transaction().';

create function private.repoint_payee_keys(p_txn uuid, p_to uuid) returns int
language plpgsql security definer set search_path = '' as $$
declare
  t record;
  v_bank text;
  v_n int;
begin
  select x.budget_id, x.account_id, x.payee_id, x.counterparty_key, x.bank_payee_raw, x.import_source into t
  from public.transactions x where x.id = p_txn;
  if not found or t.payee_id is null or p_to is null or t.payee_id = p_to
     or (t.counterparty_key is null and t.bank_payee_raw is null) then
    return 0;
  end if;
  v_bank := private.bank_of_account(t.account_id);
  update public.payee_keys k
  set payee_id = p_to, source = 'rename', last_seen_at = pg_catalog.now()
  where k.budget_id = t.budget_id and k.payee_id = t.payee_id
    and ((k.kind = 'counterparty' and k.key = t.counterparty_key)
         or (k.kind = 'name' and t.bank_payee_raw is not null
             and k.key in (private.payee_key(t.bank_payee_raw, v_bank),
                           private.payee_key(t.bank_payee_raw, t.import_source::text),
                           private.payee_key(t.bank_payee_raw, null))));
  get diagnostics v_n = row_count;
  return v_n;
end $$;
comment on function private.repoint_payee_keys(uuid, uuid) is
  'A row''s learned payee keys (its counterparty key, its bank text''s name key) move from its payee to p_to when a person renames the row (bank-sync.md §5 "Payee identity"); source becomes rename. Returns the keys moved.';

-- set_category ----------------------------------------------------------------------------------------

-- Categorise a transaction or a split line; null clears. Refused on off-budget rows, split
-- parents and either side of a transfer between two on-budget accounts. Changing a history
-- signal's category records a correction (above).
create or replace function public.set_category(p_row uuid, p_category uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  r record;
begin
  perform private.require_user();
  select t.budget_id, t.is_split, t.transfer_id, a.on_budget, false as is_line, t.payee_id, t.category_id, t.source_ref
    into r
  from public.transactions t join public.accounts a on a.id = t.account_id
  where t.id = p_row and t.deleted_at is null and t.budget_id in (select private.my_budget_ids())
  for update of t;
  if not found then
    select l.budget_id, false as is_split, l.transfer_id, a.on_budget, true as is_line, null::uuid as payee_id,
           l.category_id, null::jsonb as source_ref
      into r
    from public.transaction_lines l
    join public.transactions t on t.id = l.transaction_id
    join public.accounts a on a.id = t.account_id
    where l.id = p_row and t.deleted_at is null and l.budget_id in (select private.my_budget_ids());
    if not found then
      raise exception 'no live transaction or split line % in your budgets', p_row using errcode = 'P0002';
    end if;
  end if;
  perform private.require_member(r.budget_id);
  if not r.on_budget then
    raise exception 'rows in off-budget accounts have no category' using errcode = '22023';
  end if;
  if r.is_split then
    raise exception 'a split carries its categories on its lines' using errcode = '22023';
  end if;
  if r.transfer_id is not null
     and exists (select 1 from private.transfer_partner(r.transfer_id, p_row) p
                 where p.on_budget) then
    raise exception 'a transfer between two on-budget accounts has no category' using errcode = '22023';
  end if;
  perform private.require_category(r.budget_id, p_category);
  if r.is_line then
    update public.transaction_lines set category_id = p_category where id = p_row;
  else
    update public.transactions
    set category_id = p_category,
        source_ref = private.category_corrected(p_row, r.budget_id, r.payee_id, r.category_id, p_category, r.source_ref)
    where id = p_row;
  end if;
end $$;
comment on function public.set_category(uuid, uuid) is
  'Categorise a transaction or a split line of one of your budgets; null makes it Uncategorised. Refused on off-budget rows, split parents (categorise their lines) and transfers between two on-budget accounts. Changing the category a history signal suggested records a correction (category_corrections; bank-sync.md §6 "Categories from history"). Claude and the app; audited.';

-- set_payee -------------------------------------------------------------------------------------------

-- Rename a transaction's payee, creating the payee if new; an empty name clears it. The row's
-- learned keys go with it to the new payee (above).
create or replace function public.set_payee(p_txn uuid, p_name text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  t record;
  v_payee uuid;
begin
  perform private.require_user();
  select * into t from private.member_transaction(p_txn);
  perform private.require_member(t.budget_id);
  v_payee := private.payee_by_name(t.budget_id, p_name);
  perform private.repoint_payee_keys(p_txn, v_payee);
  update public.transactions set payee_id = v_payee where id = p_txn;
  return v_payee;
end $$;
comment on function public.set_payee(uuid, text) is
  'Rename a transaction''s payee, creating the payee in its budget when the name is new; an empty name clears it. The row''s learned payee keys (its counterparty, its bank text) move to the new payee, so the bank''s next row like it lands there (bank-sync.md §5 "Payee identity"). Returns the payee id. Claude and the app; audited.';

-- update_transaction ----------------------------------------------------------------------------------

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
  v_ref jsonb;
begin
  perform private.require_user();
  -- the row alone: a concurrent edit, even a move to another account, shows as a new version
  select x.id, x.budget_id, x.account_id, x.date, x.amount, x.amount_budget, x.payee_id, x.transfer_id, x.is_split,
         x.version, x.category_id, x.source_ref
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
  -- a new payee takes the row's learned keys with it; a changed suggestion is a correction
  if v_payee is distinct from t.payee_id then
    perform private.repoint_payee_keys(p_txn, v_payee);
  end if;
  v_ref := private.category_corrected(p_txn, t.budget_id, t.payee_id, t.category_id, p_category, t.source_ref);
  update public.transactions
  set account_id = p_account, date = p_date, amount = p_amount,
      amount_budget = coalesce(v_override, amount_budget),
      amount_budget_overridden = case when v_override is not null then true
                                      when p_account <> t.account_id or p_amount <> t.amount then false
                                      else amount_budget_overridden end,
      payee_id = v_payee, category_id = p_category, memo = nullif(btrim(p_memo), ''),
      cleared = p_cleared, approved = coalesce(p_approved, true), source_ref = v_ref
  where id = p_txn
  returning version into v_version;
  return v_version;
end $$;

comment on function public.update_transaction(uuid, integer, uuid, date, bigint, text, uuid, text, public.cleared_state, boolean, bigint) is
  'The whole editable state of a row, with the version read (EE409 when stale): account, date, amount, payee, category, memo, cleared, approved, budget-currency override. A transfer side''s or split''s account, date and amount stay with save_transfer and save_split. A new payee takes the row''s learned payee keys; changing the category a history signal suggested records a correction (bank-sync.md §5, §6). Returns the new version. The app only.';

revoke all on function private.category_corrected(uuid, uuid, uuid, uuid, uuid, jsonb),
  private.repoint_payee_keys(uuid, uuid) from public;
