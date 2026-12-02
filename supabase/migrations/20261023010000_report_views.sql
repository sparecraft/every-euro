-- Report views (docs/data-model.md §5 "Report views", 2026-10-23): the monthly history the app's
-- Net worth report draws, which v_net_worth (today's balances only) cannot give.
--
-- * v_net_worth_monthly: one row per account per month, from the month of the account's first live
--   transaction to the current month in Europe/Dublin (or its last transaction's month, if later),
--   with the balance at the end of that month: balance_native (Σ amount) and balance_budget
--   (Σ amount_budget, so a foreign-currency account counts at the rate of each row's own day,
--   budget-rules.md §12). A month without transactions carries the balance before it. Closed
--   accounts stay in (their history is real; closing needs a zero balance, rules §10), marked
--   closed. Soft-deleted rows never count. Accounts without a live transaction have no rows.
-- * Shape, for the planner: the per-month flows are grouped by (budget_id, account_id, month) and
--   every window partitions by (budget_id, account_id), so a reader's budget_id filter reaches
--   transactions_budget_date; each month with flows expands to the months up to the next one
--   with flows (or to the current month), which is the carry-forward. No CTE: it would be
--   materialised and keep the filter out.
-- * security_invoker, like every view (data-model.md §3): the reader's row-level security
--   applies to accounts and transactions. Granted exactly like the other views, to
--   authenticated and claude_reader (whose members are the two Claude roles).

create view public.v_net_worth_monthly with (security_invoker = true) as
select r.budget_id, b.name as budget_name, m.month::date as month, a.id as account_id, a.name as account_name, a.kind,
       a.on_budget, a.currency, a.closed_at is not null as closed,
       r.balance_native, r.balance_budget
from (
  select f.budget_id, f.account_id, f.month,
         lead(f.month) over w as next_month,
         (sum(f.native) over w)::bigint as balance_native,
         (sum(f.budget) over w)::bigint as balance_budget
  from (
    select t.budget_id, t.account_id, date_trunc('month', t.date)::date as month,
           sum(t.amount) as native, sum(t.amount_budget) as budget
    from public.transactions t
    where t.deleted_at is null
    group by t.budget_id, t.account_id, date_trunc('month', t.date)::date
  ) f
  window w as (partition by f.budget_id, f.account_id order by f.month)
) r
join public.accounts a on a.id = r.account_id and a.budget_id = r.budget_id
left join public.budgets b on b.id = r.budget_id
cross join lateral generate_series(
  r.month::timestamp,
  coalesce(r.next_month::timestamp - interval '1 month',
           greatest(r.month, date_trunc('month', now() at time zone 'Europe/Dublin')::date)::timestamp),
  interval '1 month') as m(month);

comment on view public.v_net_worth_monthly is
  'Every account''s balance at the end of each month (cents): balance_native in its own currency and balance_budget in the budget currency at historical rates (budget-rules.md §12), one row per account and month from its first transaction to the current month, carried forward through months without transactions; closed accounts included and marked. Net worth for a month is the sum over its accounts. Filter by budget_id and a month range.';

grant select on public.v_net_worth_monthly to authenticated, claude_reader;
