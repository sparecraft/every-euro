-- Transfer matching inside one budget (docs/bank-sync.md §7; budget-rules.md §5, §12;
-- data-model.md §4 rows link_transfer and transfer_candidates). M1c.
--
-- * private.transfer_candidates(row, exclude): the §7 candidates for a row: live booked rows in
--   other open accounts of the same budget, kind normal, not split, not in a transfer, same
--   currency, the opposite amount, bank_date within ±3 days; closest date first. The query is
--   scoped by the row's budget_id, so two budgets' accounts can never be paired. The amount
--   compared is the account-currency one: the currency is the same, and two days' rates would
--   price a USD↔USD pair differently (both sides are re-priced at the transfer's date).
-- * private.link_matched_transfer(a, b): links two such rows as import_rows() does when each is
--   the other's only candidate: the transfers row is dated the outflow leg's bank_date, both
--   sides take that date (each keeps its own bank_date; a side whose date moved notes the old
--   one in its memo, rules §5), categories are cleared between two on-budget accounts and the
--   on-budget side's is kept otherwise, and both are approved if either was. It locks both
--   rows first and links nothing (returns null) when one was linked or deleted meanwhile, or
--   when a reconciled row would have to change its date.
-- * transfer_candidates(p_txn): the same candidates for the review screen's "pick the transfer
--   partner" (rows flagged transfer_ambiguous) and for Claude.
-- * link_transfer() now clears the transfer_ambiguous flag on both sides, so a pair picked
--   from the review list leaves it.

-- The candidates are found per imported row, so they need an index of their own: booked live
-- rows not yet in a transfer, by budget, amount and bank date.
create index transactions_transfer_match on public.transactions (budget_id, amount, bank_date)
  where deleted_at is null and transfer_id is null and bank_status = 'booked';

create function private.transfer_candidates(p_txn uuid, p_exclude uuid[] default '{}')
returns setof uuid
language sql stable security definer set search_path = '' as $$
  select c.id
  from public.transactions r
  join public.accounts ra on ra.id = r.account_id
  join public.transactions c on c.budget_id = r.budget_id and c.account_id <> r.account_id
  join public.accounts ca on ca.id = c.account_id
  where r.id = p_txn and r.deleted_at is null and r.amount <> 0 and r.bank_date is not null
    and c.deleted_at is null and c.bank_status = 'booked' and c.kind = 'normal' and not c.is_split
    and c.transfer_id is null and ca.currency = ra.currency and ca.closed_at is null
    and c.amount = -r.amount
    and c.bank_date between r.bank_date - 3 and r.bank_date + 3
    and c.id <> all(coalesce(p_exclude, '{}'))
  order by abs(c.bank_date - r.bank_date), c.created_at, c.id $$;

create function private.link_matched_transfer(p_a uuid, p_b uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  o record;
  v_both_on boolean;
  v_approved boolean;
  v_transfer uuid;
begin
  perform 1 from public.transactions t where t.id in (p_a, p_b) order by t.id for update;
  select t.budget_id, coalesce(t.bank_date, t.date) as day into o
  from public.transactions t where t.id in (p_a, p_b) and t.amount < 0;
  if not found then
    return null;
  end if;
  if exists (
       select 1 from public.transactions t
       where t.id in (p_a, p_b)
         and (t.deleted_at is not null or t.transfer_id is not null or (t.cleared = 'reconciled' and t.date <> o.day))) then
    return null;
  end if;
  select bool_and(a.on_budget), bool_or(t.approved) into v_both_on, v_approved
  from public.transactions t join public.accounts a on a.id = t.account_id
  where t.id in (p_a, p_b);
  insert into public.transfers (budget_id, date) values (o.budget_id, o.day) returning id into v_transfer;
  update public.transactions t
  set transfer_id = v_transfer,
      date = o.day,
      memo = case when t.date <> o.day
                  then concat_ws(' ', t.memo, '(dated ' || to_char(t.date, 'YYYY-MM-DD') || ')')
                  else t.memo end,
      category_id = case when v_both_on or not a.on_budget then null else t.category_id end,
      approved = v_approved,
      needs_review = case when t.needs_review = 'transfer_ambiguous' then null else t.needs_review end
  from public.accounts a
  where t.id in (p_a, p_b) and a.id = t.account_id;
  return v_transfer;
end $$;

-- The review screen's candidates for one row of the caller's budgets (none once it is a
-- transfer, a split or not a booked bank row). Unlike the automatic link, a person may pick a
-- partner that other rows could also pair with.
create function public.transfer_candidates(p_txn uuid)
returns table (id uuid, date date, bank_date date, account_id uuid, account_name text, payee_name text,
               bank_payee_raw text, amount bigint, amount_budget bigint, memo text)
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
    select c.id, c.date, c.bank_date, c.account_id, a.name, p.name, c.bank_payee_raw, c.amount, c.amount_budget, c.memo
    from public.transactions r
    cross join lateral private.transfer_candidates(r.id) with ordinality k(cid, n)
    join public.transactions c on c.id = k.cid
    join public.accounts a on a.id = c.account_id
    left join public.payees p on p.id = c.payee_id
    where r.id = p_txn and r.transfer_id is null and not r.is_split and r.kind = 'normal' and r.bank_status = 'booked'
    order by k.n;
end $$;
comment on function public.transfer_candidates(uuid) is
  'The other side a booked row could be a transfer with (bank-sync.md §7): booked rows in other accounts of the same budget, same currency, opposite amount, bank_date within ±3 days, not yet in a transfer. Closest date first. Link one with link_transfer().';

-- link_transfer as before (write functions migration), and the pair leaves the review list.
create or replace function public.link_transfer(p_a uuid, p_b uuid) returns uuid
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
        else null end,
      needs_review = case when t.needs_review = 'transfer_ambiguous' then null else t.needs_review end
  where t.id in (a.id, b.id);
  return v_transfer;
end $$;

revoke all on function private.transfer_candidates(uuid, uuid[]), private.link_matched_transfer(uuid, uuid),
  public.transfer_candidates(uuid) from public;
grant execute on function public.transfer_candidates(uuid) to authenticated, claude_reader;
