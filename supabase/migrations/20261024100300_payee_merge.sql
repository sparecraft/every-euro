-- Merging look-alike payees and the backlog (docs/bank-sync.md §5 "Payee identity (2026-10-24)"
-- and §12; data-model.md §4 rows merge_payees, keep_payees_apart, rebuild_payee_keys, §5 v_review).
--
-- * merge_payees(p_from, p_into): one payee becomes another in its budget: every row (deleted
--   ones too), schedule, payee rule and payee key of p_from moves to p_into, p_from's own key
--   becomes a name key of p_into (so the bank's next row with it lands there), its review items
--   follow it (an 'apart' answer wins over an open item of the same pair), p_into takes p_from's
--   learned default category when it has none, and p_from is deleted. Members of the budget, the
--   app only; every change audited by the tables' triggers.
-- * keep_payees_apart(p_a, p_b): the pair is remembered as 'apart' and never proposed again.
-- * rebuild_payee_keys(p_budget): every payee's key recomputed from its name (source 'app'),
--   then a payee_merge item for each pair of the budget whose keys score ≥ 0.55 that has no row
--   yet (the payee with fewer rows into the one with more; the engine's own payees, such as
--   Starting Balance, never). Never merges anything itself.
-- * v_review: a payee_merge item per open pair: ref_id the payee_merges row, payee_name the
--   payee proposed for merging, detail the payee it looks like, dated the day it was proposed.
--   Three columns at the end for every item: payee_id (the row's payee; for payee_merge the one
--   to merge), other_payee_id (payee_merge: the one to merge into) and similarity. A payee_merge
--   item has no transaction_id, so the app's Review screen, which groups items by transaction
--   and shows held rows and alerts separately, passes over it until it learns to show it.
-- All three take the import's per-budget lock (import_rows), so no import runs between their reads
-- and writes.

-- 1. merge_payees ------------------------------------------------------------------------------------------

create function public.merge_payees(p_from uuid, p_into uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  f record;
  i record;
  m record;
  v_other uuid;
  v_txns int;
  v_scheduled int;
  v_rules int;
  v_keys int;
begin
  perform private.require_user();
  if p_from is null or p_into is null or p_from = p_into then
    raise exception 'merge_payees needs two different payees' using errcode = '22023';
  end if;
  select p.budget_id into f from public.payees p
  where p.id = p_from and p.budget_id in (select private.my_budget_ids());
  if not found then
    raise exception 'no payee % in your budgets', p_from using errcode = 'P0002';
  end if;
  perform private.require_member(f.budget_id);
  perform pg_advisory_xact_lock(4203, hashtext(f.budget_id::text));
  perform 1 from public.payees p where p.id in (p_from, p_into) order by p.id for update;
  select p.id, p.budget_id, p.name, p.key, p.default_category_id, p.consistent_count into f
  from public.payees p where p.id = p_from;
  select p.id, p.budget_id, p.name, p.key, p.default_category_id into i
  from public.payees p where p.id = p_into and p.budget_id in (select private.my_budget_ids());
  if not found then
    raise exception 'no payee % in your budgets', p_into using errcode = 'P0002';
  end if;
  if i.budget_id <> f.budget_id then
    raise exception 'the payees are in different budgets; budgets never share a payee' using errcode = '22023';
  end if;

  update public.transactions set payee_id = p_into where payee_id = p_from;
  get diagnostics v_txns = row_count;
  update public.scheduled_transactions set payee_id = p_into where payee_id = p_from;
  get diagnostics v_scheduled = row_count;
  update public.payee_aliases set payee_id = p_into where payee_id = p_from;
  get diagnostics v_rules = row_count;
  update public.payee_keys set payee_id = p_into where payee_id = p_from;
  get diagnostics v_keys = row_count;
  if f.key is not null and f.key is distinct from i.key then
    perform private.learn_payee_key(f.budget_id, 'name', f.key, p_into, 'merge');
  end if;

  -- the pair's own item goes; p_from's others follow it to p_into
  delete from public.payee_merges x
  where x.budget_id = f.budget_id and least(x.payee_id, x.into_payee_id) = least(p_from, p_into)
    and greatest(x.payee_id, x.into_payee_id) = greatest(p_from, p_into);
  for m in
    select x.id, x.payee_id, x.into_payee_id, x.status from public.payee_merges x
    where x.budget_id = f.budget_id and p_from in (x.payee_id, x.into_payee_id)
    order by x.created_at, x.id
  loop
    v_other := case when m.payee_id = p_from then m.into_payee_id else m.payee_id end;
    if exists (select 1 from public.payee_merges x
               where x.budget_id = f.budget_id and least(x.payee_id, x.into_payee_id) = least(p_into, v_other)
                 and greatest(x.payee_id, x.into_payee_id) = greatest(p_into, v_other)) then
      if m.status = 'apart' then
        update public.payee_merges x set status = 'apart', decided_by = private.actor(), decided_at = pg_catalog.now()
        where x.budget_id = f.budget_id and least(x.payee_id, x.into_payee_id) = least(p_into, v_other)
          and greatest(x.payee_id, x.into_payee_id) = greatest(p_into, v_other) and x.status <> 'apart';
      end if;
      delete from public.payee_merges where id = m.id;
    else
      update public.payee_merges x
      set payee_id = case when x.payee_id = p_from then p_into else x.payee_id end,
          into_payee_id = case when x.into_payee_id = p_from then p_into else x.into_payee_id end
      where x.id = m.id;
    end if;
  end loop;

  if i.default_category_id is null and f.default_category_id is not null then
    update public.payees set default_category_id = f.default_category_id, consistent_count = f.consistent_count
    where id = p_into;
  end if;
  delete from public.payees where id = p_from;
  return jsonb_build_object('payee_id', p_into, 'transactions', v_txns, 'scheduled', v_scheduled, 'rules', v_rules,
                            'keys', v_keys);
end $$;
comment on function public.merge_payees(uuid, uuid) is
  'One payee becomes another in its budget (bank-sync.md §5 "Payee identity"): rows (deleted ones too), schedules, payee rules and payee keys of p_from move to p_into, p_from''s key becomes a name key of p_into, its review items follow, p_into takes p_from''s learned default when it has none, p_from is deleted. Returns {payee_id, transactions, scheduled, rules, keys}. The app only; audited.';

-- 2. keep_payees_apart ---------------------------------------------------------------------------------------

create function public.keep_payees_apart(p_a uuid, p_b uuid) returns int
language plpgsql security definer set search_path = '' as $$
declare
  a record;
  b record;
  v_n int;
begin
  perform private.require_user();
  if p_a is null or p_b is null or p_a = p_b then
    raise exception 'keep_payees_apart needs two different payees' using errcode = '22023';
  end if;
  select p.id, p.budget_id, p.key into a from public.payees p
  where p.id = p_a and p.budget_id in (select private.my_budget_ids());
  select p.id, p.budget_id, p.key into b from public.payees p
  where p.id = p_b and p.budget_id in (select private.my_budget_ids());
  if a.id is null or b.id is null then
    raise exception 'no payee % in your budgets', case when a.id is null then p_a else p_b end using errcode = 'P0002';
  end if;
  if a.budget_id <> b.budget_id then
    raise exception 'the payees are in different budgets' using errcode = '22023';
  end if;
  perform private.require_member(a.budget_id);
  perform pg_advisory_xact_lock(4203, hashtext(a.budget_id::text));
  insert into public.payee_merges (budget_id, payee_id, into_payee_id, similarity, status, created_by, decided_by, decided_at)
  values (a.budget_id, p_a, p_b,
          round(least(greatest(coalesce(extensions.similarity(a.key, b.key), 0), 0), 1)::numeric, 3),
          'apart', private.actor(), private.actor(), pg_catalog.now())
  on conflict (budget_id, least(payee_id, into_payee_id), greatest(payee_id, into_payee_id))
  do update set status = 'apart', decided_by = excluded.decided_by, decided_at = excluded.decided_at
  where public.payee_merges.status <> 'apart';
  get diagnostics v_n = row_count;
  return v_n;
end $$;
comment on function public.keep_payees_apart(uuid, uuid) is
  'Two payees of one budget that only look alike (bank-sync.md §5 "Payee identity"): the pair is kept as apart, leaves the review list and is never proposed again. Returns 1, or 0 when it was already apart. The app only; audited.';

-- 3. rebuild_payee_keys --------------------------------------------------------------------------------------

create function public.rebuild_payee_keys(p_budget uuid) returns jsonb
language plpgsql security definer set search_path = '' set pg_trgm.similarity_threshold = 0.55 as $$
declare
  pr record;
  v_payees int;
  v_keys int;
  v_proposed int := 0;
begin
  perform private.require_user();
  perform private.require_member(p_budget);
  perform pg_advisory_xact_lock(4203, hashtext(p_budget::text));
  select count(*)::int into v_payees from public.payees p where p.budget_id = p_budget;
  update public.payees p set key = private.payee_key(p.name, 'app')
  where p.budget_id = p_budget and p.key is distinct from private.payee_key(p.name, 'app');
  get diagnostics v_keys = row_count;

  for pr in
    with n as (
      select t.payee_id, count(*) as rows from public.transactions t
      where t.budget_id = p_budget and t.deleted_at is null and t.payee_id is not null
      group by t.payee_id
    )
    select a.id as a_id, a.name as a_name, coalesce(na.rows, 0) as a_rows,
           b.id as b_id, b.name as b_name, coalesce(nb.rows, 0) as b_rows,
           extensions.similarity(a.key, b.key) as s
    from public.payees a
    join public.payees b on b.budget_id = a.budget_id and b.id > a.id and b.key is not null
    left join n na on na.payee_id = a.id
    left join n nb on nb.payee_id = b.id
    where a.budget_id = p_budget and a.key is not null and b.key operator(extensions.%) a.key
      and not private.is_system_payee(a.name) and not private.is_system_payee(b.name)
      and extensions.similarity(a.key, b.key) >= 0.55
      and not exists (select 1 from public.payee_merges x
                      where x.budget_id = p_budget and least(x.payee_id, x.into_payee_id) = a.id
                        and greatest(x.payee_id, x.into_payee_id) = b.id)
    order by s desc, a.name, b.name
  loop
    -- the payee with fewer rows goes into the one with more; even, the later name into the earlier
    if pr.a_rows > pr.b_rows or (pr.a_rows = pr.b_rows and pr.a_name <= pr.b_name) then
      v_proposed := v_proposed + private.propose_payee_merge(p_budget, pr.b_id, pr.a_id, pr.s)::int;
    else
      v_proposed := v_proposed + private.propose_payee_merge(p_budget, pr.a_id, pr.b_id, pr.s)::int;
    end if;
  end loop;
  return jsonb_build_object('budget_id', p_budget, 'payees', v_payees, 'keys_changed', v_keys, 'proposed', v_proposed);
end $$;
comment on function public.rebuild_payee_keys(uuid) is
  'The backlog of a budget (bank-sync.md §5 "Payee identity"): every payee''s key recomputed from its name, then a payee_merge review item for each pair whose keys score ≥ 0.55 and have none yet (fewer rows into more). Never merges by itself. Returns {budget_id, payees, keys_changed, proposed}. The app only; audited.';

-- 4. v_review with payee_merge --------------------------------------------------------------------------------

create or replace view public.v_review with (security_invoker = true) as
select t.budget_id, b.name as budget_name, 'unapproved'::text as item, t.id as transaction_id, null::uuid as line_id,
       null::uuid as ref_id, t.date, a.name as account_name, p.name as payee_name, t.bank_payee_raw,
       t.amount, t.amount_budget, null::text as detail,
       t.account_id, t.category_id, c.name as category_name, t.approved, t.version, a.on_budget, t.transfer_id,
       t.source_ref ->> 'rule' as rule,
       t.payee_id, null::uuid as other_payee_id, null::numeric as similarity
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
       ut.source_ref ->> 'rule',
       ut.payee_id, null, null
from public.v_budget_lines bl
join public.transactions ut on ut.id = bl.transaction_id
where bl.role = 'uncategorised'
union all
select t.budget_id, b.name, 'needs_review', t.id, null, null, t.date, a.name, p.name, t.bank_payee_raw,
       t.amount, t.amount_budget, t.needs_review,
       t.account_id, t.category_id, c.name, t.approved, t.version, a.on_budget, t.transfer_id, t.source_ref ->> 'rule',
       t.payee_id, null, null
from public.transactions t
join public.accounts a on a.id = t.account_id
left join public.budgets b on b.id = t.budget_id
left join public.payees p on p.id = t.payee_id
left join public.categories c on c.id = t.category_id
where t.deleted_at is null and t.needs_review is not null
union all
select t.budget_id, b.name, 'pending_stale', t.id, null, null, t.date, a.name, p.name, t.bank_payee_raw,
       t.amount, t.amount_budget, 'not seen since ' || to_char(t.last_seen_at, 'YYYY-MM-DD'),
       t.account_id, t.category_id, c.name, t.approved, t.version, a.on_budget, t.transfer_id, t.source_ref ->> 'rule',
       t.payee_id, null, null
from public.transactions t
join public.accounts a on a.id = t.account_id
left join public.budgets b on b.id = t.budget_id
left join public.payees p on p.id = t.payee_id
left join public.categories c on c.id = t.category_id
where t.deleted_at is null and t.bank_status = 'pending'
  and case when t.import_source = 'enable_banking'
           then t.pending_missed_at >= coalesce(t.last_seen_at, t.created_at) + interval '7 days'
           else t.last_seen_at < now() - interval '7 days' end
union all
select coalesce(ib.budget_id, ma.budget_id), mb.name, 'held_row', null, null, r.id,
       coalesce(r.booking_date, r.transaction_date, r.value_date), ma.name, null, r.payee_raw,
       r.amount, null, r.held_reason,
       ma.id, null, null, null, null, ma.on_budget, null, null,
       null, null, null
from public.bank_rows r
left join public.import_batches ib on ib.id = r.import_batch_id
left join public.bank_accounts ba on ba.id = r.bank_account_id
left join public.accounts ma on ma.id = coalesce(ib.account_id, ba.account_id)
left join public.budgets mb on mb.id = coalesce(ib.budget_id, ma.budget_id)
where r.transaction_id is null and r.held_reason is not null and r.held_reason not in ('preview', 'dismissed')
union all
select null, null, 'unmapped_bank_account', null, null, ba.id, null, ba.name, null, null, null, null,
       coalesce(ba.iban_masked, ba.identification_hash),
       null, null, null, null, null, null, null, null,
       null, null, null
from public.bank_accounts ba
where ba.account_id is null
union all
select al.budget_id, ab.name, 'alert', null, null, al.id, al.created_at::date, null, null, null, null, null,
       al.kind || ': ' || al.message,
       null, null, null, null, null, null, null, null,
       null, null, null
from public.alerts al
left join public.budgets ab on ab.id = al.budget_id
where al.resolved_at is null
union all
select pm.budget_id, pb.name, 'payee_merge', null, null, pm.id, (pm.created_at at time zone 'Europe/Dublin')::date,
       null, fp.name, null, null, null, ip.name,
       null, null, null, null, null, null, null, null,
       pm.payee_id, pm.into_payee_id, pm.similarity
from public.payee_merges pm
join public.payees fp on fp.id = pm.payee_id
join public.payees ip on ip.id = pm.into_payee_id
left join public.budgets pb on pb.id = pm.budget_id
where pm.status = 'open';
comment on view public.v_review is
  'The review list (bank-sync.md §12): unapproved, uncategorised, needs_review (transfer_ambiguous: pick the partner from transfer_candidates(); possible_duplicate: resolve_possible_duplicate()), stale pending rows (bank rows: missed for 7 days by fetches that covered their date; CSV rows: not in an upload for 7 days; dismiss_pending()), held bank rows (before_opening: resolve_held_row(); dismissed ones leave the list), unmapped bank accounts (budget_id null), open alerts and look-alike payees (payee_merge: payee_name into detail, payee_id into other_payee_id, similarity; merge_payees() or keep_payees_apart()). A transaction can appear under several items. category_name is the suggested category and rule says why; version is what update_transaction and delete_transaction compare; payee_id is the row''s payee.';

-- 5. Grants ------------------------------------------------------------------------------------------------

revoke all on function public.merge_payees(uuid, uuid), public.keep_payees_apart(uuid, uuid),
  public.rebuild_payee_keys(uuid) from public;
grant execute on function public.merge_payees(uuid, uuid), public.keep_payees_apart(uuid, uuid),
  public.rebuild_payee_keys(uuid) to authenticated;
