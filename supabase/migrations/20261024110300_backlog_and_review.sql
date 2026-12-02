-- The backlog, the review list's suggestions and the health line (docs/bank-sync.md §6 "Categories
-- from history (2026-10-24)" and §12; data-model.md §4 rows suggest_for_backlog and rules_health,
-- §5 v_review).
--
-- * suggest_for_backlog(p_budget): the rows waiting before this round (uncategorised and unapproved,
--   plain, in on-budget accounts, not a transfer side) get what an import would give them now
--   without a payee rule: a history signal, else the learned default or the merchant code, approved
--   as their thresholds say; a row history cannot decide gets its suggestions. Never a categorised
--   or approved row, never a payee. Members of the budget from the app, or the database owner as
--   postgres for the one-off run (the held-row retry's path); not Claude's. Under the import's lock,
--   oldest row first (a refund then finds a purchase categorised earlier in the run); every change
--   is in the audit log (actor user:… or db:postgres). Returns the counts by signal.
-- * v_review appends confidence (source_ref.confidence) and suggestions (source_ref.suggestions,
--   the top two {category_id, confidence} of a row history could not decide), for every
--   transaction item; null for split lines and other items. The app's Review query names its
--   columns, so it reads on as before.
-- * rules_health() adds suggested: this month's imported rows by signal, how many of them a signal
--   approved, the candidates left with suggestions and the rows a person corrected.

create function public.suggest_for_backlog(p_budget uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_today date := (pg_catalog.now() at time zone 'Europe/Dublin')::date;
  v_claims text := nullif(current_setting('request.jwt.claims', true), '');
  t record;
  r record;
  v_signal text;
  v_counts jsonb := '{}';
  n_rows int := 0;
  n_approved int := 0;
  n_candidates int := 0;
  n_none int := 0;
begin
  if session_user::text like 'claude\_%' then
    raise exception 'the backlog is the app''s or the database owner''s to run, not Claude Code''s' using errcode = '42501';
  end if;
  if private.app_user_id() is not null then
    perform private.require_member(p_budget);
  elsif v_claims is not null and v_claims::jsonb <> '{}'::jsonb then
    raise exception 'a signed-in member of the budget, or the database owner, runs the backlog' using errcode = '42501';
  end if;
  if not exists (select 1 from public.budgets b where b.id = p_budget) then
    raise exception 'no budget %', p_budget using errcode = 'P0002';
  end if;
  perform pg_advisory_xact_lock(4203, hashtext(p_budget::text));

  for t in
    select x.id, x.payee_id, x.account_id, x.amount, x.amount_budget, x.date, x.source_ref,
           coalesce(x.source_ref ->> 'mcc', x.source_ref #>> '{raw,merchant_category_code}') as mcc
    from public.transactions x join public.accounts a on a.id = x.account_id
    where x.budget_id = p_budget and x.deleted_at is null and not x.approved and x.category_id is null
      and not x.is_split and x.kind = 'normal' and x.transfer_id is null and a.on_budget
    order by x.date, x.created_at, x.id
    for update of x
  loop
    n_rows := n_rows + 1;
    select * into r from private.payee_rules(p_budget, null, true, true, t.amount_budget, null, t.payee_id, null,
                                             null, null, t.account_id, t.amount, t.date,
                                             case when t.mcc ~ '^[0-9]{4}$' then t.mcc end);
    if r.category is not null then
      v_signal := case when r.rule in ('refund', 'amount_band', 'history', 'mcc') then r.rule else 'learned_default' end;
      update public.transactions x
      set category_id = r.category, approved = r.approve,
          source_ref = (coalesce(x.source_ref, '{}') - 'confidence' - 'runner_up' - 'suggestions')
                       || jsonb_strip_nulls(jsonb_build_object('rule', r.rule, 'confidence', r.confidence,
                                                               'runner_up', r.runner_up))
                       || case when r.approve then jsonb_build_object('auto_approved', v_today) else '{}'::jsonb end
      where x.id = t.id;
      v_counts := v_counts || jsonb_build_object(v_signal, coalesce((v_counts ->> v_signal)::int, 0) + 1);
      if r.approve then
        n_approved := n_approved + 1;
      end if;
    elsif r.suggestions is not null then
      if t.source_ref -> 'suggestions' is distinct from r.suggestions then
        update public.transactions x
        set source_ref = coalesce(x.source_ref, '{}') || jsonb_build_object('suggestions', r.suggestions)
        where x.id = t.id;
      end if;
      n_candidates := n_candidates + 1;
    else
      if t.source_ref ? 'suggestions' then
        update public.transactions x set source_ref = x.source_ref - 'suggestions' where x.id = t.id;
      end if;
      n_none := n_none + 1;
    end if;
  end loop;

  return jsonb_build_object('budget_id', p_budget, 'rows', n_rows,
                            'refund', coalesce((v_counts ->> 'refund')::int, 0),
                            'amount_band', coalesce((v_counts ->> 'amount_band')::int, 0),
                            'history', coalesce((v_counts ->> 'history')::int, 0),
                            'learned_default', coalesce((v_counts ->> 'learned_default')::int, 0),
                            'mcc', coalesce((v_counts ->> 'mcc')::int, 0),
                            'approved', n_approved, 'suggestions', n_candidates, 'none', n_none);
end $$;
comment on function public.suggest_for_backlog(uuid) is
  'The backlog of one budget (bank-sync.md §6 "Categories from history"): its uncategorised, unapproved plain rows in on-budget accounts (not transfer sides) take what an import would give them without a payee rule: refund, amount band or history, else the learned default or the merchant category code, approved as the thresholds say (and budgets.auto_approve_from_history allows); a row history cannot decide gets source_ref.suggestions. Never a categorised or approved row. Members from the app, or the database owner as postgres; not Claude''s. Audited. Returns {budget_id, rows, refund, amount_band, history, learned_default, mcc, approved, suggestions, none}.';

create or replace view public.v_review with (security_invoker = true) as
select t.budget_id, b.name as budget_name, 'unapproved'::text as item, t.id as transaction_id, null::uuid as line_id,
       null::uuid as ref_id, t.date, a.name as account_name, p.name as payee_name, t.bank_payee_raw,
       t.amount, t.amount_budget, null::text as detail,
       t.account_id, t.category_id, c.name as category_name, t.approved, t.version, a.on_budget, t.transfer_id,
       t.source_ref ->> 'rule' as rule,
       t.payee_id, null::uuid as other_payee_id, null::numeric as similarity,
       (t.source_ref ->> 'confidence')::numeric as confidence, t.source_ref -> 'suggestions' as suggestions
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
       ut.payee_id, null, null,
       case when bl.line_id is null then (ut.source_ref ->> 'confidence')::numeric end,
       case when bl.line_id is null then ut.source_ref -> 'suggestions' end
from public.v_budget_lines bl
join public.transactions ut on ut.id = bl.transaction_id
where bl.role = 'uncategorised'
union all
select t.budget_id, b.name, 'needs_review', t.id, null, null, t.date, a.name, p.name, t.bank_payee_raw,
       t.amount, t.amount_budget, t.needs_review,
       t.account_id, t.category_id, c.name, t.approved, t.version, a.on_budget, t.transfer_id, t.source_ref ->> 'rule',
       t.payee_id, null, null,
       (t.source_ref ->> 'confidence')::numeric, t.source_ref -> 'suggestions'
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
       t.payee_id, null, null,
       (t.source_ref ->> 'confidence')::numeric, t.source_ref -> 'suggestions'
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
       null, null, null, null, null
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
       null, null, null, null, null
from public.bank_accounts ba
where ba.account_id is null
union all
select al.budget_id, ab.name, 'alert', null, null, al.id, al.created_at::date, null, null, null, null, null,
       al.kind || ': ' || al.message,
       null, null, null, null, null, null, null, null,
       null, null, null, null, null
from public.alerts al
left join public.budgets ab on ab.id = al.budget_id
where al.resolved_at is null
union all
select pm.budget_id, pb.name, 'payee_merge', null, null, pm.id, (pm.created_at at time zone 'Europe/Dublin')::date,
       null, fp.name, null, null, null, ip.name,
       null, null, null, null, null, null, null, null,
       pm.payee_id, pm.into_payee_id, pm.similarity, null, null
from public.payee_merges pm
join public.payees fp on fp.id = pm.payee_id
join public.payees ip on ip.id = pm.into_payee_id
left join public.budgets pb on pb.id = pm.budget_id
where pm.status = 'open';
comment on view public.v_review is
  'The review list (bank-sync.md §12): unapproved, uncategorised, needs_review (transfer_ambiguous: pick the partner from transfer_candidates(); possible_duplicate: resolve_possible_duplicate()), stale pending rows (bank rows: missed for 7 days by fetches that covered their date; CSV rows: not in an upload for 7 days; dismiss_pending()), held bank rows (before_opening: resolve_held_row(); dismissed ones leave the list), unmapped bank accounts (budget_id null), open alerts and look-alike payees (payee_merge: payee_name into detail, payee_id into other_payee_id, similarity; merge_payees() or keep_payees_apart()). A transaction can appear under several items. category_name is the suggested category and rule says why (a payee rule, the learned default, or a history signal: refund, amount_band, history, mcc, with confidence); suggestions holds the top two [{category_id, confidence}] when history could not decide (bank-sync.md §6 "Categories from history"); version is what update_transaction and delete_transaction compare; payee_id is the row''s payee.';

create or replace function public.rules_health(p_budget uuid, p_today date default null) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_today date := coalesce(p_today, (pg_catalog.now() at time zone 'Europe/Dublin')::date);
  v_month date := date_trunc('month', v_today)::date;
  v_next date := (date_trunc('month', v_today) + interval '1 month')::date;
  v_auto int;
  v_imported int;
  v_suggested jsonb;
  v_review jsonb;
  v_payees jsonb;
begin
  perform private.require_member(p_budget);

  select count(*) filter (where (t.source_ref ->> 'auto_approved')::date >= v_month
                            and (t.source_ref ->> 'auto_approved')::date < v_next and t.approved),
         count(*) filter (where t.imported),
         jsonb_build_object(
           'refund', count(*) filter (where t.imported and t.source_ref ->> 'rule' = 'refund'),
           'amount_band', count(*) filter (where t.imported and t.source_ref ->> 'rule' = 'amount_band'),
           'history', count(*) filter (where t.imported and t.source_ref ->> 'rule' = 'history'),
           'mcc', count(*) filter (where t.imported and t.source_ref ->> 'rule' = 'mcc'),
           'approved', count(*) filter (where t.imported and t.approved and t.source_ref ? 'auto_approved'
                                          and t.source_ref ->> 'rule' in ('refund', 'amount_band', 'history', 'mcc')),
           'candidates', count(*) filter (where t.imported and t.category_id is null and t.source_ref ? 'suggestions'),
           'corrected', count(*) filter (where t.imported and t.source_ref ? 'corrected'))
  into v_auto, v_imported, v_suggested
  from (select x.*, x.import_source in ('csv', 'enable_banking')
                    and (x.created_at at time zone 'Europe/Dublin')::date >= v_month
                    and (x.created_at at time zone 'Europe/Dublin')::date < v_next as imported
        from public.transactions x
        where x.budget_id = p_budget and x.deleted_at is null and x.kind = 'normal') t;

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
                            'auto_approved', v_auto, 'imported', v_imported, 'suggested', v_suggested)
         || v_review
         || jsonb_build_object('payees_without_default', v_payees);
end $$;
comment on function public.rules_health(uuid, date) is
  'How the payee rules are doing in one of your budgets (bank-sync.md §12 "As built (M4)"), for the month of p_today (default today in Dublin): auto_approved (live rows a rule or a history signal approved this month, source_ref.auto_approved), imported (rows imported this month), suggested (this month''s imported rows by history signal: refund, amount_band, history, mcc, how many of those were approved, candidates left uncategorised with suggestions, and corrected ones; bank-sync.md §6 "Categories from history"), needs_human (transactions on v_review) with unapproved, uncategorised, needs_review and pending_stale, and payees_without_default: the five payees with the most imported on-budget rows in the last 90 days that have no learned default category and no rule setting one. Read only.';

revoke all on function public.suggest_for_backlog(uuid) from public, anon;
grant execute on function public.suggest_for_backlog(uuid) to authenticated;
