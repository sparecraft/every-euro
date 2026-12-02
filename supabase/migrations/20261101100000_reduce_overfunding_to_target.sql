-- Reduce overfunding brings a category down to its target (docs/budget-rules.md §17 "Reduce
-- overfunding", Examples 55–56; data-model.md §4 quick_assign). 2026-11-01, from Alice: a refill
-- target that had carried in several months of its amount gave back only this month's assignment
-- and kept the rest; it should reduce to the target.
--
-- * The excess is what p_month holds for the target beyond what it asks, carry-in included: for
--   a monthly or weekly target funded + assigned − T_m (funded as category_months() has it: a
--   refill target's carry-in through today's month, 0 for set_aside and for a refill target in a
--   later month), for a by-date target funded + assigned − T, for a balance target available − B,
--   as before for the last two.
-- * What goes back is that excess, at most the least the category has in p_month or any later
--   month (money taken from p_month is missing from every month it would have carried into), so it
--   never leaves a category overspent then or later, and in a month after today's at most what is
--   assigned, so a future month's assignment never goes below zero. engine_targets() already
--   computes every month through the budget's last, so the later months come from the same call. The new amount is assigned − that: it may now
--   be negative in today's month or an earlier one (YNAB's own Reduce overfunding does the same),
--   and a category with nothing assigned this month can give back what it carried in. Before, the
--   take was at most assigned and a category with assigned ≤ 0 was left alone.
-- * Only private.quick_assign_amounts changes, with its signature, so quick_assign(),
--   quick_assign_preview() and their grants stay as 20261027100000 made them; the preview and the
--   write still read the same amounts. quick_assign() writes a category with no assignment row
--   yet through assign() with a null version, as a typed amount does.

create or replace function private.quick_assign_amounts(p_budget uuid, p_month date, p_today date)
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
  ), e as materialized (
    select * from private.engine_targets(p_budget, p_today, p_month)
  ), later as (
    -- the least each category has from p_month on (months after the budget's last carry its figure)
    select l.category_id, min(l.available) as available from e l where l.month >= p_month group by l.category_id
  ), excess as (
    -- rules §17 Reduce overfunding: what goes back, the excess over the target in p_month with §13's
    -- numbers as seen on p_today, at most the least available from p_month on and, in a month after
    -- today's, at most what is assigned (least() skips the null of the current and earlier months);
    -- none without a target that month or snoozed
    select e.category_id,
           greatest(0, least(
             case t.type
               when 'spending_monthly' then e.funded + e.assigned - e.target_amount
               when 'spending_weekly' then e.funded + e.assigned - e.target_amount
               when 'spending_by_date' then e.funded + e.assigned - e.target_amount
               when 'balance' then e.available - e.target_amount
               when 'balance_by_date' then e.available - e.target_amount
             end,
             later.available,
             case when p_month > private.month_of(p_today) then greatest(0, e.assigned) end)) as amount
    from e
    join later on later.category_id = e.category_id
    join public.targets t on t.category_id = e.category_id
    where e.month = p_month and e.state is not null and e.state <> 'snoozed'
  )
  select c.id, c.in_whole_month, c.sort_key, coalesce(cur.amount, 0)::bigint, cur.version,
         p.assigned_last_month::bigint, p.spent_last_month::bigint,
         private.round_div(p.assigned_3, 3), private.round_div(p.outflow_3, 3),
         -- assigned − what goes back; a category with no excess row keeps its amount
         (coalesce(cur.amount, 0) - coalesce(x.amount, 0))::bigint
  from cats c
  join per_category p on p.id = c.id
  left join public.assignments cur on cur.category_id = c.id and cur.month = p_month
  left join excess x on x.category_id = c.id
$$;
comment on function private.quick_assign_amounts(uuid, date, date) is
  'Per live spending category: what it has in p_month, its four quick amounts from history and what Reduce overfunding would leave it (down to its target, carry-in included; negative possible in p_today''s month or an earlier one, never in a later one; never so far that it or a later month is overspent), with targets as seen on p_today (budget-rules.md §17). Internal; the callers check membership.';
