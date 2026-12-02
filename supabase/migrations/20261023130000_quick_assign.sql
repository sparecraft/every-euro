-- Quick assign (docs/budget-rules.md §17 and Examples 46–50; data-model.md §4 quick_assign).
-- 2026-10-23, after YNAB's quick-budget options: set what is assigned to one category, or to the
-- whole month, from the category's own last three months.
--
-- * private.quick_assign_amounts(p_budget, p_month): every live spending category of the budget
--   with what it has in p_month (amount and version) and its four quick amounts: assigned last
--   month, spent last month (outflow = max(0, −activity), so refunds net and a month of refunds
--   spent 0), the mean of the last three months' assigned and of their outflows (each month
--   floored before the sum), divided by 3 and rounded half away from zero (private.round_div).
--   in_whole_month marks the categories the whole-month mode touches: not hidden, not in a hidden
--   group. The one place these numbers are computed, so the preview and the write cannot differ.
-- * quick_assign(p_budget, p_month, p_mode, p_category default null): p_mode is
--   assigned_last_month, spent_last_month, average_assigned, average_spent or reset; with
--   p_category that one live category (hidden ones too), without it the whole month. Each
--   category whose amount differs from what it has is written through assign() with the version
--   just read, under a lock on the month's rows, so versions, the audit trigger and EE409 behave
--   exactly as for a typed amount; one transaction, all or nothing. Over-assigning is allowed
--   (rules §2). Returns {changed: [{category_id, before, after, version}], total_before,
--   total_after}, the totals over the categories in scope. The app only: Claude writes no
--   budgeting state (data-model.md §4).
-- * quick_assign_preview(p_budget, p_month): what the app's Quick assign sheet and the category
--   detail's chips show before anything is written: the month's RTA, each category's amounts
--   and, per mode for the whole month, how many categories it changes, how many end up non-zero,
--   the totals and RTA(m) afterwards (rules §17: L falls by the difference, A is unchanged). Read
--   only, members only, the app only.

-- 1. The amounts ----------------------------------------------------------------------------------

create function private.quick_assign_amounts(p_budget uuid, p_month date)
returns table (category_id uuid, in_whole_month boolean, sort_key bigint, assigned bigint, version int,
               assigned_last_month bigint, spent_last_month bigint, average_assigned bigint, average_spent bigint)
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
  )
  select c.id, c.in_whole_month, c.sort_key, coalesce(cur.amount, 0)::bigint, cur.version,
         p.assigned_last_month::bigint, p.spent_last_month::bigint,
         private.round_div(p.assigned_3, 3), private.round_div(p.outflow_3, 3)
  from cats c
  join per_category p on p.id = c.id
  left join public.assignments cur on cur.category_id = c.id and cur.month = p_month
$$;
comment on function private.quick_assign_amounts(uuid, date) is
  'Per live spending category: what it has in p_month and its quick amounts (budget-rules.md §17). Internal; the callers check membership.';

-- The amount a mode gives a category, or an error for an unknown mode.
create function private.quick_assign_pick(p_mode text, p_assigned_last_month bigint, p_spent_last_month bigint,
                                          p_average_assigned bigint, p_average_spent bigint) returns bigint
language plpgsql immutable set search_path = '' as $$
begin
  return case p_mode
    when 'assigned_last_month' then p_assigned_last_month
    when 'spent_last_month' then p_spent_last_month
    when 'average_assigned' then p_average_assigned
    when 'average_spent' then p_average_spent
    when 'reset' then 0
  end;
end $$;

create function private.require_quick_assign_args(p_month date, p_mode text) returns void
language plpgsql immutable set search_path = '' as $$
begin
  if p_month is null or extract(day from p_month) <> 1 then
    raise exception 'p_month must be the first day of a month' using errcode = '22023';
  end if;
  if p_mode is null or p_mode not in ('assigned_last_month', 'spent_last_month', 'average_assigned', 'average_spent', 'reset') then
    raise exception 'p_mode must be assigned_last_month, spent_last_month, average_assigned, average_spent or reset'
      using errcode = '22023';
  end if;
end $$;

-- 2. The writer -----------------------------------------------------------------------------------

create function public.quick_assign(p_budget uuid, p_month date, p_mode text, p_category uuid default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  c record;
  r record;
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
    select q.* from private.quick_assign_amounts(p_budget, p_month) q
    where (p_category is null and q.in_whole_month) or q.category_id = p_category
    order by q.sort_key, q.category_id
  loop
    v_after := private.quick_assign_pick(p_mode, r.assigned_last_month, r.spent_last_month, r.average_assigned,
                                         r.average_spent);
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
comment on function public.quick_assign(uuid, date, text, uuid) is
  'Quick assign (budget-rules.md §17): set what is assigned in p_month (a month''s first day) from each category''s last three months. p_mode: assigned_last_month, spent_last_month, average_assigned, average_spent or reset. With p_category one live category (hidden ones too); without it every live category not hidden and not in a hidden group. Changed categories are written through assign() in one transaction (EE409 when one changed meanwhile); over-assigning is allowed. Returns {changed: [{category_id, before, after, version}], total_before, total_after}. The app only; audited.';

-- 3. The preview ----------------------------------------------------------------------------------

create function public.quick_assign_preview(p_budget uuid, p_month date) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_today date := (pg_catalog.now() at time zone 'Europe/Dublin')::date;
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
    select * from private.quick_assign_amounts(p_budget, p_month)
  ), per_mode as (
    select m.n, m.mode, q.assigned,
           private.quick_assign_pick(m.mode, q.assigned_last_month, q.spent_last_month, q.average_assigned,
                                     q.average_spent) as after
    from (values (1, 'assigned_last_month'), (2, 'spent_last_month'), (3, 'average_assigned'),
                 (4, 'average_spent'), (5, 'reset')) as m(n, mode)
    left join q on q.in_whole_month
  ), totals as (
    select p.n, p.mode, count(*) filter (where p.after <> p.assigned) as changed,
           count(*) filter (where p.after <> 0) as nonzero,
           coalesce(sum(p.assigned), 0)::bigint as total_before, coalesce(sum(p.after), 0)::bigint as total_after
    from per_mode p group by p.n, p.mode
  )
  select jsonb_build_object(
    'month', p_month, 'rta', v_rta,
    'categories', (select coalesce(jsonb_agg(jsonb_build_object(
                     'category_id', q.category_id, 'in_whole_month', q.in_whole_month, 'assigned', q.assigned,
                     'version', q.version, 'assigned_last_month', q.assigned_last_month,
                     'spent_last_month', q.spent_last_month, 'average_assigned', q.average_assigned,
                     'average_spent', q.average_spent) order by q.sort_key, q.category_id), '[]'::jsonb)
                   from q),
    'modes', (select jsonb_agg(jsonb_build_object(
                'mode', t.mode, 'changed', t.changed, 'nonzero', t.nonzero, 'total_before', t.total_before,
                'total_after', t.total_after,
                'rta_after', case when v_l is null then null
                                  else (v_l - (t.total_after - t.total_before))
                                       - least(greatest(0, v_l - (t.total_after - t.total_before)), greatest(0, v_a)) end)
              order by t.n)
              from totals t))
  into v_out;
  return v_out;
end $$;
comment on function public.quick_assign_preview(uuid, date) is
  'What quick_assign() would do in p_month (budget-rules.md §17), before anything is written: {month, rta, categories: [{category_id, in_whole_month, assigned, version, assigned_last_month, spent_last_month, average_assigned, average_spent}], modes: [{mode, changed, nonzero, total_before, total_after, rta_after}]} for the whole month. Members only; read only; the app only.';

-- 4. Grants ---------------------------------------------------------------------------------------

revoke all on function private.quick_assign_amounts(uuid, date), private.quick_assign_pick(text, bigint, bigint, bigint, bigint),
  private.require_quick_assign_args(date, text) from public;
revoke all on function public.quick_assign(uuid, date, text, uuid), public.quick_assign_preview(uuid, date) from public;
grant execute on function public.quick_assign(uuid, date, text, uuid), public.quick_assign_preview(uuid, date)
  to authenticated;
