-- Cross-currency transfer partners for the review screen (docs/bank-sync.md §7: "cross-currency
-- pairs are linked by hand from the review screen and priced per budget-rules.md §12";
-- data-model.md §4 row fx_transfer_candidates). M4.
--
-- transfer_candidates() offers only rows of the same currency, the ones §7 can pair by amount.
-- fx_transfer_candidates(p_txn) offers the rows a person may pick as the other side of a
-- transfer into or out of an account in another currency: live rows in other open accounts of
-- the same budget whose currency differs, the opposite way (one out, one in), dated (bank date,
-- else date) within three days of the row, plain (kind normal, not split, not in a transfer)
-- and not pending; closest in budget-currency value first, then in date; at most 20.
-- link_transfer() links the pick, and the transfer triggers price both sides from the EUR side
-- (budget-rules.md §12, Example 29). Read only; the budget's members and their Claude.

create function public.fx_transfer_candidates(p_txn uuid)
returns table (id uuid, date date, bank_date date, account_id uuid, account_name text, currency char(3), payee_name text,
               bank_payee_raw text, amount bigint, amount_budget bigint, memo text)
language plpgsql stable security definer set search_path = '' as $$
declare
  r record;
begin
  perform private.require_user();
  select t.id, t.budget_id, t.account_id, coalesce(t.bank_date, t.date) as day, t.amount, t.amount_budget, t.transfer_id,
         t.is_split, t.kind, t.bank_status, a.currency
  into r
  from public.transactions t join public.accounts a on a.id = t.account_id
  where t.id = p_txn and t.deleted_at is null and t.budget_id in (select private.my_budget_ids());
  if not found then
    raise exception 'no live transaction % in your budgets', p_txn using errcode = 'P0002';
  end if;
  perform private.require_member(r.budget_id);
  if r.transfer_id is not null or r.is_split or r.kind <> 'normal' or r.amount = 0
     or r.bank_status is not distinct from 'pending' then
    return;
  end if;
  return query
    select c.id, c.date, c.bank_date, c.account_id, a.name, a.currency, p.name, c.bank_payee_raw, c.amount, c.amount_budget,
           c.memo
    from public.transactions c
    join public.accounts a on a.id = c.account_id
    left join public.payees p on p.id = c.payee_id
    where c.budget_id = r.budget_id and c.account_id <> r.account_id and a.currency <> r.currency and a.closed_at is null
      and c.deleted_at is null and c.kind = 'normal' and not c.is_split and c.transfer_id is null
      and c.bank_status is distinct from 'pending'
      and sign(c.amount) = -sign(r.amount)
      and coalesce(c.bank_date, c.date) between r.day - 3 and r.day + 3
    order by abs(c.amount_budget + r.amount_budget), abs(coalesce(c.bank_date, c.date) - r.day), c.created_at, c.id
    limit 20;
end $$;
comment on function public.fx_transfer_candidates(uuid) is
  'The rows a person may pick as the other side of a cross-currency transfer with p_txn (bank-sync.md §7): live, plain, not pending rows in other open accounts of the same budget in another currency, the opposite way, within ±3 days; closest budget-currency value first, at most 20. Link one with link_transfer(), which prices both sides from the EUR side (budget-rules.md §12). Same-currency partners: transfer_candidates().';

revoke all on function public.fx_transfer_candidates(uuid) from public, anon;
grant execute on function public.fx_transfer_candidates(uuid) to authenticated, claude_reader;
