-- Refill targets in future months and Reduce overfunding (docs/budget-rules.md §13 "Future
-- months" and Example 53; §17 "Reduce overfunding" and Examples 54–55; data-model.md §4
-- quick_assign, §5 category_months). 2026-10-27, from Alice: a target is a commitment, so the
-- months ahead should have money ready for it, and a month that holds more than its target asks
-- should give the rest back to Ready to Assign in one tap.
--
-- * private.engine_targets: in a month after today's (p_today), a spending_monthly or
--   spending_weekly target in mode refill counts no carry-in: funded 0, so needed = T_m,
--   underfunded = max(0, T_m − assigned) and progress = assigned / T_m. The current month and
--   earlier ones, set_aside, by-date and balance targets, the snooze and every money column are as
--   before (20261023000000_target_snooze.sql). category_months() returns it, so the budget screen,
--   the Underfunded list and its Assign all, the monthly review and Claude's queries alike see a
--   future month's refill targets ask for their whole amount. The parity report (rules §16 check
--   7) compares no month after today's, so it is unaffected.
-- * Quick assign gets a sixth mode, reduce_overfunding, the one that reads targets: per category,
--   the excess over its target in p_month (§17: monthly and weekly assigned − needed; by date
--   funded + assigned − T; balance available − B), for a target that applies that month, is not
--   snoozed, and with something assigned; the new amount is assigned − min(assigned, excess),
--   never below zero and never more. private.quick_assign_amounts computes it beside the other
--   four amounts (column reduce_overfunding, the amount it would leave), so the preview and the
--   write cannot differ.
-- * The excess depends on today (a future month's refill target needs its whole amount), so
--   quick_assign() and quick_assign_preview() take p_today, default null = today in Europe/Dublin,
--   as the app calls them and as category_months() without p_today reads it; the rules' examples
--   pass theirs. Signatures change (a trailing parameter with a default), so both are dropped and
--   created again with their grants (authenticated only) and comments; the private helpers too.
-- * The preview's categories carry reduce_overfunding; the mode's whole-month figures come in a
--   new list, target_modes, beside modes (which keeps the five modes from history and reset), so
--   an app from before this migration, which lists every entry of modes, never shows a mode it
--   cannot name.

-- 1. Refill targets in future months (rules §13) ---------------------------------------------------

create or replace function private.engine_targets(p_budget uuid, p_today date, p_through date)
returns table (category_id uuid, month date, carry_in bigint, assigned bigint, activity bigint, available bigint,
               needed bigint, underfunded bigint, progress int, state text,
               target_amount bigint, funded bigint, due_month date, months_left int)
language sql stable set search_path = '' as $$
  with g as (
    select * from private.engine_categories(p_budget, p_today, p_through)
  ), t as (
    select x.category_id, x.type, x.amount, x.mode, x.weekday, x.due_month as anchor, x.repeat, x.created_month,
           case when x.type = 'spending_by_date' and x.repeat = 'yearly'
                then private.add_months(x.due_month, 12 * greatest(0, ceil(
                       (private.month_index(x.created_month) - private.month_index(x.due_month)) / 12.0)::int))
           end as first_due
    from public.targets x
    where x.budget_id = p_budget
  ), d as (
    select g.category_id, g.month, g.carry_in, g.assigned, g.available,
           t.type, t.mode, t.repeat, t.anchor, t.created_month, t.first_due,
           case when t.type = 'spending_weekly' then t.amount * private.weekday_count(g.month, t.weekday)
                else t.amount end as tm,
           case when t.type = 'spending_by_date' and t.repeat = 'yearly'
                  then private.add_months(t.anchor, 12 * greatest(0, ceil(
                         (private.month_index(g.month) - private.month_index(t.anchor)) / 12.0)::int))
                when t.type in ('spending_by_date', 'balance_by_date') then t.anchor
           end as d_eff
    from g join t on t.category_id = g.category_id and g.month >= t.created_month
  ), c as (
    select d.*,
           case when d.type = 'spending_by_date' then
             case when d.repeat = 'once' or d.d_eff = d.first_due then d.created_month
                  else private.add_months(d.d_eff, -11) end
           end as cycle_start,
           d.type = 'spending_by_date' and d.repeat = 'once' and d.month > d.anchor as once_past_due
    from d
  ), f as (
    select c.*,
           case
             when c.type = 'spending_by_date' then
               coalesce(sum(c.assigned) over (partition by c.category_id, c.cycle_start order by c.month
                                             rows between unbounded preceding and 1 preceding), 0)
               + case when c.mode = 'refill'
                      then first_value(c.carry_in) over (partition by c.category_id, c.cycle_start order by c.month)
                      else 0 end
             when c.type in ('balance', 'balance_by_date') then c.available - c.assigned
             -- rules §13 "Future months": after today's month a refill target's carry-in does not count
             when c.mode = 'refill' and c.month <= private.month_of(p_today) then c.carry_in
             else 0
           end as funded,
           case when c.d_eff is not null
                then greatest(1, private.month_index(c.d_eff) - private.month_index(c.month) + 1) end as months_left
    from c
  ), n as (
    select f.*,
           case
             when f.type = 'balance' or f.once_past_due then 0
             when f.type in ('spending_monthly', 'spending_weekly') then greatest(0, f.tm - f.funded)
             else greatest(0, private.round_div(f.tm - f.funded, f.months_left))
           end as needed
    from f
  ), s as (
    select n.*,
           case
             when n.once_past_due then 0
             when n.type in ('spending_monthly', 'spending_weekly') then greatest(0, n.tm - n.funded - n.assigned)
             else greatest(0, n.needed - n.assigned)
           end as underfunded,
           private.pct(n.funded + n.assigned, n.tm) as progress
    from n
  ), z as (
    -- rules §13 "Snooze": the months in which a target asks for nothing
    select x.category_id, x.month from public.target_snoozes x where x.budget_id = p_budget
  )
  select g.category_id, g.month, g.carry_in, g.assigned, g.activity, g.available,
         s.needed::bigint,
         (case when z.month is not null then 0 else s.underfunded end)::bigint,
         s.progress,
         case
           when s.type is null then null
           when z.month is not null then 'snoozed'
           when s.type = 'balance' then case when s.available >= s.tm then 'complete' else 'on_track' end
           when s.type = 'balance_by_date' and s.available >= s.tm then 'complete'
           when s.type = 'balance_by_date' and s.month > s.anchor then 'overdue'
           when s.once_past_due then
             case when s.progress = 100 then 'complete' else 'overdue' end
           when s.underfunded = 0 then 'funded'
           else 'underfunded'
         end,
         s.tm::bigint, s.funded::bigint, s.d_eff, s.months_left
  from g
  left join s on s.category_id = g.category_id and s.month = g.month
  left join z on s.type is not null and z.category_id = g.category_id and z.month = g.month
$$;

comment on function public.category_months(uuid, date, date, date) is
  'Per category (null = Uncategorised) and month: carry_in, assigned, activity, available (budget-rules.md §3) and, where a target applies, needed, underfunded, progress, state (funded, underfunded, overdue, complete, on_track, or snoozed: a snoozed month asks for nothing, underfunded 0), target_amount (T or T_m), funded (before this month''s assignment; the base for balance targets; 0 for a refill target in a month after p_today''s, which asks for its whole amount), due_month (effective) and months_left (§13). Months as budget_months.';

-- 2. Quick assign's amounts, with Reduce overfunding (rules §17) -------------------------------------

drop function public.quick_assign(uuid, date, text, uuid);
drop function public.quick_assign_preview(uuid, date);
drop function private.quick_assign_amounts(uuid, date);
drop function private.quick_assign_pick(text, bigint, bigint, bigint, bigint);

create function private.quick_assign_amounts(p_budget uuid, p_month date, p_today date)
returns table (category_id uuid, in_whole_month boolean, sort_key bigint, assigned bigint, version int,
               assigned_last_month bigint, spent_last_month bigint, average_assigned bigint, average_spent bigint,
               reduce_overfunding bigint)
language sql stable set search_path = '' as $$
  with cats as (
    select c.id, not c.hidden and not coalesce(g.hidden, false) as in_whole_month,
           coalesce(g.sort_order, 2147483647)::bigint * 4294967296 + c.sort_order as sort_key
    from public.categories c
    left join public.category_groups g on g.id = c.group_id and g.deleted_at is null
    where c.budget_id = p_budget and not c.is_inflow and c.deleted_at is null
  ), prev as (
    select k as n, private.add_months(p_month, -k) as month from generate_series(1, 3) k
  ), activity as (
    select l.category_id, l.month, sum(l.amount_budget) as amount
    from public.v_budget_lines l
    where l.budget_id = p_budget and l.role = 'activity'
      and l.month >= private.add_months(p_month, -3) and l.month < p_month
    group by l.category_id, l.month
  ), hist as (
    select c.id, p.n, coalesce(a.amount, 0) as assigned, greatest(0, -coalesce(x.amount, 0)) as outflow
    from cats c cross join prev p
    left join public.assignments a on a.category_id = c.id and a.month = p.month
    left join activity x on x.category_id = c.id and x.month = p.month
  ), per_category as (
    select h.id,
           sum(h.assigned) filter (where h.n = 1) as assigned_last_month,
           sum(h.outflow) filter (where h.n = 1) as spent_last_month,
           sum(h.assigned) as assigned_3, sum(h.outflow) as outflow_3
    from hist h group by h.id
  ), excess as (
    -- rules §17 Reduce overfunding: what a category holds beyond its target in p_month, with §13's
    -- numbers as seen on p_today; none without a target that month, snoozed, or with nothing assigned
    select e.category_id,
           case t.type
             when 'spending_monthly' then greatest(0, e.assigned - e.needed)
             when 'spending_weekly' then greatest(0, e.assigned - e.needed)
             when 'spending_by_date' then greatest(0, e.funded + e.assigned - e.target_amount)
             when 'balance' then greatest(0, e.available - e.target_amount)
             when 'balance_by_date' then greatest(0, e.available - e.target_amount)
           end as amount
    from private.engine_targets(p_budget, p_today, p_month) e
    join public.targets t on t.category_id = e.category_id
    where e.month = p_month and e.state is not null and e.state <> 'snoozed' and e.assigned > 0
  )
  select c.id, c.in_whole_month, c.sort_key, coalesce(cur.amount, 0)::bigint, cur.version,
         p.assigned_last_month::bigint, p.spent_last_month::bigint,
         private.round_div(p.assigned_3, 3), private.round_div(p.outflow_3, 3),
         -- assigned − min(assigned, excess); a category with no excess row (assigned ≤ 0 among them) keeps its amount
         (case when x.amount is null then coalesce(cur.amount, 0) else cur.amount - least(cur.amount, x.amount) end)::bigint
  from cats c
  join per_category p on p.id = c.id
  left join public.assignments cur on cur.category_id = c.id and cur.month = p_month
  left join excess x on x.category_id = c.id
$$;
comment on function private.quick_assign_amounts(uuid, date, date) is
  'Per live spending category: what it has in p_month, its four quick amounts from history and what Reduce overfunding would leave it, with targets as seen on p_today (budget-rules.md §17). Internal; the callers check membership.';

-- The amount a mode gives a category, or null for an unknown mode.
create function private.quick_assign_pick(p_mode text, p_assigned_last_month bigint, p_spent_last_month bigint,
                                          p_average_assigned bigint, p_average_spent bigint,
                                          p_reduce_overfunding bigint) returns bigint
language plpgsql immutable set search_path = '' as $$
begin
  return case p_mode
    when 'assigned_last_month' then p_assigned_last_month
    when 'spent_last_month' then p_spent_last_month
    when 'average_assigned' then p_average_assigned
    when 'average_spent' then p_average_spent
    when 'reset' then 0
    when 'reduce_overfunding' then p_reduce_overfunding
  end;
end $$;

create or replace function private.require_quick_assign_args(p_month date, p_mode text) returns void
language plpgsql immutable set search_path = '' as $$
begin
  if p_month is null or extract(day from p_month) <> 1 then
    raise exception 'p_month must be the first day of a month' using errcode = '22023';
  end if;
  if p_mode is null or p_mode not in ('assigned_last_month', 'spent_last_month', 'average_assigned', 'average_spent', 'reset',
                                      'reduce_overfunding') then
    raise exception 'p_mode must be assigned_last_month, spent_last_month, average_assigned, average_spent, reset or reduce_overfunding'
      using errcode = '22023';
  end if;
end $$;

-- 3. The writer ------------------------------------------------------------------------------------

create function public.quick_assign(p_budget uuid, p_month date, p_mode text, p_category uuid default null,
                                    p_today date default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  c record;
  r record;
  v_today date := coalesce(p_today, (pg_catalog.now() at time zone 'Europe/Dublin')::date);
  v_after bigint;
  v_version int;
  v_changed jsonb := '[]'::jsonb;
  v_before_total bigint := 0;
  v_after_total bigint := 0;
begin
  perform private.require_user();
  perform private.require_member(p_budget);
  perform private.require_quick_assign_args(p_month, p_mode);
  if p_category is not null then
    select x.is_inflow, x.deleted_at into c from public.categories x
    where x.id = p_category and x.budget_id = p_budget;
    if not found then
      raise exception 'no category % in this budget', p_category using errcode = 'P0002';
    end if;
    if c.is_inflow then
      raise exception 'Inflow: Ready to Assign cannot be assigned to' using errcode = '22023';
    end if;
    if c.deleted_at is not null then
      raise exception 'category % is deleted', p_category using errcode = '22023';
    end if;
  end if;

  -- the month's rows in scope, locked before they are read, so each amount replaced is the one
  -- written over (a row created meanwhile by the other phone makes assign() refuse with EE409)
  perform 1 from public.assignments a
  where a.budget_id = p_budget and a.month = p_month and (p_category is null or a.category_id = p_category)
  for update;

  for r in
    select q.* from private.quick_assign_amounts(p_budget, p_month, v_today) q
    where (p_category is null and q.in_whole_month) or q.category_id = p_category
    order by q.sort_key, q.category_id
  loop
    v_after := private.quick_assign_pick(p_mode, r.assigned_last_month, r.spent_last_month, r.average_assigned,
                                         r.average_spent, r.reduce_overfunding);
    v_before_total := v_before_total + r.assigned;
    v_after_total := v_after_total + v_after;
    if v_after <> r.assigned then
      v_version := public.assign(r.category_id, p_month, v_after, r.version);
      v_changed := v_changed || jsonb_build_array(jsonb_build_object(
        'category_id', r.category_id, 'before', r.assigned, 'after', v_after, 'version', v_version));
    end if;
  end loop;

  return jsonb_build_object('changed', v_changed, 'total_before', v_before_total, 'total_after', v_after_total);
end $$;
comment on function public.quick_assign(uuid, date, text, uuid, date) is
  'Quick assign (budget-rules.md §17): set what is assigned in p_month (a month''s first day). p_mode: assigned_last_month, spent_last_month, average_assigned, average_spent or reset, from each category''s last three months, or reduce_overfunding, which takes back what a category holds beyond its target (targets as seen on p_today, default today in Europe/Dublin). With p_category one live category (hidden ones too); without it every live category not hidden and not in a hidden group. Changed categories are written through assign() in one transaction (EE409 when one changed meanwhile); over-assigning is allowed. Returns {changed: [{category_id, before, after, version}], total_before, total_after}. The app only; audited.';

-- 4. The preview -----------------------------------------------------------------------------------

create function public.quick_assign_preview(p_budget uuid, p_month date, p_today date default null) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_today date := coalesce(p_today, (pg_catalog.now() at time zone 'Europe/Dublin')::date);
  v_l bigint;
  v_a bigint;
  v_rta bigint;
  v_out jsonb;
begin
  perform private.require_member(p_budget);
  perform private.require_quick_assign_args(p_month, 'reset');
  select m.l, m.a, m.rta into v_l, v_a, v_rta
  from private.engine_months(p_budget, v_today, p_month) m where m.month = p_month;

  -- the amounts once; each mode's whole-month totals from them, as quick_assign() would write
  with q as materialized (
    select * from private.quick_assign_amounts(p_budget, p_month, v_today)
  ), per_mode as (
    select m.n, m.mode, q.assigned,
           private.quick_assign_pick(m.mode, q.assigned_last_month, q.spent_last_month, q.average_assigned,
                                     q.average_spent, q.reduce_overfunding) as after
    from (values (1, 'assigned_last_month'), (2, 'spent_last_month'), (3, 'average_assigned'),
                 (4, 'average_spent'), (5, 'reset'), (6, 'reduce_overfunding')) as m(n, mode)
    left join q on q.in_whole_month
  ), totals as (
    select p.n, p.mode, count(*) filter (where p.after <> p.assigned) as changed,
           count(*) filter (where p.after <> 0) as nonzero,
           coalesce(sum(p.assigned), 0)::bigint as total_before, coalesce(sum(p.after), 0)::bigint as total_after
    from per_mode p group by p.n, p.mode
  ), shown as (
    select t.n, jsonb_build_object(
             'mode', t.mode, 'changed', t.changed, 'nonzero', t.nonzero, 'total_before', t.total_before,
             'total_after', t.total_after,
             'rta_after', case when v_l is null then null
                               else (v_l - (t.total_after - t.total_before))
                                    - least(greatest(0, v_l - (t.total_after - t.total_before)), greatest(0, v_a)) end) as j
    from totals t
  )
  select jsonb_build_object(
    'month', p_month, 'rta', v_rta,
    'categories', (select coalesce(jsonb_agg(jsonb_build_object(
                     'category_id', q.category_id, 'in_whole_month', q.in_whole_month, 'assigned', q.assigned,
                     'version', q.version, 'assigned_last_month', q.assigned_last_month,
                     'spent_last_month', q.spent_last_month, 'average_assigned', q.average_assigned,
                     'average_spent', q.average_spent, 'reduce_overfunding', q.reduce_overfunding)
                     order by q.sort_key, q.category_id), '[]'::jsonb)
                   from q),
    -- the modes from history and reset, as before this migration; then the modes that read targets
    'modes', (select jsonb_agg(s.j order by s.n) from shown s where s.n <= 5),
    'target_modes', (select jsonb_agg(s.j order by s.n) from shown s where s.n > 5))
  into v_out;
  return v_out;
end $$;
comment on function public.quick_assign_preview(uuid, date, date) is
  'What quick_assign() would do in p_month (budget-rules.md §17), before anything is written, with targets as seen on p_today (default today in Europe/Dublin): {month, rta, categories: [{category_id, in_whole_month, assigned, version, assigned_last_month, spent_last_month, average_assigned, average_spent, reduce_overfunding}], modes: [{mode, changed, nonzero, total_before, total_after, rta_after}] for the five modes from history and reset, target_modes: the same for reduce_overfunding} for the whole month. Members only; read only; the app only.';

-- 5. Grants ----------------------------------------------------------------------------------------

revoke all on function private.quick_assign_amounts(uuid, date, date),
  private.quick_assign_pick(text, bigint, bigint, bigint, bigint, bigint) from public;
revoke all on function public.quick_assign(uuid, date, text, uuid, date), public.quick_assign_preview(uuid, date, date) from public;
grant execute on function public.quick_assign(uuid, date, text, uuid, date), public.quick_assign_preview(uuid, date, date)
  to authenticated;
