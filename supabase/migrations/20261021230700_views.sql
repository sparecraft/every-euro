-- Views for the app and for Claude Code (docs/data-model.md §5). All security_invoker, so
-- the reader's row-level security applies; each carries budget_id and budget_name and is
-- documented with a comment. v_budget_lines is in the engine migration. Amounts are integer
-- cents: amount in the account currency, amount_budget in the budget currency.

-- The register. One row per live transaction; the transfer partner comes from an indexed
-- lookup per row rather than from v_budget_lines, so a filter and a limit stay cheap (the
-- window in v_budget_lines covers a whole budget). role follows v_budget_lines' rules.
create view public.v_transactions with (security_invoker = true) as
select t.budget_id, b.name as budget_name, t.id, t.date, t.account_id, a.name as account_name, a.on_budget,
       a.currency as account_currency, t.payee_id, p.name as payee_name, t.category_id, c.name as category_name,
       case
         when t.is_split then null
         when not a.on_budget then 'off_budget'
         when t.transfer_id is not null and x.on_budget then 'transfer'
         when t.category_id is null then 'uncategorised'
         when c.is_inflow then 'income'
         else 'activity'
       end as role,
       t.transfer_id, x.account_id as transfer_account_id, x.name as transfer_account_name,
       t.amount, t.amount_budget, t.fx_rate_micro, t.memo, t.cleared, t.approved, t.kind, t.is_split,
       case when t.is_split then (
         select jsonb_agg(jsonb_build_object(
                  'id', l.id, 'amount', l.amount, 'amount_budget', l.amount_budget,
                  'category_id', l.category_id, 'category_name', lc.name, 'transfer_id', l.transfer_id,
                  'transfer_account_name', (select pa.name from public.transactions pt
                                            join public.accounts pa on pa.id = pt.account_id
                                            where pt.transfer_id = l.transfer_id and pt.deleted_at is null limit 1),
                  'memo', l.memo) order by l.sort_order)
         from public.transaction_lines l left join public.categories lc on lc.id = l.category_id
         where l.transaction_id = t.id)
       end as lines,
       t.bank_payee_raw, t.bank_memo, t.bank_date, t.bank_status, t.import_source, t.needs_review,
       t.version, t.created_at, t.updated_at
from public.transactions t
join public.accounts a on a.id = t.account_id
left join public.budgets b on b.id = t.budget_id
left join public.payees p on p.id = t.payee_id
left join public.categories c on c.id = t.category_id
left join lateral (
  select pa.id as account_id, pa.name, pa.on_budget
  from (select pt.account_id from public.transactions pt
        where pt.transfer_id = t.transfer_id and pt.id <> t.id and pt.deleted_at is null
        union all
        select lt.account_id from public.transaction_lines pl join public.transactions lt on lt.id = pl.transaction_id
        where pl.transfer_id = t.transfer_id and lt.deleted_at is null and lt.is_split) o
  join public.accounts pa on pa.id = o.account_id
  limit 1
) x on t.transfer_id is not null
where t.deleted_at is null;
comment on view public.v_transactions is
  'The register: one row per live transaction with account, payee and category names, its role in the budget (as in v_budget_lines; null for a split, whose lines carry the categories), the transfer partner account, and split lines nested as JSON. Query it first, always with a budget_id or date filter and a limit.';

create view public.v_uncategorised with (security_invoker = true) as
select bl.budget_id, bl.budget_name, bl.transaction_id, bl.line_id, bl.date, bl.month, bl.account_id, bl.account_name,
       bl.payee_name, bl.bank_payee_raw, bl.amount, bl.amount_budget, bl.memo, bl.approved
from public.v_budget_lines bl
where bl.role = 'uncategorised';
comment on view public.v_uncategorised is
  'Rows and split lines in on-budget accounts with no category and no on-budget transfer partner (budget-rules.md §1): what set_category() should fix.';

create view public.v_unapproved with (security_invoker = true) as
select v.budget_id, v.budget_name, v.id, v.date, v.account_name, v.payee_name, v.bank_payee_raw, v.category_name,
       v.role, v.amount, v.amount_budget, v.memo, v.needs_review, v.import_source, v.bank_status
from public.v_transactions v
where not v.approved;
comment on view public.v_unapproved is
  'Live transactions not yet approved. Approval changes no number (budget-rules.md §1); approve() clears them.';

create view public.v_review with (security_invoker = true) as
select t.budget_id, b.name as budget_name, 'unapproved'::text as item, t.id as transaction_id, null::uuid as line_id,
       null::uuid as ref_id, t.date, a.name as account_name, p.name as payee_name, t.bank_payee_raw,
       t.amount, t.amount_budget, null::text as detail
from public.transactions t
join public.accounts a on a.id = t.account_id
left join public.budgets b on b.id = t.budget_id
left join public.payees p on p.id = t.payee_id
where t.deleted_at is null and not t.approved
union all
select bl.budget_id, bl.budget_name, 'uncategorised', bl.transaction_id, bl.line_id, null, bl.date, bl.account_name,
       bl.payee_name, bl.bank_payee_raw, bl.amount, bl.amount_budget, null
from public.v_budget_lines bl
where bl.role = 'uncategorised'
union all
select t.budget_id, b.name, 'needs_review', t.id, null, null, t.date, a.name, p.name, t.bank_payee_raw,
       t.amount, t.amount_budget, t.needs_review
from public.transactions t
join public.accounts a on a.id = t.account_id
left join public.budgets b on b.id = t.budget_id
left join public.payees p on p.id = t.payee_id
where t.deleted_at is null and t.needs_review is not null
union all
select t.budget_id, b.name, 'pending_stale', t.id, null, null, t.date, a.name, p.name, t.bank_payee_raw,
       t.amount, t.amount_budget, 'not seen since ' || to_char(t.last_seen_at, 'YYYY-MM-DD')
from public.transactions t
join public.accounts a on a.id = t.account_id
left join public.budgets b on b.id = t.budget_id
left join public.payees p on p.id = t.payee_id
where t.deleted_at is null and t.bank_status = 'pending' and t.last_seen_at < now() - interval '7 days'
union all
select coalesce(ib.budget_id, ma.budget_id), mb.name, 'held_row', null, null, r.id,
       coalesce(r.booking_date, r.transaction_date, r.value_date), ma.name, null, r.payee_raw,
       r.amount, null, r.held_reason
from public.bank_rows r
left join public.import_batches ib on ib.id = r.import_batch_id
left join public.bank_accounts ba on ba.id = r.bank_account_id
left join public.accounts ma on ma.id = coalesce(ib.account_id, ba.account_id)
left join public.budgets mb on mb.id = coalesce(ib.budget_id, ma.budget_id)
where r.transaction_id is null and r.held_reason is not null and r.held_reason <> 'preview'
union all
select null, null, 'unmapped_bank_account', null, null, ba.id, null, ba.name, null, null, null, null,
       coalesce(ba.iban_masked, ba.identification_hash)
from public.bank_accounts ba
where ba.account_id is null
union all
select al.budget_id, ab.name, 'alert', null, null, al.id, al.created_at::date, null, null, null, null, null,
       al.kind || ': ' || al.message
from public.alerts al
left join public.budgets ab on ab.id = al.budget_id
where al.resolved_at is null;
comment on view public.v_review is
  'The review list (bank-sync.md §12): unapproved, uncategorised, needs_review, stale pending rows, held bank rows, unmapped bank accounts (budget_id null) and open alerts. A transaction can appear under several items.';

create view public.v_month_summary with (security_invoker = true) as
select c.budget_id, b.name as budget_name, c.month,
       (c.payload ->> 'income')::bigint as income, (c.payload ->> 'assigned_total')::bigint as assigned_total,
       (c.payload ->> 'activity_total')::bigint as activity_total, (c.payload ->> 'overspent')::bigint as overspent,
       (c.payload ->> 'l')::bigint as l, (c.payload ->> 'a')::bigint as a, (c.payload ->> 'f')::bigint as f,
       (c.payload ->> 'rta')::bigint as rta, c.payload -> 'over_assigned_months' as over_assigned_months,
       c.refreshed_at
from public.month_summary_cache c
left join public.budgets b on b.id = c.budget_id
where c.month between (date_trunc('month', now() at time zone 'Europe/Dublin') - interval '13 months')::date
                  and (date_trunc('month', now() at time zone 'Europe/Dublin') + interval '2 months')::date;
comment on view public.v_month_summary is
  'Last night''s budget_months() for 13 months back and 2 ahead: income, assigned, activity, overspent, L, A, F, RTA (budget-rules.md §2). For live numbers call budget_months().';

create view public.v_category_trends with (security_invoker = true) as
select c.budget_id, b.name as budget_name, c.id as category_id, c.name as category_name, g.name as group_name,
       c.hidden, x.month, sum(x.assigned)::bigint as assigned, sum(x.activity)::bigint as activity
from (
  select s.category_id, s.month, s.amount as assigned, 0::bigint as activity from public.assignments s
  union all
  select bl.category_id, bl.month, 0, bl.amount_budget from public.v_budget_lines bl where bl.role = 'activity'
) x
join public.categories c on c.id = x.category_id
left join public.budgets b on b.id = c.budget_id
left join public.category_groups g on g.id = c.group_id
where c.deleted_at is null
group by c.budget_id, b.name, c.id, c.name, g.name, c.hidden, x.month;
comment on view public.v_category_trends is
  'Assigned and activity per category per month (no rollover; category_months() has available). Filter by budget_id and a month range.';

create view public.v_payee_monthly with (security_invoker = true) as
select bl.budget_id, bl.budget_name, bl.payee_id, bl.payee_name, bl.month,
       count(distinct bl.transaction_id)::int as transactions,
       coalesce(sum(bl.amount_budget) filter (where bl.amount_budget < 0), 0)::bigint as outflow,
       coalesce(sum(bl.amount_budget) filter (where bl.amount_budget > 0), 0)::bigint as inflow,
       sum(bl.amount_budget)::bigint as net
from public.v_budget_lines bl
where bl.role in ('income', 'activity', 'uncategorised')
group by bl.budget_id, bl.budget_name, bl.payee_id, bl.payee_name, bl.month;
comment on view public.v_payee_monthly is
  'Spending and income per payee per month in on-budget accounts, transfers between on-budget accounts excluded. Budget currency.';

create view public.v_net_worth with (security_invoker = true) as
select a.budget_id, b.name as budget_name, a.id as account_id, a.name as account_name, a.kind, a.on_budget,
       a.currency, a.closed_at is not null as closed,
       coalesce(s.balance_native, 0) as balance_native, coalesce(s.balance_budget, 0) as balance_budget,
       r.rate_micro, r.date as rate_date,
       case when a.currency = b.currency then coalesce(s.balance_native, 0)
            when r.rate_micro is not null then round(coalesce(s.balance_native, 0)::numeric * 1000000 / r.rate_micro)::bigint
       end as indicative,
       case when a.currency = b.currency then 0
            when r.rate_micro is not null
              then round(coalesce(s.balance_native, 0)::numeric * 1000000 / r.rate_micro)::bigint - coalesce(s.balance_budget, 0)
       end as unrealised
from public.accounts a
left join public.budgets b on b.id = a.budget_id
left join lateral (
  select sum(t.amount)::bigint as balance_native, sum(t.amount_budget)::bigint as balance_budget
  from public.transactions t where t.account_id = a.id and t.deleted_at is null
) s on true
left join lateral (
  select x.rate_micro, x.date from public.fx_rates x
  where x.currency = a.currency and a.currency <> b.currency
  order by x.date desc limit 1
) r on true;
comment on view public.v_net_worth is
  'Every account''s balance: native, in the budget currency at historical rates, and for foreign accounts the indicative value at the latest ECB rate with the unrealised difference (budget-rules.md §12; information only, not in the budget).';

create view public.v_audit with (security_invoker = true) as
select l.budget_id, b.name as budget_name, l.id, l.at, l.xact::text as xact, l.actor,
       coalesce(pu.display_name, pc.display_name) as actor_name, l.table_name, l.action, l.row_key, l.old, l.new
from public.audit_log l
left join public.budgets b on b.id = l.budget_id
left join public.profiles pu on l.actor = 'user:' || pu.user_id::text
left join public.profiles pc on l.actor = 'claude:' || pc.claude_role::text;
comment on view public.v_audit is
  'Who changed what (data-model.md decision 9): actor is user:<id>, claude:<role>, service:<job> or db:<role>; old and new hold only changed keys on update; rows with the same xact were one request (a move of money is two assignment rows).';

grant select on public.v_transactions, public.v_uncategorised, public.v_unapproved, public.v_review,
  public.v_month_summary, public.v_category_trends, public.v_payee_monthly, public.v_net_worth, public.v_audit
  to authenticated, claude_reader;
