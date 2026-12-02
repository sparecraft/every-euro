-- Transfers in the payee field (docs/bank-sync.md §7 "Transfers in the payee field", §4 step 3;
-- budget-rules.md §5 "Ending a transfer", Example 51; data-model.md §4). Written after a migrated
-- transfer whose money went elsewhere could not be undone in the app: unlink_transfer() had no
-- caller there, and Delete would have removed the bank's row together with the made-up one.
-- * private.confirmed_by_import(): a row the bank or a CSV import confirmed (its money moved):
--   from the bank feed or a CSV, booked or pending, claimed by one, or a YNAB row YNAB had
--   imported from the bank (its import id).
-- * private.end_transfer(): ends a transfer from one side; the other side is deleted when only
--   the transfer made it, else kept as a plain row; re-dated sides get their own date back.
-- * transfer_partners(): what the payee field's "Transfer to/from <account>" offers to link, for
--   the row as saved or as the edit form has it (another amount or date).
-- * set_transfer(): a row becomes a transfer with an account, linked to a row there or with a
--   new other side; undo_transfer(): the row stops being one (the app's).
-- * delete_transaction(): a side the bank or a CSV import confirmed is not deleted with its
--   partner any more (rules §1, §5).
-- * import_rows(): step 3 claims a transfer side the app made (manual or scheduled) within ±4
--   days of its date, not ±1. Otherwise the function is 20261024120000's.

-- 1. Helpers -----------------------------------------------------------------------------------

create function private.confirmed_by_import(p_bank_reference text, p_source_id text, p_source_ref jsonb,
                                            p_import_source public.import_source)
returns boolean
language sql immutable set search_path = '' as $$
  select p_bank_reference is not null
      or coalesce(p_import_source in ('enable_banking', 'csv'), false)  -- a bank or CSV row, pending ones too
      or coalesce(p_source_id, '') like 'csv:%' or coalesce(p_source_ref ? 'csv_id', false)  -- claimed by a CSV
      or coalesce(p_source_ref ->> 'import_id', '') <> ''          -- YNAB had it from the bank
$$;

-- Ends transfer p_transfer from its side p_keep (a transaction or a split line): the parent goes,
-- every side becomes plain, a side the transfer re-dated gets its own date back (the memo note
-- "(dated …)" that linking wrote; never a reconciled row), and the other side is soft-deleted
-- when only the transfer made it: not confirmed by an import, not reconciled. Refused when the
-- other side is in a closed account (rules §10: its balance cannot change). Categories stay:
-- between two on-budget accounts there were none (Uncategorised now); an off-budget transfer's
-- on-budget side keeps its own. The caller has checked membership and locked p_keep.
create function private.end_transfer(p_transfer uuid, p_keep uuid, out partner_id uuid, out partner_deleted boolean)
language plpgsql security definer set search_path = '' as $$
declare
  o record;
begin
  perform 1 from public.transfers x where x.id = p_transfer for update;
  if not found then
    raise exception 'no transfer %', p_transfer using errcode = 'P0002';
  end if;
  select t.id, t.cleared, a.closed_at is not null as closed,
         private.confirmed_by_import(t.bank_reference, t.source_id, t.source_ref, t.import_source) as confirmed
    into o
  from public.transactions t join public.accounts a on a.id = t.account_id
  where t.transfer_id = p_transfer and t.id <> p_keep and t.deleted_at is null
  for update of t;
  if o.closed then
    raise exception 'the other side of this transfer is in a closed account; reopen it first'
      using errcode = '22023';
  end if;
  partner_id := o.id;
  partner_deleted := o.id is not null and not o.confirmed and o.cleared <> 'reconciled';
  update public.transactions t
  set transfer_id = null,
      date = case when t.cleared <> 'reconciled' and t.memo ~ '\(dated \d{4}-\d{2}-\d{2}\)$'
                  then substring(t.memo from '\(dated (\d{4}-\d{2}-\d{2})\)$')::date
                  else t.date end,
      memo = case when t.cleared = 'reconciled' then t.memo
                  else nullif(regexp_replace(coalesce(t.memo, ''), '\s*\(dated \d{4}-\d{2}-\d{2}\)$', ''), '') end
  where t.transfer_id = p_transfer;
  update public.transaction_lines set transfer_id = null where transfer_id = p_transfer;
  delete from public.transfers where id = p_transfer;
  if partner_deleted then
    update public.transactions set deleted_at = pg_catalog.now() where id = o.id;
  end if;
end $$;

-- 2. transfer_partners -------------------------------------------------------------------------

-- What the payee field's "Transfer to/from <account>" offers to link for one row of the caller's
-- budgets: live plain rows in the budget's other open accounts of the same currency, the opposite
-- amount, bank date (else date) within ±4 days of the row's, not in a transfer; booked, pending
-- and typed by hand alike. p_amount and p_date stand in for the row's own while the edit form
-- changes them (set_transfer then sees the saved values). Closest date first, at most 50.
create function public.transfer_partners(p_txn uuid, p_amount bigint default null, p_date date default null)
returns table (id uuid, date date, bank_date date, account_id uuid, account_name text, payee_name text,
               bank_payee_raw text, amount bigint, amount_budget bigint, memo text, category_id uuid,
               category_name text, pending boolean, from_bank boolean)
language plpgsql stable security definer set search_path = '' as $$
declare
  v_budget uuid;
begin
  perform private.require_user();
  select t.budget_id into v_budget from public.transactions t
  where t.id = p_txn and t.deleted_at is null and t.budget_id in (select private.my_budget_ids());
  if not found then
    raise exception 'no live transaction % in your budgets', p_txn using errcode = 'P0002';
  end if;
  perform private.require_member(v_budget);
  return query
    select c.id, c.date, c.bank_date, c.account_id, a.name, p.name, c.bank_payee_raw, c.amount, c.amount_budget, c.memo,
           c.category_id, k.name, c.bank_status is not distinct from 'pending',
           private.confirmed_by_import(c.bank_reference, c.source_id, c.source_ref, c.import_source)
    from public.transactions r
    join public.accounts ra on ra.id = r.account_id
    join public.transactions c on c.budget_id = r.budget_id and c.account_id <> r.account_id
    join public.accounts a on a.id = c.account_id
    left join public.payees p on p.id = c.payee_id
    left join public.categories k on k.id = c.category_id
    cross join lateral (select coalesce(p_amount, r.amount) as amount,
                               coalesce(p_date, r.bank_date, r.date) as day) f
    where r.id = p_txn and f.amount <> 0
      and c.deleted_at is null and c.kind = 'normal' and not c.is_split and c.transfer_id is null
      and a.closed_at is null and a.currency = ra.currency and c.amount = -f.amount
      and coalesce(c.bank_date, c.date) between f.day - 4 and f.day + 4
    order by abs(coalesce(c.bank_date, c.date) - f.day), c.created_at, c.id
    limit 50;
end $$;

-- 3. set_transfer and undo_transfer -------------------------------------------------------------

-- Makes row p_txn a transfer with account p_account (rules §5): linked to p_partner, a plain row
-- there (same currency: the opposite amount; another currency: the opposite way), dated as
-- link_transfer dates it, or with none a new other side there, typed by hand and uncleared, on
-- the row's date (p_other_amount, positive, says what moves there when the currencies differ).
-- A row that is a transfer with another account, or with another row there, is ended first as
-- undo_transfer ends it; one that is already this transfer only takes p_category. p_category goes
-- on the on-budget side of an on/off-budget transfer and must be null otherwise. The row and a
-- linked partner become approved and leave the review list's "possible transfer". Returns
-- {transfer_id, partner_id, created, version}.
create function public.set_transfer(p_txn uuid, p_version int, p_account uuid, p_partner uuid default null,
                                    p_category uuid default null, p_other_amount bigint default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  t record;
  o record;
  p record;
  v_cur record;
  v_transfer uuid;
  v_out_date date;
  v_partner uuid;
  v_created boolean := false;
  v_one_off boolean;
begin
  perform private.require_user();
  select x.id, x.budget_id, x.account_id, x.date, x.amount, x.transfer_id, x.is_split, x.kind, x.version,
         a.on_budget, a.currency, a.closed_at is not null as closed
    into t
  from public.transactions x join public.accounts a on a.id = x.account_id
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
  if t.kind <> 'normal' or t.is_split then
    raise exception 'only a plain row can be a transfer' using errcode = '22023';
  end if;
  if t.amount = 0 then
    raise exception 'a transfer moves money; this row''s amount is zero' using errcode = '22023';
  end if;
  if t.closed then
    raise exception 'a closed account''s rows cannot change' using errcode = '22023';
  end if;
  select a.id, a.on_budget, a.currency, a.closed_at is not null as closed into o
  from public.accounts a where a.id = p_account and a.budget_id = t.budget_id;
  if not found then
    raise exception 'account % is not in this budget', p_account using errcode = '23503';
  end if;
  if o.id = t.account_id then
    raise exception 'a transfer never joins an account to itself' using errcode = '22023';
  end if;
  if o.closed then
    raise exception 'account % is closed', p_account using errcode = '22023';
  end if;
  v_one_off := t.on_budget <> o.on_budget;
  if p_category is not null and not v_one_off then
    raise exception 'only a transfer between an on-budget and an off-budget account has a category' using errcode = '22023';
  end if;
  perform private.require_category(t.budget_id, p_category);

  if t.transfer_id is not null then
    if exists (select 1 from public.transaction_lines l where l.transfer_id = t.transfer_id) then
      raise exception 'this row is the other side of a split''s transfer line; edit the split (save_split)'
        using errcode = '22023';
    end if;
    select x.id, x.account_id into v_cur from public.transactions x
    where x.transfer_id = t.transfer_id and x.id <> t.id and x.deleted_at is null;
    if v_cur.account_id = p_account and (p_partner is null or p_partner = v_cur.id) then
      update public.transactions x
      set category_id = case when a.on_budget and v_one_off then p_category end,
          approved = case when x.id = t.id then true else x.approved end
      from public.accounts a
      where a.id = x.account_id and x.transfer_id = t.transfer_id and x.deleted_at is null;
      return jsonb_build_object('transfer_id', t.transfer_id, 'partner_id', v_cur.id, 'created', false,
                                'version', (select x.version from public.transactions x where x.id = p_txn));
    end if;
    perform private.end_transfer(t.transfer_id, t.id);
    select x.date into v_out_date from public.transactions x where x.id = p_txn;
    t.date := v_out_date;
  end if;

  if p_partner is not null then
    select x.id, x.account_id, x.amount, x.date, x.transfer_id, x.is_split, x.kind into p
    from public.transactions x
    where x.id = p_partner and x.budget_id = t.budget_id and x.deleted_at is null
    for update of x;
    if not found then
      raise exception 'no live transaction % in this budget', p_partner using errcode = 'P0002';
    end if;
    if p.account_id <> p_account then
      raise exception 'that row is not in the account chosen' using errcode = '22023';
    end if;
    if p.transfer_id is not null or p.is_split or p.kind <> 'normal' then
      raise exception 'only plain rows that are not already transfers can be linked' using errcode = '22023';
    end if;
    if o.currency = t.currency and p.amount + t.amount <> 0 then
      raise exception 'the amounts must be equal and opposite' using errcode = '22023';
    end if;
    if o.currency <> t.currency and (p.amount < 0) = (t.amount < 0) then
      raise exception 'one row must be an outflow and the other an inflow' using errcode = '22023';
    end if;
    v_out_date := case when t.amount < 0 then t.date else p.date end;
    if exists (select 1 from public.transactions x
               where x.id in (t.id, p.id) and x.cleared = 'reconciled' and x.date <> v_out_date) then
      raise exception 'a reconciled row keeps its date; this transfer would move it to %', v_out_date
        using errcode = '22023';
    end if;
    insert into public.transfers (budget_id, date) values (t.budget_id, v_out_date) returning id into v_transfer;
    update public.transactions x
    set transfer_id = v_transfer,
        date = v_out_date,
        memo = case when x.date <> v_out_date
                    then concat_ws(' ', x.memo, '(dated ' || to_char(x.date, 'YYYY-MM-DD') || ')')
                    else x.memo end,
        category_id = case when a.on_budget and v_one_off then p_category end,
        approved = true,
        needs_review = case when x.needs_review = 'transfer_ambiguous' then null else x.needs_review end
    from public.accounts a
    where a.id = x.account_id and x.id in (t.id, p.id);
    v_partner := p.id;
  else
    if o.currency <> t.currency and (p_other_amount is null or p_other_amount <= 0) then
      raise exception 'say what moves in the % account (p_other_amount, positive)', o.currency using errcode = '22023';
    end if;
    if o.currency = t.currency and p_other_amount is not null and p_other_amount <> abs(t.amount) then
      raise exception 'same-currency sides move the same amount' using errcode = '22023';
    end if;
    insert into public.transfers (budget_id, date) values (t.budget_id, t.date) returning id into v_transfer;
    update public.transactions x
    set transfer_id = v_transfer,
        category_id = case when t.on_budget and v_one_off then p_category end,
        approved = true,
        needs_review = case when x.needs_review = 'transfer_ambiguous' then null else x.needs_review end
    where x.id = t.id;
    insert into public.transactions (budget_id, account_id, date, amount, category_id, transfer_id, cleared, approved,
                                     import_source)
    values (t.budget_id, o.id, t.date,
            case when o.currency = t.currency then -t.amount
                 when t.amount < 0 then p_other_amount else -p_other_amount end,
            case when o.on_budget and v_one_off then p_category end, v_transfer, 'uncleared', true, 'manual')
    returning id into v_partner;
    v_created := true;
  end if;
  return jsonb_build_object('transfer_id', v_transfer, 'partner_id', v_partner, 'created', v_created,
                            'version', (select x.version from public.transactions x where x.id = p_txn));
end $$;

-- Ends row p_txn's transfer (rules §5 "Ending a transfer"): the row stays, as a plain row; the
-- other side goes when only the transfer made it, else stays as a plain row (private.end_transfer).
-- Refused when a split line is in the transfer (the split sheet edits those) or when either side
-- is in a closed account. Returns
-- {version, date, partner_id, partner_deleted}.
create function public.undo_transfer(p_txn uuid, p_version int) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  t record;
  e record;
  r record;
begin
  perform private.require_user();
  select x.id, x.budget_id, x.transfer_id, x.version, a.closed_at is not null as closed into t
  from public.transactions x join public.accounts a on a.id = x.account_id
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
  if t.transfer_id is null then
    raise exception 'this row is not a transfer' using errcode = '22023';
  end if;
  if exists (select 1 from public.transaction_lines l where l.transfer_id = t.transfer_id) then
    raise exception 'this row is the other side of a split''s transfer line; edit the split (save_split)'
      using errcode = '22023';
  end if;
  if t.closed then
    raise exception 'a closed account''s rows cannot change' using errcode = '22023';
  end if;
  select * into e from private.end_transfer(t.transfer_id, t.id);
  select x.version, x.date into r from public.transactions x where x.id = p_txn;
  return jsonb_build_object('version', r.version, 'date', r.date, 'partner_id', e.partner_id,
                            'partner_deleted', e.partner_deleted);
end $$;

-- 4. delete_transaction: a confirmed partner stays ---------------------------------------------------

-- Soft-deletes a row with the version read (EE409 when stale). A transfer side ends its transfer
-- first and a split ends its transfer lines' (private.end_transfer): the other side goes with it
-- unless the bank or a CSV import confirmed it, or it is reconciled, and then stays as a plain row.
-- Returns the rows deleted. Otherwise as 20261022010000's.
create or replace function public.delete_transaction(p_txn uuid, p_version int) returns int
language plpgsql security definer set search_path = '' as $$
declare
  t record;
  line record;
  e record;
  v_count int := 1;
begin
  perform private.require_user();
  select x.id, x.budget_id, x.account_id, x.transfer_id, x.is_split, x.version into t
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
  -- the row and every side that would go with it: none may be in a closed account (rules §10)
  if exists (
       select 1 from public.transactions x join public.accounts a on a.id = x.account_id
       where x.deleted_at is null and a.closed_at is not null
         and (x.id = t.id
              or (t.transfer_id is not null and x.transfer_id = t.transfer_id)
              or (t.is_split and x.transfer_id in (select l.transfer_id from public.transaction_lines l
                                                   where l.transaction_id = t.id and l.transfer_id is not null)))) then
    raise exception 'a closed account''s balance cannot change' using errcode = '22023';
  end if;
  if t.transfer_id is not null then
    select * into e from private.end_transfer(t.transfer_id, t.id);
    v_count := v_count + e.partner_deleted::int;
  end if;
  if t.is_split then
    for line in
      select x.id, x.transfer_id from public.transaction_lines x
      where x.transaction_id = t.id and x.transfer_id is not null
    loop
      select * into e from private.end_transfer(line.transfer_id, line.id);
      v_count := v_count + e.partner_deleted::int;
    end loop;
  end if;
  update public.transactions x set deleted_at = pg_catalog.now() where x.id = t.id;
  return v_count;
end $$;

-- 5. Grants -------------------------------------------------------------------------------------------

revoke all on function private.confirmed_by_import(text, text, jsonb, public.import_source), private.end_transfer(uuid, uuid)
  from public;
revoke all on function public.transfer_partners(uuid, bigint, date), public.set_transfer(uuid, int, uuid, uuid, uuid, bigint),
  public.undo_transfer(uuid, int) from public;
grant execute on function public.transfer_partners(uuid, bigint, date) to authenticated, claude_reader;
grant execute on function public.set_transfer(uuid, int, uuid, uuid, uuid, bigint), public.undo_transfer(uuid, int)
  to authenticated;

comment on function public.transfer_partners(uuid, bigint, date) is
  'What the payee field''s "Transfer to/from <account>" offers to link for a row (bank-sync.md §7 "Transfers in the payee field"): live plain rows in the budget''s other open accounts of the same currency, the opposite amount, bank date (else date) within ±4 days, not in a transfer; booked, pending and typed by hand alike, with category, pending and from_bank. p_amount and p_date stand in for the row''s own while the edit form changes them. Closest date first, at most 50. Claude and the app.';
comment on function public.set_transfer(uuid, int, uuid, uuid, uuid, bigint) is
  'Make a row a transfer with an account (budget-rules.md §5; bank-sync.md §7 "Transfers in the payee field"): linked to p_partner there, or with none a new other side typed by hand (p_other_amount across currencies). A transfer with another account or row is ended first, as undo_transfer ends it. p_category on the on-budget side of an on/off-budget transfer only. EE409 on a stale version. Returns {transfer_id, partner_id, created, version}. The app only.';
comment on function public.undo_transfer(uuid, int) is
  'End a row''s transfer (budget-rules.md §5 "Ending a transfer", Example 51): the row becomes plain; the other side is deleted when only the transfer made it (no bank feed, CSV or YNAB bank import confirmed it, not reconciled), else stays as a plain row; re-dated sides get their own date back; refused when a side is in a closed account. EE409 on a stale version. Returns {version, date, partner_id, partner_deleted}. The app only.';
comment on function public.delete_transaction(uuid, integer) is
  'Soft-delete a row with the version read (EE409 when stale); a transfer deletes the other side too and a split the partners of its transfer lines, unless the bank or a CSV import confirmed them or they are reconciled: those stay as plain rows (budget-rules.md §5 "Ending a transfer"). Returns the rows deleted. The app only.';

-- 6. import_rows: step 3 claims an app-made transfer side within ±4 days ------------------------------

create or replace function public.import_rows(p_batch uuid, p_rows jsonb, p_commit boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_caller text := private.import_caller();
  v_spec jsonb;
  v_rows jsonb;
  v_today date;
  v_new_batch boolean := false;
  v_budget uuid;
  v_account uuid;
  v_source public.import_source;
  acct record;
  r record;
  t record;
  bad record;
  v_payee_norm text;
  v_sid text;
  v_ref text;
  v_pkey text;
  v_key text;
  v_prefix text;
  v_id uuid;
  v_twin uuid;
  v_twin_is_bank boolean;
  v_link uuid;
  v_amount_budget bigint;
  v_rules record;
  v_held_reason text;
  v_claimed uuid[] := '{}';
  v_touched uuid[] := '{}';
  v_linked uuid[] := '{}';
  v_hits uuid[] := '{}';
  v_held_keys text[];
  v_dismissed_keys text[];
  v_cands uuid[];
  v_held_rows jsonb := '[]';
  n_rows int := 0; n_new int := 0; n_pending int := 0; n_dup int := 0; n_matched int := 0; n_reverted int := 0;
  n_skipped int := 0; n_held int := 0; n_transfers int := 0; n_ambiguous int := 0; n_auto int := 0;
  v_result jsonb;
  v_ptsb boolean := false;
  v_batch_refs text[] := '{}';
  v_dup_of uuid;
  n_possible int := 0;
  v_dup_lines int[] := '{}';
  v_payee_source text;
  n_suggested int := 0;
begin
  if p_batch is null then
    raise exception 'p_batch is required' using errcode = '22004';
  end if;
  v_spec := case jsonb_typeof(p_rows) when 'array' then jsonb_build_object('rows', p_rows) when 'object' then p_rows end;
  v_rows := v_spec -> 'rows';
  if v_rows is null or jsonb_typeof(v_rows) <> 'array' then
    raise exception 'p_rows must be an array of rows or {today, account_id, file_name, rows}' using errcode = '22023';
  end if;
  v_today := coalesce((v_spec ->> 'today')::date, (pg_catalog.now() at time zone 'Europe/Dublin')::date);

  -- the batch, or a new one for an account
  select x.budget_id, x.account_id, x.source, x.status into t from public.import_batches x where x.id = p_batch for update;
  if found then
    if v_caller = 'user' and t.budget_id not in (select private.my_budget_ids()) then
      raise exception 'no import batch % in your budgets', p_batch using errcode = 'P0002';
    end if;
    if t.status <> 'preview' then
      raise exception 'import batch % is already %; start a new one', p_batch, t.status using errcode = '22023';
    end if;
    v_budget := t.budget_id;
    v_account := t.account_id;
    v_source := t.source;
  else
    v_new_batch := true;
    v_account := nullif(v_spec ->> 'account_id', '')::uuid;
    v_source := coalesce(nullif(v_spec ->> 'source', ''), 'csv')::public.import_source;
    if v_source not in ('csv', 'manual') then
      raise exception 'a % batch is created by its job before importing', v_source using errcode = '22023';
    end if;
    select a.budget_id into v_budget from public.accounts a
    where a.id = v_account and (v_caller <> 'user' or a.budget_id in (select private.my_budget_ids()));
    if not found then
      raise exception 'no account % in your budgets', v_account using errcode = 'P0002';
    end if;
  end if;
  if v_caller = 'user' then
    perform private.require_member(v_budget);
  end if;
  if v_account is null then
    raise exception 'import batch % names no account', p_batch using errcode = '22023';
  end if;
  if v_source = 'broker_api' then
    raise exception 'broker balances are adjustments, not rows (rules §9)' using errcode = '22023';
  end if;
  select a.id, a.on_budget, a.currency, greatest(a.opened_on, a.cutover_on) as holds_before, a.closed_at,
         b.currency as budget_currency into acct
  from public.accounts a join public.budgets b on b.id = a.budget_id where a.id = v_account;
  if acct.closed_at is not null then
    raise exception 'the account is closed; nothing can be imported into it' using errcode = '22023';
  end if;
  -- the payee text is cleaned for the account's bank when a feed names it (bank-sync.md §5)
  v_payee_source := coalesce(private.bank_of_account(v_account), v_source::text);

  -- every row must be a normalised row
  select x.n, x.e into bad from jsonb_array_elements(v_rows) with ordinality x(e, n)
  where not (jsonb_typeof(x.e) = 'object'
             and coalesce(x.e ->> 'date', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
             and jsonb_typeof(x.e -> 'amount') = 'number' and (x.e ->> 'amount') ~ '^-?[0-9]{1,15}$'
             and coalesce(x.e ->> 'status', 'booked') in ('booked', 'pending', 'reverted')
             and (x.e ->> 'transaction_date' is null or x.e ->> 'transaction_date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')
             and (x.e ->> 'counterparty_key' is null or x.e ->> 'counterparty_key' ~ '^[0-9a-f]{16}$')
             and (x.e ->> 'merchant_category_code' is null or x.e ->> 'merchant_category_code' ~ '^[0-9]{4}$'))
  limit 1;
  if found then
    raise exception 'row % is not a normalised row (date YYYY-MM-DD, amount in whole cents, status booked, pending or reverted, a counterparty_key of 16 hex characters, a merchant_category_code of 4 digits)',
      coalesce(bad.e ->> 'line', bad.n::text) using errcode = '22023';
  end if;
  select x.n, x.e into bad from jsonb_array_elements(v_rows) with ordinality x(e, n)
  where upper(nullif(x.e ->> 'currency', '')) is distinct from acct.currency and nullif(x.e ->> 'currency', '') is not null
  limit 1;
  if found then
    raise exception 'row % is in %, the account in %; choose the account that holds this currency',
      coalesce(bad.e ->> 'line', bad.n::text), upper(bad.e ->> 'currency'), acct.currency using errcode = '22023';
  end if;

  -- Enable Banking rows (M3a): a booked row carries the eb: reference its job computed
  -- (bank-sync.md §4 step 1), a pending one none, because its §4.4 key is computed here and a
  -- reference would stop the booked row from converting it (step 2). Reverted is CSV only.
  if v_source = 'enable_banking' then
    select x.n, x.e into bad from jsonb_array_elements(v_rows) with ordinality x(e, n)
    where case coalesce(x.e ->> 'status', 'booked')
            when 'booked' then coalesce(x.e ->> 'bank_reference', '') not like 'eb:%'
            when 'pending' then x.e ->> 'bank_reference' is not null
            else true end
    limit 1;
    if found then
      raise exception 'bank row % needs an eb: reference when booked and none when pending (reverted rows are CSV only)',
        coalesce(bad.e ->> 'line', bad.n::text) using errcode = '22023';
    end if;
  end if;

  -- PTSB (bank-sync.md §4 step 1, M3b): Enable Banking synthesises PTSB's references, so an unseen
  -- one may name a row already imported under another reference. The references this batch
  -- lists are never such a row: the bank listed that row too.
  if v_source = 'enable_banking' then
    v_ptsb := exists (select 1 from public.bank_accounts ba join public.bank_connections c on c.id = ba.connection_id
                      where ba.account_id = v_account and private.is_ptsb(c.aspsp_name));
    v_batch_refs := array(select x.e ->> 'bank_reference' from jsonb_array_elements(v_rows) x(e)
                          where nullif(x.e ->> 'bank_reference', '') is not null);
  end if;

  perform pg_advisory_xact_lock(4203, hashtext(v_budget::text));
  -- the keys of this account's rows still held from earlier uploads (resolved when they arrive)
  v_held_keys := array(select br.payload ->> 'key' from public.bank_rows br
                       join public.import_batches ib on ib.id = br.import_batch_id
                       where ib.account_id = v_account and br.transaction_id is null and br.held_reason is not null
                         and br.held_reason <> 'dismissed');
  -- the keys of rows a person said are already in the budget (resolve_held_row): duplicates from now on
  v_dismissed_keys := array(select br.payload ->> 'key' from public.bank_rows br
                            join public.import_batches ib on ib.id = br.import_batch_id
                            where ib.account_id = v_account and br.held_reason = 'dismissed');

  begin  -- a savepoint: a dry run ends by rolling it back
    if v_new_batch then
      insert into public.import_batches (id, budget_id, account_id, source, file_name, created_by)
      values (p_batch, v_budget, v_account, v_source, nullif(left(v_spec ->> 'file_name', 200), ''), private.actor());
    end if;

    for r in
      with x as (
        select e, n, coalesce(nullif(e ->> 'line', '')::int, n::int) as line, (e ->> 'date')::date as day,
               (e ->> 'transaction_date')::date as tday, (e ->> 'amount')::bigint as amount,
               coalesce(e ->> 'status', 'booked') as status, coalesce((e ->> 'fee')::boolean, false) as fee,
               nullif(btrim(e ->> 'payee_raw'), '') as payee_raw, nullif(btrim(e ->> 'memo'), '') as memo,
               nullif(e ->> 'bank_reference', '') as bank_reference, nullif(e ->> 'source_id', '') as source_id,
               public.normalise_payee(e ->> 'payee_raw') as payee_norm,
               left(pg_catalog.md5(btrim(regexp_replace(coalesce(e ->> 'payee_raw', ''), '[ \t\r\n]+', ' ', 'g'))), 8) as payee_tag,
               upper(nullif(btrim(e ->> 'original_currency'), '')) as orig_ccy,
               nullif(e ->> 'counterparty_key', '') as counterparty_key,
               nullif(e ->> 'merchant_category_code', '') as mcc
        from jsonb_array_elements(v_rows) with ordinality as j(e, n)
      )
      select x.*,
             row_number() over (partition by x.status, x.day, x.amount, x.payee_tag, x.fee order by x.n) as occ,
             row_number() over (partition by x.status, coalesce(x.tday, x.day), x.amount, x.payee_norm order by x.n) as occ_pending
      from x
      order by case x.status when 'pending' then 0 when 'reverted' then 1 else 2 end, x.n
    loop
      n_rows := n_rows + 1;
      -- amount 0 moves no money (a card check): never a row, never held
      if r.amount = 0 then
        n_skipped := n_skipped + 1;
        continue;
      end if;
      v_payee_norm := coalesce(r.payee_norm, '');
      v_ref := r.bank_reference;
      v_sid := case when v_source = 'csv' and r.status = 'booked'
                    then format('csv:%s:%s:%s:%s:%s', v_account, to_char(r.day, 'YYYY-MM-DD'), r.amount, r.payee_tag, r.occ)
                         || case when r.fee then ':fee' else '' end
                    else r.source_id end;
      v_prefix := format('p:%s:%s:%s:%s:', v_account, to_char(coalesce(r.tday, r.day), 'YYYY-MM-DD'), r.amount, v_payee_norm);
      v_pkey := case when r.status = 'pending' then v_prefix || r.occ_pending end;
      v_key := coalesce(v_ref, v_sid, v_pkey, format('r:%s:%s:%s:%s', r.status, to_char(r.day, 'YYYY-MM-DD'), r.amount, r.occ));
      v_held_reason := null;
      v_id := null;
      v_dup_of := null;

      -- reverted: the pending twin goes (Revolut REVERTED, bank-sync.md §4 CSV rows)
      if r.status = 'reverted' then
        select x.id, x.transfer_id into t from public.transactions x
        where x.account_id = v_account and x.deleted_at is null and x.bank_status = 'pending'
          and left(x.pending_key, length(v_prefix)) = v_prefix and x.id <> all(v_claimed)
          and x.import_batch_id is distinct from p_batch
        order by x.created_at, x.id limit 1
        for update;
        if found then
          if t.transfer_id is null then
            update public.transactions set deleted_at = pg_catalog.now() where id = t.id;
          else
            update public.transactions set needs_review = 'bank_reverted' where id = t.id;
          end if;
          v_claimed := v_claimed || t.id;
          n_reverted := n_reverted + 1;
        else
          n_skipped := n_skipped + 1;
        end if;
        continue;
      end if;

      if r.day > v_today then
        v_held_reason := 'future_date';
      else
        -- 1. exact id
        if v_ref is not null then
          select x.id, x.amount, x.is_split, x.transfer_id into t from public.transactions x
          where x.account_id = v_account and x.bank_reference = v_ref for update;
          if found then
            update public.transactions x
            set bank_memo = coalesce(r.memo, x.bank_memo), bank_date = r.day, last_seen_at = pg_catalog.now(),
                amount = case when t.is_split or t.transfer_id is not null then x.amount else r.amount end,
                amount_budget_overridden = case when x.amount <> r.amount and not t.is_split and t.transfer_id is null
                                                then false else x.amount_budget_overridden end,
                needs_review = case when x.amount <> r.amount and (t.is_split or t.transfer_id is not null)
                                    then 'bank_amount_changed' else x.needs_review end
            where x.id = t.id and x.deleted_at is null
              and (x.bank_memo, x.bank_date, x.amount) is distinct from (coalesce(r.memo, x.bank_memo), r.day, r.amount);
            v_id := t.id;
          end if;
        end if;
        if v_id is null and v_ref is not null and v_source = 'enable_banking' then
          -- a reference the person confirmed repeats a row (resolve_possible_duplicate): that row
          select br.transaction_id into v_id from public.bank_rows br
          join public.import_batches ib on ib.id = br.import_batch_id
          where ib.account_id = v_account and br.held_reason = 'possible_duplicate' and br.transaction_id is not null
            and br.payload ->> 'key' = v_ref
          limit 1;
        end if;
        if v_id is null and v_sid is not null then
          select x.id into v_id from public.transactions x where x.account_id = v_account and x.source_id = v_sid;
          if v_id is null then
            select x.id into v_id from public.transactions x
            where x.account_id = v_account and x.source_ref ? 'csv_id' and x.source_ref ->> 'csv_id' = v_sid
            limit 1;
          end if;
        end if;
        if v_id is null and v_pkey is not null then
          select x.id, x.deleted_at, x.last_seen_at into t from public.transactions x
          where x.account_id = v_account and x.pending_key = v_pkey;
          if found then
            v_id := t.id;
            if t.deleted_at is null and (t.last_seen_at is null or (t.last_seen_at at time zone 'Europe/Dublin')::date < v_today) then
              update public.transactions set last_seen_at = pg_catalog.now() where id = t.id;
            end if;
          else
            select x.id into v_id from public.transactions x
            where x.account_id = v_account and x.source_ref ? 'pending_key' and x.source_ref ->> 'pending_key' = v_pkey
            limit 1;
          end if;
        end if;
        if v_id is not null then
          n_dup := n_dup + 1;
          v_dup_lines := v_dup_lines || r.line;
          v_claimed := v_claimed || v_id;
          if v_key = any(v_held_keys) then
            update public.bank_rows br set transaction_id = v_id
            from public.import_batches ib
            where ib.id = br.import_batch_id and ib.account_id = v_account and br.transaction_id is null
              and br.held_reason is not null and br.payload ->> 'key' = v_key;
          end if;
          continue;
        end if;
        -- a row the person said is already in the budget comes back (a re-consent, the sync overlap)
        if v_key = any(v_dismissed_keys) then
          n_dup := n_dup + 1;
          v_dup_lines := v_dup_lines || r.line;
          continue;
        end if;

        -- 2. a pending twin, 3. an unlinked twin (booked rows; a manual batch claims nothing). A
        -- split parent is one row of its total: claimed by it, exactly (its lines keep their sum)
        v_twin := null;
        if r.status = 'booked' and v_source <> 'manual' then
          select x.id into v_twin from public.transactions x
          where x.account_id = v_account and x.deleted_at is null and x.bank_status = 'pending'
            and x.kind = 'normal'
            and (x.amount = r.amount
                 or (r.orig_ccy is not null and r.orig_ccy <> acct.currency and x.transfer_id is null
                     and not x.is_split and x.cleared <> 'reconciled'
                     and sign(x.amount) = sign(r.amount) and abs(x.amount - r.amount) * 100 <= abs(r.amount) * 3))
            and x.bank_date between coalesce(r.tday, r.day) - 3 and coalesce(r.tday, r.day) + 3
            and x.id <> all(v_claimed) and x.import_batch_id is distinct from p_batch
          order by abs(x.amount - r.amount),
                   (lower(coalesce(public.normalise_payee(x.bank_payee_raw), '')) = lower(v_payee_norm) and v_payee_norm <> '') desc,
                   abs(x.bank_date - coalesce(r.tday, r.day)), x.created_at, x.id
          limit 1
          for update of x;
          v_twin_is_bank := false;
          -- PTSB: no pending twin, and a bank row this batch does not list has the same amount,
          -- bank date and payee: a possible duplicate, held instead of inserted
          if v_twin is null and v_ptsb and v_ref is not null
             and not coalesce(r.e ->> 'allow_duplicate' = 'true', false) then
            select x.id into v_dup_of from public.transactions x
            where x.account_id = v_account and x.deleted_at is null and x.bank_reference like 'eb:%'
              and x.bank_reference <> all(v_batch_refs) and x.amount = r.amount and x.bank_date = r.day
              and lower(coalesce(public.normalise_payee(x.bank_payee_raw), '')) = lower(v_payee_norm)
              and x.id <> all(v_claimed)
            order by x.created_at, x.id
            limit 1
            for update of x;
          end if;
          if v_twin is null and v_dup_of is null then
            select x.id, x.bank_reference is not null into v_twin, v_twin_is_bank
            from public.transactions x
            left join public.payees p on p.id = x.payee_id
            where x.account_id = v_account and x.deleted_at is null and x.kind = 'normal'
              and x.amount = r.amount and x.bank_status is distinct from 'pending'
              and (x.bank_date between r.day - 1 and r.day + 1 or x.date between r.day - 1 and r.day + 1
                   -- a transfer side the app made, nothing has claimed it yet: the bank books a
                   -- transfer's second leg up to four days later
                   or (x.transfer_id is not null and x.import_source in ('manual', 'scheduled')
                       and x.bank_reference is null and coalesce(x.source_id, '') not like 'csv:%'
                       and x.source_ref ->> 'csv_id' is null
                       and x.date between r.day - 4 and r.day + 4))
              and x.id <> all(v_claimed) and x.import_batch_id is distinct from p_batch
              and case when v_source = 'csv'
                       then coalesce(x.source_id, '') not like 'csv:%' and x.source_ref ->> 'csv_id' is null
                       else x.bank_reference is null
                            and (x.import_source in ('manual', 'scheduled', 'ynab', 'csv') or x.source_id like 'csv:%') end
            order by (lower(coalesce(public.normalise_payee(x.bank_payee_raw), p.name, '')) = lower(v_payee_norm)
                      and v_payee_norm <> '') desc,
                     least(abs(coalesce(x.bank_date, x.date) - r.day), abs(x.date - r.day)), x.is_split, x.created_at, x.id
            limit 1
            for update of x;
          end if;
        end if;
        if v_twin is not null then
          v_claimed := v_claimed || v_twin;
          if v_twin_is_bank and v_source = 'csv' then
            n_dup := n_dup + 1;  -- the bank already delivered it
            v_dup_lines := v_dup_lines || r.line;
          else
            update public.transactions x
            set bank_status = 'booked', bank_date = r.day,
                date = case when x.transfer_id is not null or x.is_split or x.cleared = 'reconciled' then x.date
                            else r.day end,
                cleared = case when x.cleared = 'reconciled' then x.cleared else 'cleared' end,
                pending_key = null,
                amount = case when x.transfer_id is null and not x.is_split then r.amount else x.amount end,
                amount_budget_overridden = case when x.transfer_id is null and not x.is_split and x.amount <> r.amount
                                                then false else x.amount_budget_overridden end,
                bank_reference = coalesce(x.bank_reference, v_ref),
                source_id = coalesce(x.source_id, v_sid),
                source_ref = nullif(coalesce(x.source_ref, '{}')
                                    || case when v_sid is not null and x.source_id is not null and x.source_id <> v_sid
                                            then jsonb_build_object('csv_id', v_sid) else '{}' end
                                    || case when x.pending_key is not null
                                            then jsonb_build_object('pending_key', x.pending_key) else '{}' end
                                    || case when jsonb_typeof(r.e -> 'raw') = 'object'
                                            then jsonb_build_object('raw', r.e -> 'raw') else '{}' end,
                                    '{}'::jsonb),
                bank_payee_raw = coalesce(r.payee_raw, x.bank_payee_raw),
                bank_memo = coalesce(r.memo, x.bank_memo),
                counterparty_key = coalesce(x.counterparty_key, r.counterparty_key),
                last_seen_at = pg_catalog.now()
            where x.id = v_twin;
            v_touched := v_touched || v_twin;
            n_matched := n_matched + 1;
            v_dup_lines := v_dup_lines || r.line;
          end if;
          if v_key = any(v_held_keys) then
            update public.bank_rows br set transaction_id = v_twin
            from public.import_batches ib
            where ib.id = br.import_batch_id and ib.account_id = v_account and br.transaction_id is null
              and br.held_reason is not null and br.payload ->> 'key' = v_key;
          end if;
          continue;
        end if;

        if v_dup_of is not null then
          v_claimed := v_claimed || v_dup_of;
          update public.transactions set needs_review = 'possible_duplicate' where id = v_dup_of and needs_review is null;
          v_held_reason := 'possible_duplicate';
          n_possible := n_possible + 1;
        elsif r.day < acct.holds_before and not coalesce(r.e ->> 'allow_before_opening' = 'true', false) then
          v_held_reason := 'before_opening';
        end if;
      end if;

      -- held: kept once in bank_rows for review (an upload of the same file adds nothing)
      if v_held_reason is not null then
        n_held := n_held + 1;
        v_held_rows := v_held_rows || jsonb_build_object('line', r.line, 'date', r.day, 'amount', r.amount,
                                                          'payee_raw', r.payee_raw, 'status', r.status,
                                                          'reason', v_held_reason);
        if not v_key = any(v_held_keys) then
          insert into public.bank_rows (import_batch_id, bank_status, booking_date, transaction_date, amount, currency,
                                        payee_raw, memo, entry_reference, payload, held_reason)
          values (p_batch, r.status::public.bank_status, case when r.status = 'booked' then r.day end,
                  coalesce(r.tday, r.day), r.amount, acct.currency, r.payee_raw, r.memo, v_ref,
                  r.e || jsonb_build_object('key', v_key)
                    || case when v_dup_of is not null then jsonb_build_object('duplicate_of', v_dup_of) else '{}' end,
                  v_held_reason);
          v_held_keys := v_held_keys || v_key;
        end if;
        continue;
      end if;

      -- 4, 5. a new row
      v_amount_budget := case when acct.currency = acct.budget_currency then r.amount
                              else private.to_budget(r.amount, private.fx_rate(acct.currency, r.day)) end;
      -- §5–§6: a person's rule, then the history signals (bank-sync.md §6 "Categories from history")
      select * into v_rules from private.payee_rules(v_budget, r.payee_raw, acct.on_budget, acct.on_budget,
                                                     v_amount_budget, p_batch, null, null,
                                                     v_payee_source, r.counterparty_key,
                                                     v_account, r.amount, r.day, r.mcc);
      insert into public.transactions (budget_id, account_id, date, bank_date, payee_id, amount, amount_budget,
                                       category_id, cleared, approved, bank_memo, bank_payee_raw, bank_status,
                                       import_source, bank_reference, source_id, pending_key, last_seen_at,
                                       source_ref, import_batch_id, counterparty_key)
      values (v_budget, v_account, r.day, r.day, v_rules.payee, r.amount, null, v_rules.category,
              case when r.status = 'pending' then 'uncleared' else 'cleared' end::public.cleared_state,
              v_rules.approve, r.memo, r.payee_raw, r.status::public.bank_status, v_source, v_ref, v_sid, v_pkey,
              pg_catalog.now(),
              jsonb_strip_nulls(jsonb_build_object('line', r.line, 'rule', v_rules.rule, 'payee_match', v_rules.payee_match,
                                                   'confidence', v_rules.confidence, 'runner_up', v_rules.runner_up,
                                                   'suggestions', v_rules.suggestions, 'mcc', r.mcc))
                || case when jsonb_typeof(r.e -> 'raw') = 'object' then jsonb_build_object('raw', r.e -> 'raw') else '{}' end,
              p_batch, r.counterparty_key)
      returning id into v_id;
      n_new := n_new + 1;
      if r.status = 'pending' then
        n_pending := n_pending + 1;
      else
        v_touched := v_touched || v_id;
      end if;
      if v_rules.approve then
        n_auto := n_auto + 1;
      end if;
      if v_rules.rule in ('refund', 'amount_band', 'history', 'mcc') then
        n_suggested := n_suggested + 1;
      end if;
      if v_rules.matched_alias is not null then
        v_hits := v_hits || v_rules.matched_alias;
      end if;
      if v_key = any(v_held_keys) then
        update public.bank_rows br set transaction_id = v_id
        from public.import_batches ib
        where ib.id = br.import_batch_id and ib.account_id = v_account and br.transaction_id is null
          and br.held_reason is not null and br.payload ->> 'key' = v_key;
      end if;
    end loop;

    -- 4 (M3b): with pending_window, this batch is a fetch's whole pending list for the window from
    -- pending_window.from (null: the whole history): a pending bank row of the account it does not
    -- list was missed once more, one it lists starts again
    if v_source = 'enable_banking' and v_spec ? 'pending_window' then
      perform private.mark_pending_missed(v_account, v_claimed, p_batch,
                                          nullif(v_spec #>> '{pending_window,from}', '')::date, v_today);
    end if;

    -- 7. transfer matching for the batch's new and converted booked rows
    for t in
      select x.id from unnest(v_touched) with ordinality u(id, k)
      join public.transactions x on x.id = u.id
      where x.deleted_at is null and x.bank_status = 'booked' and x.kind = 'normal' and not x.is_split
        and x.transfer_id is null
      order by u.k
    loop
      continue when t.id = any(v_linked);
      v_cands := array(select private.transfer_candidates(t.id, v_linked));
      v_link := null;
      -- linked only when each row is the other's one candidate: a PTSB −50 facing two Revolut
      -- +50s (a top-up and a friend's payment) pairs with neither
      if cardinality(v_cands) = 1
         and array(select private.transfer_candidates(v_cands[1], v_linked)) = array[t.id] then
        begin  -- a savepoint per link: one that fails its checks is undone and flagged instead
          v_link := private.link_matched_transfer(t.id, v_cands[1]);
          if v_link is not null then
            set constraints public.transfer_check immediate;
            set constraints public.transfer_check deferred;
          end if;
        exception when sqlstate '23514' then
          v_link := null;
        end;
      end if;
      if v_link is not null then
        v_linked := v_linked || t.id || v_cands[1];
        n_transfers := n_transfers + 1;
      elsif cardinality(v_cands) > 0 then
        update public.transactions set needs_review = 'transfer_ambiguous' where id = t.id;
        n_ambiguous := n_ambiguous + 1;
      end if;
    end loop;

    if v_ptsb then
      update public.transactions x set needs_review = null
      where x.account_id = v_account and x.needs_review = 'possible_duplicate'
        and not exists (select 1 from public.bank_rows br join public.import_batches ib on ib.id = br.import_batch_id
                        where ib.account_id = v_account and br.held_reason = 'possible_duplicate'
                          and br.transaction_id is null and br.payload ->> 'duplicate_of' = x.id::text);
      perform private.try_sync_alerts(array['possible_duplicate'], v_budget, null, v_today);
    end if;

    update public.payee_aliases a set hits = a.hits + h.n
    from (select x as id, count(*)::int as n from unnest(v_hits) x group by x) h
    where a.id = h.id;

    v_held_rows := coalesce((select jsonb_agg(h order by (h ->> 'line')::int) from jsonb_array_elements(v_held_rows) h), '[]');
    v_result := jsonb_build_object(
      'batch_id', p_batch, 'committed', p_commit, 'rows', n_rows, 'new', n_new, 'pending', n_pending,
      'duplicate', n_dup, 'matched', n_matched, 'reverted', n_reverted, 'skipped', n_skipped, 'held', n_held,
      'transfers', n_transfers, 'ambiguous', n_ambiguous, 'auto_approved', n_auto, 'possible_duplicate', n_possible,
      'suggested', n_suggested,
      'held_rows', v_held_rows,
      'duplicate_lines', coalesce((select jsonb_agg(l order by l) from unnest(v_dup_lines) l), '[]'));

    if not p_commit then
      set constraints all immediate;  -- what the commit would check at its end; undone with the savepoint
      raise exception 'dry run' using errcode = 'EE001';
    end if;
    update public.import_batches
    set status = 'confirmed', row_count = n_rows, rows_new = n_new, rows_dup = n_dup + n_matched, rows_held = n_held
    where id = p_batch;
  exception when sqlstate 'EE001' then
    null;  -- the dry run's work is rolled back; v_result stays
  end;
  return v_result;
end $$;

comment on function public.import_rows(uuid, jsonb, boolean) is
  'The import pipeline (bank-sync.md §4–§7) for one batch of normalised rows: held, exact id, pending and unlinked twins (an unlinked twin is a manual, scheduled, migrated or CSV row within ±1 day, or a transfer side the app made within ±4 days), insert, payee rules and payee identity (counterparty_key, name keys, similar payees: §5), auto-categorisation (a person''s rules, then refund, amount band, payee history, the learned default and the merchant category code: §6), transfer matching. A split parent is claimed by its total (steps 2 and 3; step 2 exactly) and keeps its lines, approval and date; a row of amount 0 is skipped; a row whose key was dismissed from the review list counts as a duplicate; step 0 holds a row dated before the later of the account''s opening date and its YNAB cutover (cutover_on), and allow_before_opening on a row passes it (resolve_held_row). Enable Banking batches: booked rows carry eb: references, pending rows none; ±3% on pending claims (not splits, not reconciled ones, nearest amount first) when the row shows another original currency; the raw bank row is kept in source_ref.raw and its merchant_category_code in source_ref.mcc; PTSB possible duplicates wait in bank_rows (possible_duplicate); with pending_window the batch is a fetch''s whole pending list and the account''s unlisted pending rows count a miss (step 4). duplicate_lines lists the lines already in the register (duplicate and matched); suggested counts the new rows a history signal categorised. p_commit = false reports exactly what a commit would do and writes nothing. Security definer: a member of the batch''s budget, or the service role with app.job.';

