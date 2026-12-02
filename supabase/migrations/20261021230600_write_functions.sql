-- Write functions (docs/data-model.md §1 decision 8, §4, §6). Each is security definer with
-- an empty search_path, refuses a null user, checks that every referenced row belongs to a
-- budget the caller is a member of, and writes through the ordinary tables so the pricing,
-- transfer, split and audit triggers fire. Claude's set: set_category, set_payee, set_memo,
-- approve, add_payee_alias, link_transfer, unlink_transfer, apply_rules. The app's adds
-- assign, save_transfer, save_split and import_rows. Rules: budget-rules.md §5 (transfers),
-- §6 (splits), §12 (currencies); bank-sync.md §5–§7 for what M1c fills in.

-- Helpers ---------------------------------------------------------------------------------------

create function private.require_user() returns uuid
language plpgsql stable security definer set search_path = '' as $$
declare
  v_user uuid := private.app_user_id();
begin
  if v_user is null then
    raise exception 'a signed-in user is required' using errcode = '42501';
  end if;
  return v_user;
end $$;

-- A category of the budget that may be used on a row (null passes): not deleted.
create function private.require_category(p_budget uuid, p_category uuid) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if p_category is not null and not exists (
    select 1 from public.categories c
    where c.id = p_category and c.budget_id = p_budget and c.deleted_at is null) then
    raise exception 'category % is not a live category of this budget', p_category using errcode = '23503';
  end if;
end $$;

-- Find or create a payee by its clean name (whitespace collapsed); null for an empty name.
create function private.payee_by_name(p_budget uuid, p_name text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_name text := nullif(btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g')), '');
  v_id uuid;
begin
  if v_name is null then
    return null;
  end if;
  insert into public.payees (budget_id, name) values (p_budget, v_name) on conflict (budget_id, name) do nothing;
  select p.id into v_id from public.payees p where p.budget_id = p_budget and p.name = v_name;
  return v_id;
end $$;

-- A live transaction of one of the caller's budgets, locked, with its account. A row of
-- another budget is reported exactly like a missing one, and is never locked.
create function private.member_transaction(p_txn uuid)
returns table (id uuid, budget_id uuid, account_id uuid, date date, amount bigint, amount_budget bigint,
               category_id uuid, transfer_id uuid, is_split boolean, kind public.transaction_kind, memo text,
               on_budget boolean, currency char(3))
language plpgsql security definer set search_path = '' as $$
begin
  return query
    select t.id, t.budget_id, t.account_id, t.date, t.amount, t.amount_budget, t.category_id, t.transfer_id,
           t.is_split, t.kind, t.memo, a.on_budget, a.currency
    from public.transactions t join public.accounts a on a.id = t.account_id
    where t.id = p_txn and t.deleted_at is null and t.budget_id in (select private.my_budget_ids())
    for update of t;
  if not found then
    raise exception 'no live transaction % in your budgets', p_txn using errcode = 'P0002';
  end if;
end $$;

-- Categorisation (rules §1, §5, §6) -----------------------------------------------------------

-- Categorise a transaction or a split line; null clears. Refused on off-budget rows, split
-- parents and either side of a transfer between two on-budget accounts.
create function public.set_category(p_row uuid, p_category uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  r record;
begin
  perform private.require_user();
  select t.budget_id, t.is_split, t.transfer_id, a.on_budget, false as is_line into r
  from public.transactions t join public.accounts a on a.id = t.account_id
  where t.id = p_row and t.deleted_at is null and t.budget_id in (select private.my_budget_ids());
  if not found then
    select l.budget_id, false as is_split, l.transfer_id, a.on_budget, true as is_line into r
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
    update public.transactions set category_id = p_category where id = p_row;
  end if;
end $$;

-- Rename a transaction's payee, creating the payee if new; an empty name clears it.
create function public.set_payee(p_txn uuid, p_name text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  t record;
  v_payee uuid;
begin
  perform private.require_user();
  select * into t from private.member_transaction(p_txn);
  perform private.require_member(t.budget_id);
  v_payee := private.payee_by_name(t.budget_id, p_name);
  update public.transactions set payee_id = v_payee where id = p_txn;
  return v_payee;
end $$;

create function public.set_memo(p_txn uuid, p_memo text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  t record;
begin
  perform private.require_user();
  select * into t from private.member_transaction(p_txn);
  perform private.require_member(t.budget_id);
  update public.transactions set memo = nullif(btrim(p_memo), '') where id = p_txn;
end $$;

-- Approve rows; all or nothing. Approval changes no number (rules §1). Returns rows changed.
create function public.approve(p_ids uuid[]) returns int
language plpgsql security definer set search_path = '' as $$
declare
  v_count int;
begin
  perform private.require_user();
  if exists (
    select 1 from unnest(coalesce(p_ids, '{}')) i(id)
    left join public.transactions t on t.id = i.id and t.deleted_at is null
    where t.id is null or t.budget_id not in (select private.my_budget_ids())) then
    raise exception 'every id must be a live transaction in one of your budgets' using errcode = '42501';
  end if;
  update public.transactions set approved = true where id = any(p_ids) and not approved;
  get diagnostics v_count = row_count;
  return v_count;
end $$;

-- A payee rule (bank-sync.md §5): pattern on the raw bank payee, the clean payee name, an
-- optional category and auto-approval. Re-adding the same pattern replaces its outcome.
create function public.add_payee_alias(p_budget uuid, p_pattern text, p_kind public.match_kind, p_payee text,
                                       p_category uuid, p_auto_approve boolean) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_payee uuid;
  v_id uuid;
begin
  perform private.require_user();
  perform private.require_member(p_budget);
  if nullif(btrim(coalesce(p_pattern, '')), '') is null then
    raise exception 'a rule needs a pattern' using errcode = '22023';
  end if;
  if p_kind = 'regex' then
    perform '' ~ p_pattern;  -- raises on an invalid regular expression
  end if;
  v_payee := private.payee_by_name(p_budget, p_payee);
  if v_payee is null then
    raise exception 'a rule needs a payee name' using errcode = '22023';
  end if;
  perform private.require_category(p_budget, p_category);
  insert into public.payee_aliases (budget_id, pattern, match_kind, payee_id, category_id, auto_approve, created_by)
  values (p_budget, p_pattern, coalesce(p_kind, 'exact'), v_payee, p_category, coalesce(p_auto_approve, false),
          private.actor())
  on conflict (budget_id, match_kind, pattern) do update
    set payee_id = excluded.payee_id, category_id = excluded.category_id, auto_approve = excluded.auto_approve
  returning id into v_id;
  return v_id;
end $$;

-- Transfers (rules §5, §12; data-model.md decision 4) -----------------------------------------

-- Link two existing rows of one budget as a transfer: creates the parent dated on the
-- outflow leg's date, re-dates the other leg (its old date goes in the memo), keeps the
-- on-budget side's category only when the other side is off-budget. Returns the transfer id.
create function public.link_transfer(p_a uuid, p_b uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  a record;
  b record;
  v_out record;
  v_transfer uuid;
begin
  perform private.require_user();
  if p_a is null or p_b is null or p_a = p_b then
    raise exception 'link two different transactions' using errcode = '22023';
  end if;
  select * into a from private.member_transaction(p_a);
  select * into b from private.member_transaction(p_b);
  perform private.require_member(a.budget_id);
  if a.budget_id <> b.budget_id then
    raise exception 'a transfer joins two accounts of one budget' using errcode = '22023';
  end if;
  if a.account_id = b.account_id then
    raise exception 'a transfer never joins an account to itself' using errcode = '22023';
  end if;
  if a.transfer_id is not null or b.transfer_id is not null or a.is_split or b.is_split
     or a.kind <> 'normal' or b.kind <> 'normal' then
    raise exception 'only plain rows that are not already transfers can be linked' using errcode = '22023';
  end if;
  if a.currency = b.currency and a.amount + b.amount <> 0 then
    raise exception 'the amounts must be equal and opposite' using errcode = '22023';
  end if;
  if a.currency <> b.currency and not ((a.amount < 0 and b.amount > 0) or (a.amount > 0 and b.amount < 0)) then
    raise exception 'one row must be an outflow and the other an inflow' using errcode = '22023';
  end if;
  if a.amount < 0 then
    v_out := a;
  else
    v_out := b;
  end if;

  insert into public.transfers (budget_id, date) values (a.budget_id, v_out.date) returning id into v_transfer;
  update public.transactions t
  set transfer_id = v_transfer,
      date = v_out.date,
      memo = case when t.date <> v_out.date
                  then concat_ws(' ', t.memo, '(dated ' || to_char(t.date, 'YYYY-MM-DD') || ')')
                  else t.memo end,
      category_id = case
        when a.on_budget and b.on_budget then null
        when t.id = a.id and a.on_budget then t.category_id
        when t.id = b.id and b.on_budget then t.category_id
        else null end
  where t.id in (a.id, b.id);
  return v_transfer;
end $$;

-- Undo a transfer: both sides (and any split line) become plain rows on their current date,
-- and the parent row goes. A side between on-budget accounts is then Uncategorised.
create function public.unlink_transfer(p_transfer uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_budget uuid;
begin
  perform private.require_user();
  select x.budget_id into v_budget from public.transfers x
  where x.id = p_transfer and x.budget_id in (select private.my_budget_ids()) for update;
  if not found then
    raise exception 'no transfer % in your budgets', p_transfer using errcode = 'P0002';
  end if;
  perform private.require_member(v_budget);
  update public.transactions set transfer_id = null where transfer_id = p_transfer;
  update public.transaction_lines set transfer_id = null where transfer_id = p_transfer;
  delete from public.transfers where id = p_transfer;
end $$;

-- Create (p_transfer null) or edit a transfer in one request: p_amount leaves p_from_account
-- (positive, its currency), p_to_amount arrives in p_to_account (required when the currencies
-- differ; when they match it defaults to p_amount and must equal it). p_category goes on the on-budget side when the other
-- side is off-budget and must be null otherwise. p_amount_budget overrides the budget-currency
-- amount of both sides, when neither is in the budget currency. Returns the transfer id.
create function public.save_transfer(p_budget uuid, p_transfer uuid, p_date date,
                                     p_from_account uuid, p_to_account uuid, p_amount bigint,
                                     p_to_amount bigint default null, p_category uuid default null,
                                     p_memo text default null, p_amount_budget bigint default null)
returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  f record;
  t record;
  v_to_amount bigint;
  v_transfer uuid := p_transfer;
  v_sides int;
  v_budget_currency text;
begin
  perform private.require_user();
  perform private.require_member(p_budget);
  select b.currency into v_budget_currency from public.budgets b where b.id = p_budget;
  if p_date is null or p_amount is null or p_amount <= 0 or p_to_amount <= 0 then
    raise exception 'a transfer needs a date and positive amounts' using errcode = '22023';
  end if;
  if p_amount_budget is not null and p_amount_budget <= 0 then
    raise exception 'p_amount_budget must be positive' using errcode = '22023';
  end if;
  select a.id, a.on_budget, a.currency into f from public.accounts a where a.id = p_from_account and a.budget_id = p_budget;
  if not found then
    raise exception 'account % is not in this budget', p_from_account using errcode = '23503';
  end if;
  select a.id, a.on_budget, a.currency into t from public.accounts a where a.id = p_to_account and a.budget_id = p_budget;
  if not found then
    raise exception 'account % is not in this budget', p_to_account using errcode = '23503';
  end if;
  if f.id = t.id then
    raise exception 'a transfer never joins an account to itself' using errcode = '22023';
  end if;
  if f.currency <> t.currency and p_to_amount is null then
    raise exception 'say what arrives in the % account (p_to_amount)', t.currency using errcode = '22023';
  end if;
  v_to_amount := coalesce(p_to_amount, p_amount);
  if f.currency = t.currency and v_to_amount <> p_amount then
    raise exception 'same-currency sides move the same amount' using errcode = '22023';
  end if;
  if p_amount_budget is not null and (f.currency = v_budget_currency or t.currency = v_budget_currency) then
    raise exception 'a side in the budget currency fixes the amount; override only when neither side is in %', v_budget_currency
      using errcode = '22023';
  end if;
  if p_category is not null and f.on_budget = t.on_budget then
    raise exception 'only a transfer between an on-budget and an off-budget account has a category' using errcode = '22023';
  end if;
  perform private.require_category(p_budget, p_category);

  if v_transfer is null then
    insert into public.transfers (budget_id, date) values (p_budget, p_date) returning id into v_transfer;
    insert into public.transactions (budget_id, account_id, date, amount, amount_budget, amount_budget_overridden,
                                     category_id, transfer_id, memo, cleared, approved, import_source)
    values (p_budget, f.id, p_date, -p_amount, -p_amount_budget, p_amount_budget is not null,
            case when f.on_budget then p_category end, v_transfer, p_memo, 'uncleared', true, 'manual'),
           (p_budget, t.id, p_date, v_to_amount, p_amount_budget, false,
            case when t.on_budget then p_category end, v_transfer, p_memo, 'uncleared', true, 'manual');
    return v_transfer;
  end if;

  perform 1 from public.transfers x where x.id = v_transfer and x.budget_id = p_budget for update;
  if not found then
    raise exception 'no transfer % in this budget', v_transfer using errcode = 'P0002';
  end if;
  if exists (select 1 from public.transaction_lines l where l.transfer_id = v_transfer) then
    raise exception 'this transfer is a split line; edit it with save_split' using errcode = '22023';
  end if;
  select count(*) into v_sides from public.transactions x where x.transfer_id = v_transfer and x.deleted_at is null;
  if v_sides <> 2 then
    raise exception 'transfer % has % live sides', v_transfer, v_sides using errcode = '22023';
  end if;
  update public.transfers set date = p_date where id = v_transfer;  -- re-dates both sides (on update cascade)
  update public.transactions x
  set account_id = case when x.amount < 0 then f.id else t.id end,
      amount = case when x.amount < 0 then -p_amount else v_to_amount end,
      amount_budget = case when x.amount < 0 then coalesce(-p_amount_budget, x.amount_budget) else x.amount_budget end,
      amount_budget_overridden = x.amount < 0 and p_amount_budget is not null,
      category_id = case when x.amount < 0 then case when f.on_budget then p_category end
                         else case when t.on_budget then p_category end end,
      memo = p_memo
  where x.transfer_id = v_transfer and x.deleted_at is null;
  return v_transfer;
end $$;

-- Splits (rules §6) -----------------------------------------------------------------------------

-- Save a transaction's split lines in one request. p_lines is the whole new list, a JSON array
-- of {id?, amount, category_id?, memo?, transfer_account_id?, transfer_amount?}; an empty
-- array un-splits the row. A line carrying the id of one of this split's lines is that line,
-- edited in place; lines left out are removed. A transfer line has a partner row in the
-- other account receiving transfer_amount (required when the currencies differ, else -amount).
-- A kept line that still goes to the same account keeps its partner row, with its cleared
-- state, payee and bank identity, and only the partner's amount follows; a new account, or a
-- line that stops being a transfer, soft-deletes the old partner. Optional p_amount and
-- p_date change the parent in the same request. In a foreign-currency account (rules §12) a
-- transfer line to a budget-currency account takes its value from that side; the rest of the
-- parent's amount_budget is allocated across the other lines in proportion, the last of them
-- taking the remainder.
create function public.save_split(p_txn uuid, p_lines jsonb, p_amount bigint default null, p_date date default null)
returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  p record;
  l record;
  o record;
  v_lines jsonb := coalesce(p_lines, '[]');
  v_count int;
  v_budget_currency text;
  v_same_currency boolean;
  v_fixed bigint := 0;        -- Σ amount_budget of lines priced from a budget-currency partner
  v_free_amount bigint := 0;  -- Σ amount of the other lines
  v_free_count int := 0;
  v_free_seen int := 0;
  v_allocated bigint := 0;
  v_line_budget bigint;
  v_partner_amount bigint;
  v_transfer uuid;
  v_partner uuid;
begin
  perform private.require_user();
  if jsonb_typeof(v_lines) <> 'array' then
    raise exception 'p_lines must be a JSON array' using errcode = '22023';
  end if;
  v_count := jsonb_array_length(v_lines);
  select * into p from private.member_transaction(p_txn);
  perform private.require_member(p.budget_id);
  if p.transfer_id is not null or p.kind <> 'normal' then
    raise exception 'only a plain row can be split' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(v_lines) e
             where e ->> 'id' is not null
               and not exists (select 1 from public.transaction_lines x
                               where x.id = (e ->> 'id')::uuid and x.transaction_id = p_txn)) then
    raise exception 'every line id must be a line of this split' using errcode = '22023';
  end if;
  if (select count(e ->> 'id') <> count(distinct e ->> 'id') from jsonb_array_elements(v_lines) e) then
    raise exception 'a line id appears twice' using errcode = '22023';
  end if;

  -- lines left out go, and their transfers lose both sides
  for o in
    select x.id, x.transfer_id from public.transaction_lines x
    where x.transaction_id = p_txn
      and not exists (select 1 from jsonb_array_elements(v_lines) e where (e ->> 'id')::uuid = x.id)
  loop
    if o.transfer_id is not null then
      update public.transactions set deleted_at = now() where transfer_id = o.transfer_id and deleted_at is null;
    end if;
    delete from public.transaction_lines where id = o.id;
  end loop;

  update public.transactions
  set is_split = v_count > 0, category_id = null,
      amount = coalesce(p_amount, amount), date = coalesce(p_date, date)
  where id = p_txn
  returning amount, amount_budget, date into p.amount, p.amount_budget, p.date;
  if v_count = 0 then
    return p_txn;
  end if;

  select b.currency into v_budget_currency from public.budgets b where b.id = p.budget_id;
  v_same_currency := p.currency = v_budget_currency;
  if not v_same_currency then
    select coalesce(sum(-(e ->> 'transfer_amount')::bigint) filter (where a.currency = v_budget_currency), 0),
           coalesce(sum((e ->> 'amount')::bigint) filter (where a.currency is distinct from v_budget_currency), 0),
           count(*) filter (where a.currency is distinct from v_budget_currency)
      into v_fixed, v_free_amount, v_free_count
    from jsonb_array_elements(v_lines) e
    left join public.accounts a on a.id = (e ->> 'transfer_account_id')::uuid and a.budget_id = p.budget_id;
    if v_free_count = 0 and v_fixed <> p.amount_budget then
      raise exception 'the transfer lines come to % cents in %, the row to %; override the row''s amount_budget first',
        v_fixed, v_budget_currency, p.amount_budget using errcode = '22023';
    end if;
  end if;

  for l in
    select (e ->> 'id')::uuid as id, (e ->> 'amount')::bigint as amount, (e ->> 'category_id')::uuid as category_id,
           e ->> 'memo' as memo, (e ->> 'transfer_account_id')::uuid as transfer_account_id,
           (e ->> 'transfer_amount')::bigint as transfer_amount, n::int as n,
           a.id is not null as partner_found, a.on_budget as partner_on_budget, a.currency as partner_currency
    from jsonb_array_elements(v_lines) with ordinality as x(e, n)
    left join public.accounts a on a.id = (e ->> 'transfer_account_id')::uuid and a.budget_id = p.budget_id
    order by n
  loop
    if l.amount is null then
      raise exception 'line % has no amount', l.n using errcode = '22023';
    end if;
    perform private.require_category(p.budget_id, l.category_id);
    if l.category_id is not null and not p.on_budget then
      raise exception 'line %: rows in off-budget accounts have no category', l.n using errcode = '22023';
    end if;
    v_partner_amount := null;
    if l.transfer_account_id is not null then
      if not l.partner_found then
        raise exception 'line %: account % is not in this budget', l.n, l.transfer_account_id using errcode = '23503';
      end if;
      if l.transfer_account_id = p.account_id then
        raise exception 'line %: a transfer never joins an account to itself', l.n using errcode = '22023';
      end if;
      if l.category_id is not null and p.on_budget and l.partner_on_budget then
        raise exception 'line %: a transfer between two on-budget accounts has no category', l.n using errcode = '22023';
      end if;
      if l.partner_currency = p.currency then
        if l.transfer_amount is not null and l.transfer_amount <> -l.amount then
          raise exception 'line %: same-currency sides move the same amount', l.n using errcode = '22023';
        end if;
        v_partner_amount := -l.amount;
      elsif l.transfer_amount is null then
        raise exception 'line %: say what arrives in the % account (transfer_amount)', l.n, l.partner_currency
          using errcode = '22023';
      elsif sign(l.transfer_amount) <> -sign(l.amount) then
        raise exception 'line %: what arrives has the opposite sign to the line', l.n using errcode = '22023';
      else
        v_partner_amount := l.transfer_amount;
      end if;
    end if;

    v_line_budget := case
      when v_same_currency then l.amount
      when l.partner_currency = v_budget_currency then -v_partner_amount
    end;
    if v_line_budget is null then
      v_free_seen := v_free_seen + 1;
      v_line_budget := case
        when v_free_seen = v_free_count then p.amount_budget - v_fixed - v_allocated
        when v_free_amount = 0 then 0
        else private.round_div(l.amount::numeric * (p.amount_budget - v_fixed), v_free_amount) end;
      v_allocated := v_allocated + v_line_budget;
    end if;

    -- a kept transfer line keeps its partner while it goes to the same account
    v_transfer := null;
    v_partner := null;
    if l.id is not null then
      select x.transfer_id into v_transfer from public.transaction_lines x where x.id = l.id;
      if v_transfer is not null then
        select t.id, t.account_id into o from public.transactions t
        where t.transfer_id = v_transfer and t.deleted_at is null;
        if not found or l.transfer_account_id is distinct from o.account_id then
          update public.transactions set deleted_at = now() where transfer_id = v_transfer and deleted_at is null;
          v_transfer := null;
        else
          v_partner := o.id;
          update public.transfers set date = p.date where id = v_transfer and date <> p.date;  -- re-dates the partner
        end if;
      end if;
    end if;
    if l.transfer_account_id is not null and v_transfer is null then
      insert into public.transfers (budget_id, date) values (p.budget_id, p.date) returning id into v_transfer;
    end if;

    if l.id is not null then
      update public.transaction_lines
      set amount = l.amount, amount_budget = v_line_budget, category_id = l.category_id, transfer_id = v_transfer,
          memo = l.memo, sort_order = l.n
      where id = l.id;
    else
      insert into public.transaction_lines (transaction_id, budget_id, amount, amount_budget, category_id, transfer_id,
                                            memo, sort_order)
      values (p_txn, p.budget_id, l.amount, v_line_budget, l.category_id, v_transfer, l.memo, l.n);
    end if;
    if v_partner is not null then
      update public.transactions set amount = v_partner_amount where id = v_partner and amount <> v_partner_amount;
    elsif v_transfer is not null then
      insert into public.transactions (budget_id, account_id, date, amount, transfer_id, category_id,
                                       cleared, approved, import_source)
      values (p.budget_id, l.transfer_account_id, p.date, v_partner_amount, v_transfer, null, 'uncleared', true, 'manual');
    end if;
  end loop;
  return p_txn;
end $$;

-- Budgeting (rules §2; data-model.md decision 10, §6) ------------------------------------------

-- Set what is assigned to a category in a month. p_version is the version the client read
-- (null when there was no row); a stale version raises SQLSTATE EE409 and changes nothing.
-- Returns the new version.
create function public.assign(p_category uuid, p_month date, p_amount bigint, p_version int) returns int
language plpgsql security definer set search_path = '' as $$
declare
  c record;
  v_current int;
  v_version int;
begin
  perform private.require_user();
  select x.budget_id, x.is_inflow, x.deleted_at into c from public.categories x
  where x.id = p_category and x.budget_id in (select private.my_budget_ids());
  if not found then
    raise exception 'no category % in your budgets', p_category using errcode = 'P0002';
  end if;
  perform private.require_member(c.budget_id);
  if c.is_inflow then
    raise exception 'Inflow: Ready to Assign cannot be assigned to' using errcode = '22023';
  end if;
  if c.deleted_at is not null then
    raise exception 'category % is deleted', p_category using errcode = '22023';
  end if;
  if p_month is null or extract(day from p_month) <> 1 then
    raise exception 'p_month must be the first day of a month' using errcode = '22023';
  end if;
  if p_amount is null then
    raise exception 'p_amount is required' using errcode = '22004';
  end if;

  select a.version into v_current from public.assignments a
  where a.category_id = p_category and a.month = p_month for update;
  if found then
    if p_version is distinct from v_current then
      raise exception 'this assignment changed since it was read (version % now, % read)', v_current, p_version
        using errcode = 'EE409', hint = 'Reload the month and try again.';
    end if;
    update public.assignments set amount = p_amount, updated_by = private.actor()
    where category_id = p_category and month = p_month
    returning version into v_version;
  else
    if coalesce(p_version, 0) <> 0 then
      raise exception 'this assignment changed since it was read' using errcode = 'EE409';
    end if;
    insert into public.assignments (budget_id, category_id, month, amount, updated_by)
    values (c.budget_id, p_category, p_month, p_amount, private.actor())
    on conflict (category_id, month) do nothing
    returning version into v_version;
    if v_version is null then
      raise exception 'this assignment was created by someone else a moment ago' using errcode = 'EE409';
    end if;
  end if;
  return v_version;
end $$;

-- Stubs until M1c (bank-sync.md §4–§7) ----------------------------------------------------------

create function public.apply_rules(p_budget uuid) returns int
language plpgsql security definer set search_path = '' as $$
begin
  raise exception 'apply_rules() is not implemented until M1c' using errcode = '0A000';
end $$;

-- Runs as the caller (the app under RLS, or an Edge Function as service_role with app.job).
create function public.import_rows(p_batch uuid, p_rows jsonb, p_commit boolean) returns jsonb
language plpgsql security invoker set search_path = '' as $$
begin
  raise exception 'import_rows() is not implemented until M1c' using errcode = '0A000';
end $$;

-- Grants ----------------------------------------------------------------------------------------

revoke all on function private.require_user(), private.require_category(uuid, uuid), private.payee_by_name(uuid, text),
  private.member_transaction(uuid) from public;
revoke all on function public.set_category(uuid, uuid), public.set_payee(uuid, text), public.set_memo(uuid, text),
  public.approve(uuid[]), public.add_payee_alias(uuid, text, public.match_kind, text, uuid, boolean),
  public.link_transfer(uuid, uuid), public.unlink_transfer(uuid), public.apply_rules(uuid),
  public.assign(uuid, date, bigint, int),
  public.save_transfer(uuid, uuid, date, uuid, uuid, bigint, bigint, uuid, text, bigint),
  public.save_split(uuid, jsonb, bigint, date), public.import_rows(uuid, jsonb, boolean) from public;

grant execute on function public.set_category(uuid, uuid), public.set_payee(uuid, text), public.set_memo(uuid, text),
  public.approve(uuid[]), public.add_payee_alias(uuid, text, public.match_kind, text, uuid, boolean),
  public.link_transfer(uuid, uuid), public.unlink_transfer(uuid), public.apply_rules(uuid)
  to authenticated, claude_reader;
grant execute on function public.assign(uuid, date, bigint, int),
  public.save_transfer(uuid, uuid, date, uuid, uuid, bigint, bigint, uuid, text, bigint),
  public.save_split(uuid, jsonb, bigint, date), public.import_rows(uuid, jsonb, boolean)
  to authenticated;
