-- Clean data (docs/bank-sync.md §5–§7, §12 "As built (M4)"; data-model.md §4 rows
-- delete_payee_alias, clear_review_flag, rules_health). M4.
--
-- * Auto-approval leaves a mark: a row a rule approved carries source_ref.auto_approved, the
--   Europe/Dublin date it happened. An imported row (csv, enable_banking) inserted already
--   approved gets it from a trigger, whichever path inserted it (import_rows() and the bank
--   functions that call it); apply_rules() sets it when it approves a row. A person's approval
--   (approve(), the register) never does. Rows auto-approved before this migration carry no mark.
-- * apply_rules(): migration 20261022030000's, plus that mark; and an alias's hits now count only
--   the rows a run changed, since M4 runs it after every rule edit (before, every waiting row it
--   matched counted again on each run).
-- * delete_payee_alias(p_alias): a member removes a rule of their budget (no app role has a
--   delete grant on payee_aliases); the audit trigger records it. Rows it renamed keep their
--   payee and category.
-- * clear_review_flag(p_txn, p_flag): a person sets a review flag aside without approving the
--   row: "Not a transfer" for transfer_ambiguous, "Seen" for bank_reverted or
--   bank_amount_changed. p_flag must be the row's flag (EE409 when it changed meanwhile, 0 when
--   it is already clear); possible_duplicate is answered with resolve_possible_duplicate().
-- * rules_health(p_budget, p_today): for the budget's members and their Claude, how the rules
--   are doing: rows auto-approved and rows imported this month, the rows on the review list (a
--   person has to look at them), and the five payees of the last 90 days' imported rows with
--   neither a learned default category nor a rule that sets one.

-- 1. The mark ------------------------------------------------------------------------------------------

create function private.mark_auto_approved() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.source_ref := coalesce(new.source_ref, '{}')
                    || jsonb_build_object('auto_approved', (pg_catalog.now() at time zone 'Europe/Dublin')::date);
  return new;
end $$;

create trigger mark_auto_approved before insert on public.transactions
  for each row when (new.approved and new.kind = 'normal' and new.import_source in ('csv', 'enable_banking'))
  execute function private.mark_auto_approved();

-- 2. apply_rules ----------------------------------------------------------------------------------------

-- Re-run §5–§6 over the budget's unapproved imported rows (those with a raw bank payee; split
-- parents and system rows excepted). An alias sets the payee, its category and approval; with
-- no alias the row keeps its payee and category, and an uncategorised row takes the payee's
-- learned default. A row it approves is marked auto_approved; an alias counts a hit for each row
-- it changed. Returns the number of rows changed.
create or replace function public.apply_rules(p_budget uuid) returns int
language plpgsql security definer set search_path = '' as $$
declare
  t record;
  r record;
  v_count int := 0;
  v_hits uuid[] := '{}';
  v_today date := (pg_catalog.now() at time zone 'Europe/Dublin')::date;
begin
  perform private.require_user();
  perform private.require_member(p_budget);
  for t in
    select x.id, x.payee_id, x.category_id, x.amount_budget, x.bank_payee_raw, x.transfer_id, a.on_budget
    from public.transactions x join public.accounts a on a.id = x.account_id
    where x.budget_id = p_budget and x.deleted_at is null and not x.approved and not x.is_split
      and x.kind = 'normal' and x.bank_payee_raw is not null
    order by x.date, x.created_at, x.id
    for update of x
  loop
    select * into r from private.payee_rules(
      p_budget, t.bank_payee_raw,
      t.on_budget and not (t.transfer_id is not null
                           and exists (select 1 from private.transfer_partner(t.transfer_id, t.id) p where p.on_budget)),
      t.on_budget, t.amount_budget, null, t.payee_id, t.category_id);
    if (r.payee, r.category, r.approve) is distinct from (t.payee_id, t.category_id, false) then
      if r.matched_alias is not null then
        v_hits := v_hits || r.matched_alias;
      end if;
      update public.transactions x
      set payee_id = r.payee, category_id = r.category, approved = r.approve,
          source_ref = case when r.rule is null and not r.approve then x.source_ref
                            else coalesce(x.source_ref, '{}')
                                 || case when r.rule is null then '{}'::jsonb else jsonb_build_object('rule', r.rule) end
                                 || case when r.approve then jsonb_build_object('auto_approved', v_today) else '{}'::jsonb end
                       end
      where x.id = t.id;
      v_count := v_count + 1;
    end if;
  end loop;
  update public.payee_aliases a set hits = a.hits + h.n
  from (select x as id, count(*)::int as n from unnest(v_hits) x group by x) h
  where a.id = h.id;
  return v_count;
end $$;
comment on function public.apply_rules(uuid) is
  'Re-runs payee clean-up and auto-categorisation (bank-sync.md §5–§6) over the budget''s unapproved imported rows: aliases set payee, category and approval; otherwise an uncategorised row takes the payee''s learned default (never Inflow: Ready to Assign). A row it approves gets source_ref.auto_approved (the date). Returns the rows changed.';

-- 3. delete_payee_alias -----------------------------------------------------------------------------------

create function public.delete_payee_alias(p_alias uuid) returns int
language plpgsql security definer set search_path = '' as $$
declare
  v_budget uuid;
begin
  perform private.require_user();
  select a.budget_id into v_budget from public.payee_aliases a
  where a.id = p_alias and a.budget_id in (select private.my_budget_ids())
  for update;
  if not found then
    raise exception 'no rule % in your budgets', p_alias using errcode = 'P0002';
  end if;
  perform private.require_member(v_budget);
  delete from public.payee_aliases where id = p_alias;
  return 1;
end $$;
comment on function public.delete_payee_alias(uuid) is
  'Removes one payee rule (bank-sync.md §5) of one of your budgets; the audit log keeps it. Rows it already renamed or categorised stay as they are. Returns 1.';

-- 4. clear_review_flag --------------------------------------------------------------------------------------

create function public.clear_review_flag(p_txn uuid, p_flag text) returns int
language plpgsql security definer set search_path = '' as $$
declare
  t record;
begin
  perform private.require_user();
  if p_flag is null then
    raise exception 'p_flag is required: the flag the review list showed' using errcode = '22004';
  end if;
  if p_flag = 'possible_duplicate' then
    raise exception 'a possible duplicate is answered with resolve_possible_duplicate(): the same payment or a separate one'
      using errcode = '22023';
  end if;
  if p_flag not in ('transfer_ambiguous', 'bank_reverted', 'bank_amount_changed') then
    raise exception 'unknown review flag %', p_flag using errcode = '22023';
  end if;
  select x.id, x.budget_id, x.needs_review into t
  from public.transactions x
  where x.id = p_txn and x.deleted_at is null and x.budget_id in (select private.my_budget_ids())
  for update of x;
  if not found then
    raise exception 'no live transaction % in your budgets', p_txn using errcode = 'P0002';
  end if;
  perform private.require_member(t.budget_id);
  if t.needs_review is null then
    return 0;
  end if;
  if t.needs_review <> p_flag then
    raise exception 'this row''s flag changed since it was read (% now, % read)', t.needs_review, p_flag
      using errcode = 'EE409', hint = 'Reload the review list and try again.';
  end if;
  update public.transactions set needs_review = null where id = t.id;
  return 1;
end $$;
comment on function public.clear_review_flag(uuid, text) is
  'A person sets a review flag aside without approving the row (bank-sync.md §12): "Not a transfer" for transfer_ambiguous, "Seen" for bank_reverted or bank_amount_changed. p_flag is the flag the client read: EE409 when the row has another one now, 0 when it is already clear, 1 when cleared. possible_duplicate is refused (resolve_possible_duplicate). Not Claude''s: approve() is its path.';

-- 5. rules_health -------------------------------------------------------------------------------------------

create function public.rules_health(p_budget uuid, p_today date default null) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_today date := coalesce(p_today, (pg_catalog.now() at time zone 'Europe/Dublin')::date);
  v_month date := date_trunc('month', v_today)::date;
  v_next date := (date_trunc('month', v_today) + interval '1 month')::date;
  v_auto int;
  v_imported int;
  v_review jsonb;
  v_payees jsonb;
begin
  perform private.require_member(p_budget);

  select count(*) filter (where (t.source_ref ->> 'auto_approved')::date >= v_month
                            and (t.source_ref ->> 'auto_approved')::date < v_next and t.approved),
         count(*) filter (where t.import_source in ('csv', 'enable_banking')
                            and (t.created_at at time zone 'Europe/Dublin')::date >= v_month
                            and (t.created_at at time zone 'Europe/Dublin')::date < v_next)
  into v_auto, v_imported
  from public.transactions t
  where t.budget_id = p_budget and t.deleted_at is null and t.kind = 'normal';

  -- what the review list shows the person: one count per transaction, whatever the reasons
  select jsonb_build_object(
           'needs_human', count(distinct r.transaction_id),
           'unapproved', count(distinct r.transaction_id) filter (where r.item = 'unapproved'),
           'uncategorised', count(distinct r.transaction_id) filter (where r.item = 'uncategorised'),
           'needs_review', count(distinct r.transaction_id) filter (where r.item = 'needs_review'),
           'pending_stale', count(distinct r.transaction_id) filter (where r.item = 'pending_stale'))
  into v_review
  from public.v_review r
  where r.budget_id = p_budget and r.transaction_id is not null;

  select coalesce(jsonb_agg(jsonb_build_object('payee_id', x.id, 'name', x.name, 'rows', x.n, 'last_date', x.last_date)
                            order by x.n desc, x.last_date desc, x.name), '[]')
  into v_payees
  from (select p.id, p.name, count(*)::int as n, max(t.date) as last_date
        from public.transactions t
        join public.payees p on p.id = t.payee_id
        join public.accounts a on a.id = t.account_id
        where t.budget_id = p_budget and t.deleted_at is null and t.kind = 'normal' and not t.is_split
          and t.transfer_id is null and a.on_budget and t.import_source in ('csv', 'enable_banking')
          and t.date > v_today - 90 and t.date <= v_today
          and p.default_category_id is null
          and not exists (select 1 from public.payee_aliases al
                          where al.budget_id = p_budget and al.payee_id = p.id and al.category_id is not null)
        group by p.id, p.name
        order by count(*) desc, max(t.date) desc, p.name
        limit 5) x;

  return jsonb_build_object('budget_id', p_budget, 'month', v_month,
                            'auto_approved', v_auto, 'imported', v_imported)
         || v_review
         || jsonb_build_object('payees_without_default', v_payees);
end $$;
comment on function public.rules_health(uuid, date) is
  'How the payee rules are doing in one of your budgets (bank-sync.md §12 "As built (M4)"), for the month of p_today (default today in Dublin): auto_approved (live rows a rule approved this month, source_ref.auto_approved), imported (rows imported this month), needs_human (transactions on v_review) with unapproved, uncategorised, needs_review and pending_stale, and payees_without_default: the five payees with the most imported on-budget rows in the last 90 days that have no learned default category and no rule setting one. Read only.';

-- 6. Grants ------------------------------------------------------------------------------------------------

revoke all on function private.mark_auto_approved() from public;
revoke all on function public.delete_payee_alias(uuid), public.clear_review_flag(uuid, text),
  public.rules_health(uuid, date) from public, anon;
grant execute on function public.delete_payee_alias(uuid), public.clear_review_flag(uuid, text) to authenticated;
grant execute on function public.rules_health(uuid, date) to authenticated, claude_reader;
