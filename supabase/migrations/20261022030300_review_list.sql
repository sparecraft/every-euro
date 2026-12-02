-- The review list for the app's review screen and for Claude (docs/bank-sync.md §12;
-- data-model.md §5 v_review). M1c adds columns at the end, so every existing column and item
-- keeps its meaning: the row's account_id, category_id and category_name (the suggested
-- category), approved, version (for writers that compare it), on_budget, transfer_id, and
-- rule: why the category was suggested ('rule "<pattern>"' or 'learned from <n> approvals',
-- from import_rows() and apply_rules()). Items that are not transactions carry nulls there,
-- except a held row, which names its account.
create or replace view public.v_review with (security_invoker = true) as
select t.budget_id, b.name as budget_name, 'unapproved'::text as item, t.id as transaction_id, null::uuid as line_id,
       null::uuid as ref_id, t.date, a.name as account_name, p.name as payee_name, t.bank_payee_raw,
       t.amount, t.amount_budget, null::text as detail,
       t.account_id, t.category_id, c.name as category_name, t.approved, t.version, a.on_budget, t.transfer_id,
       t.source_ref ->> 'rule' as rule
from public.transactions t
join public.accounts a on a.id = t.account_id
left join public.budgets b on b.id = t.budget_id
left join public.payees p on p.id = t.payee_id
left join public.categories c on c.id = t.category_id
where t.deleted_at is null and not t.approved
union all
select bl.budget_id, bl.budget_name, 'uncategorised', bl.transaction_id, bl.line_id, null, bl.date, bl.account_name,
       bl.payee_name, bl.bank_payee_raw, bl.amount, bl.amount_budget, null,
       bl.account_id, bl.category_id, bl.category_name, bl.approved, ut.version, bl.on_budget, bl.transfer_id,
       ut.source_ref ->> 'rule'
from public.v_budget_lines bl
join public.transactions ut on ut.id = bl.transaction_id
where bl.role = 'uncategorised'
union all
select t.budget_id, b.name, 'needs_review', t.id, null, null, t.date, a.name, p.name, t.bank_payee_raw,
       t.amount, t.amount_budget, t.needs_review,
       t.account_id, t.category_id, c.name, t.approved, t.version, a.on_budget, t.transfer_id, t.source_ref ->> 'rule'
from public.transactions t
join public.accounts a on a.id = t.account_id
left join public.budgets b on b.id = t.budget_id
left join public.payees p on p.id = t.payee_id
left join public.categories c on c.id = t.category_id
where t.deleted_at is null and t.needs_review is not null
union all
select t.budget_id, b.name, 'pending_stale', t.id, null, null, t.date, a.name, p.name, t.bank_payee_raw,
       t.amount, t.amount_budget, 'not seen since ' || to_char(t.last_seen_at, 'YYYY-MM-DD'),
       t.account_id, t.category_id, c.name, t.approved, t.version, a.on_budget, t.transfer_id, t.source_ref ->> 'rule'
from public.transactions t
join public.accounts a on a.id = t.account_id
left join public.budgets b on b.id = t.budget_id
left join public.payees p on p.id = t.payee_id
left join public.categories c on c.id = t.category_id
where t.deleted_at is null and t.bank_status = 'pending' and t.last_seen_at < now() - interval '7 days'
union all
select coalesce(ib.budget_id, ma.budget_id), mb.name, 'held_row', null, null, r.id,
       coalesce(r.booking_date, r.transaction_date, r.value_date), ma.name, null, r.payee_raw,
       r.amount, null, r.held_reason,
       ma.id, null, null, null, null, ma.on_budget, null, null
from public.bank_rows r
left join public.import_batches ib on ib.id = r.import_batch_id
left join public.bank_accounts ba on ba.id = r.bank_account_id
left join public.accounts ma on ma.id = coalesce(ib.account_id, ba.account_id)
left join public.budgets mb on mb.id = coalesce(ib.budget_id, ma.budget_id)
where r.transaction_id is null and r.held_reason is not null and r.held_reason <> 'preview'
union all
select null, null, 'unmapped_bank_account', null, null, ba.id, null, ba.name, null, null, null, null,
       coalesce(ba.iban_masked, ba.identification_hash),
       null, null, null, null, null, null, null, null
from public.bank_accounts ba
where ba.account_id is null
union all
select al.budget_id, ab.name, 'alert', null, null, al.id, al.created_at::date, null, null, null, null, null,
       al.kind || ': ' || al.message,
       null, null, null, null, null, null, null, null
from public.alerts al
left join public.budgets ab on ab.id = al.budget_id
where al.resolved_at is null;
comment on view public.v_review is
  'The review list (bank-sync.md §12): unapproved, uncategorised, needs_review (transfer_ambiguous: pick the partner from transfer_candidates()), stale pending rows, held bank rows, unmapped bank accounts (budget_id null) and open alerts. A transaction can appear under several items. category_name is the suggested category and rule says why; version is what update_transaction and delete_transaction compare.';
