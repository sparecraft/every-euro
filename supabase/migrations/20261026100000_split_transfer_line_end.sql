-- A split's transfer line ends like a transfer (budget-rules.md §6 "A transfer line ends like a
-- transfer", §5 "Ending a transfer", Example 52; bank-sync.md §7; data-model.md §4). Until now
-- save_split() soft-deleted the other side of a line it removed, re-pointed or turned into a
-- category line, even when the bank or a CSV import had confirmed that side or it was reconciled.
-- * private.end_line_transfer(): ends a line's transfer with private.end_transfer() (the other
--   side goes when only the transfer made it, else stays as a plain row; refused while it is in
--   a closed account) and says what became of that side.
-- * save_split() ends such lines' transfers with it and returns {id, ended: [{partner_id,
--   account_id, account_name, partner_deleted}]} in place of the id, so the split sheet can say
--   what happened. The return type changes, so the function is dropped and created again with its
--   grants and comment. Otherwise the function is 20261021230600's.

-- 1. private.end_line_transfer ------------------------------------------------------------------

-- Ends transfer p_transfer of split line p_line (private.end_transfer) and returns what became of
-- the other side, {partner_id, account_id, account_name, partner_deleted}, or null when it had
-- none. The caller has checked membership.
create function private.end_line_transfer(p_transfer uuid, p_line uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  e record;
begin
  select * into e from private.end_transfer(p_transfer, p_line);
  if e.partner_id is null then
    return null;
  end if;
  return (select jsonb_build_object('partner_id', t.id, 'account_id', t.account_id, 'account_name', a.name,
                                    'partner_deleted', e.partner_deleted)
          from public.transactions t join public.accounts a on a.id = t.account_id
          where t.id = e.partner_id);
end $$;

-- 2. save_split -----------------------------------------------------------------------------------

drop function public.save_split(uuid, jsonb, bigint, date);

-- Replaces transaction p_txn's split lines with p_lines in one request (rules §6): a JSON array
-- of {id?, amount, category_id?, memo?, transfer_account_id?, transfer_amount?}; an empty
-- array un-splits the row. A line carrying the id of one of this split's lines is that line,
-- edited in place; lines left out are removed. A transfer line has a partner row in the
-- other account receiving transfer_amount (required when the currencies differ, else -amount).
-- A kept line that still goes to the same account keeps its partner row, with its cleared
-- state, payee and bank identity, and only the partner's amount follows. A line removed, one
-- that stops being a transfer and one that goes to a new account end their transfers as rules
-- §5 "Ending a transfer" says (private.end_line_transfer): the old partner is deleted when only
-- the transfer made it and otherwise stays as a plain row; a new account gets a new partner.
-- Optional p_amount and p_date change the parent in the same request. In a foreign-currency
-- account (rules §12) a transfer line to a budget-currency account takes its value from that
-- side; the rest of the parent's amount_budget is allocated across the other lines in
-- proportion, the last of them taking the remainder. Returns {id, ended}: what became of each
-- old partner, as private.end_line_transfer says.
create function public.save_split(p_txn uuid, p_lines jsonb, p_amount bigint default null, p_date date default null)
returns jsonb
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
  v_end jsonb;
  v_ended jsonb := '[]';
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

  -- lines left out go, and their transfers end (rules §5 "Ending a transfer")
  for o in
    select x.id, x.transfer_id from public.transaction_lines x
    where x.transaction_id = p_txn
      and not exists (select 1 from jsonb_array_elements(v_lines) e where (e ->> 'id')::uuid = x.id)
    order by x.sort_order, x.id
  loop
    if o.transfer_id is not null then
      v_end := private.end_line_transfer(o.transfer_id, o.id);
      if v_end is not null then
        v_ended := v_ended || jsonb_build_array(v_end);
      end if;
    end if;
    delete from public.transaction_lines where id = o.id;
  end loop;

  update public.transactions
  set is_split = v_count > 0, category_id = null,
      amount = coalesce(p_amount, amount), date = coalesce(p_date, date)
  where id = p_txn
  returning amount, amount_budget, date into p.amount, p.amount_budget, p.date;
  if v_count = 0 then
    return jsonb_build_object('id', p_txn, 'ended', v_ended);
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

    -- a kept transfer line keeps its partner while it goes to the same account; otherwise its
    -- transfer ends (rules §5 "Ending a transfer")
    v_transfer := null;
    v_partner := null;
    if l.id is not null then
      select x.transfer_id into v_transfer from public.transaction_lines x where x.id = l.id;
      if v_transfer is not null then
        select t.id, t.account_id into o from public.transactions t
        where t.transfer_id = v_transfer and t.deleted_at is null;
        if not found or l.transfer_account_id is distinct from o.account_id then
          v_end := private.end_line_transfer(v_transfer, l.id);
          if v_end is not null then
            v_ended := v_ended || jsonb_build_array(v_end);
          end if;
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
  return jsonb_build_object('id', p_txn, 'ended', v_ended);
end $$;

-- 3. Grants and comments --------------------------------------------------------------------------

revoke all on function private.end_line_transfer(uuid, uuid) from public;
revoke all on function public.save_split(uuid, jsonb, bigint, date) from public;
grant execute on function public.save_split(uuid, jsonb, bigint, date) to authenticated;

comment on function public.save_split(uuid, jsonb, bigint, date) is
  'Replace a transaction''s split lines in one request (budget-rules.md §6): lines with a category and/or a transfer account, summing to the parent; an empty array un-splits; optional new amount and date. A transfer line removed, turned into a category line or moved to another account ends its transfer as budget-rules.md §5 "Ending a transfer" says: the other side is deleted when only the transfer made it and otherwise stays as a plain row; refused while that side is in a closed account. Returns {id, ended: [{partner_id, account_id, account_name, partner_deleted}]}. The app only.';
