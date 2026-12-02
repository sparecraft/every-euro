-- Targets as YNAB computes them (docs/budget-rules.md §13, Examples 35 and 40), found by the
-- first real migration's parity report (§16 check 7) on 2026-10-22:
-- * spending_monthly and spending_weekly compare funded + assigned with the month's target:
--   underfunded = max(0, T_m − funded − assigned). It differs from max(0, needed − assigned)
--   only when a refill target's carry-in exceeds T_m and money is moved out.
-- * a once target asks for nothing after its due month: needed and underfunded are 0 there;
--   the state is still complete or overdue.
-- Otherwise private.engine_targets is unchanged from 20261021230500_engine.sql.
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
             when c.mode = 'refill' then c.carry_in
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
  )
  select g.category_id, g.month, g.carry_in, g.assigned, g.activity, g.available,
         s.needed::bigint, s.underfunded::bigint, s.progress,
         case
           when s.type is null then null
           when s.type = 'balance' then case when s.available >= s.tm then 'complete' else 'on_track' end
           when s.type = 'balance_by_date' and s.available >= s.tm then 'complete'
           when s.type = 'balance_by_date' and s.month > s.anchor then 'overdue'
           when s.once_past_due then
             case when s.progress = 100 then 'complete' else 'overdue' end
           when s.underfunded = 0 then 'funded'
           else 'underfunded'
         end,
         s.tm::bigint, s.funded::bigint, s.d_eff, s.months_left
  from g left join s on s.category_id = g.category_id and s.month = g.month
$$;
