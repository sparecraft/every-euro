-- The budget engine: v_budget_lines, budget_months(), category_months() and
-- account_balances(), plus thin wrappers that supply today in Europe/Dublin. Implements
-- docs/budget-rules.md §0–§13 and docs/data-model.md §1 decision 1 and §5. Replaces the M0
-- test-only draft (engine/tests/draft-engine.sql).
--
-- Structure: the entry points are security definer with one membership check up front, so
-- their plans never run under row-level security; the private engine_* functions they call
-- have no grants. The engine never reads the clock: p_today (rules §0) only sets the month
-- range and the cleared/working balances. No recursion: category rollover
-- available(m) = max(0, available(m−1)) + x(m) has the closed form "running sum minus its
-- running minimum" (Lindley), so two window passes compute every category and month.

-- 1. What the engine counts -----------------------------------------------------------------

create view public.v_budget_lines with (security_invoker = true) as
with raw as (
  select t.budget_id, t.id as transaction_id, null::uuid as line_id, t.account_id, t.date, t.payee_id,
         t.category_id, t.transfer_id, t.amount, t.amount_budget, t.memo, t.bank_payee_raw, t.cleared, t.approved, t.kind
  from public.transactions t
  where t.deleted_at is null and not t.is_split
  union all
  select l.budget_id, t.id, l.id, t.account_id, t.date, t.payee_id, l.category_id, l.transfer_id,
         l.amount, l.amount_budget, coalesce(l.memo, t.memo), t.bank_payee_raw, t.cleared, t.approved, t.kind
  from public.transaction_lines l join public.transactions t on t.id = l.transaction_id
  where t.deleted_at is null and t.is_split
), sided as (
  -- the transfer partner by a window over transfer_id, never a self-join (data-model.md §5)
  select r.*, a.name as account_name, a.on_budget, a.currency,
         count(*) over w as sides,
         count(*) filter (where a.on_budget) over w as on_budget_sides,
         min(r.account_id::text) over w as account_min,
         max(r.account_id::text) over w as account_max
  from raw r join public.accounts a on a.id = r.account_id
  window w as (partition by r.budget_id, r.transfer_id)
)
select s.budget_id, b.name as budget_name,
       s.transaction_id, s.line_id, s.account_id, s.account_name, s.on_budget, s.currency as account_currency,
       s.date, (s.date - (extract(day from s.date)::int - 1)) as month,
       s.payee_id, p.name as payee_name, s.category_id, c.name as category_name,
       s.transfer_id,
       case when s.transfer_id is null or s.sides <> 2 then null
            when s.account_min = s.account_id::text then s.account_max::uuid
            else s.account_min::uuid end as transfer_account_id,
       case when s.transfer_id is null or s.sides <> 2 then null
            else s.on_budget_sides - (case when s.on_budget then 1 else 0 end) > 0 end as transfer_on_budget,
       s.amount, s.amount_budget, s.memo, s.bank_payee_raw, s.cleared, s.approved, s.kind,
       case
         when not s.on_budget then 'off_budget'
         when s.transfer_id is not null and s.sides = 2 and s.on_budget_sides = 2 then 'transfer'
         when s.category_id is null then 'uncategorised'
         when c.is_inflow then 'income'
         else 'activity'
       end as role
from sided s
left join public.budgets b on b.id = s.budget_id
left join public.payees p on p.id = s.payee_id
left join public.categories c on c.id = s.category_id;

comment on view public.v_budget_lines is
  'Every live non-split transaction and split line, as the engine counts it (budget-rules.md §1–§6). role: income (Inflow: Ready to Assign in an on-budget account), activity (a category), uncategorised (on-budget, no category, no on-budget transfer partner), transfer (between two on-budget accounts: no budget effect), off_budget (balances only). Amounts: amount in the account currency, amount_budget in the budget currency. Filter by budget_id and month; a filter on anything else still computes the whole budget first.';
grant select on public.v_budget_lines to authenticated, claude_reader;

-- 2. Categories by month (rules §2–§3) -------------------------------------------------------

-- first_month and last_month (rules §0).
create function private.engine_bounds(p_budget uuid, p_today date, out first_month date, out last_month date)
language sql stable set search_path = '' as $$
  select least((select private.month_of(min(t.date)) from public.transactions t
                where t.budget_id = p_budget and t.deleted_at is null),
               (select min(a.month) from public.assignments a where a.budget_id = p_budget and a.amount <> 0),
               private.month_of(p_today)),
         greatest(private.add_months(private.month_of(p_today), 1),
                  (select private.month_of(max(t.date)) from public.transactions t
                   where t.budget_id = p_budget and t.deleted_at is null),
                  (select max(a.month) from public.assignments a where a.budget_id = p_budget and a.amount <> 0))
$$;

-- Every category (Uncategorised as category_id null) for every month from first_month to
-- last_month (rules §0), and on to p_through when a caller asks for later months, so the
-- budget screen can open a month before anything is assigned in it: such months have nothing
-- assigned or spent and carry forward like any empty month, at most 12 months past the
-- current month. With S the running sum of x = assigned + activity,
-- available(m) = S(m) − min(0, min over k < m of S(k)) and carry_in = available − x.
-- Deleted categories appear only if they still hold numbers (category_delete_check keeps
-- them empty), so the §2 invariant holds whatever happens.
create function private.engine_categories(p_budget uuid, p_today date, p_through date)
returns table (category_id uuid, month date, carry_in bigint, assigned bigint, activity bigint, available bigint)
language sql stable set search_path = '' as $$
  with activity as (
    select l.category_id, l.month, sum(l.amount_budget) as amount
    from public.v_budget_lines l
    where l.budget_id = p_budget and l.role in ('activity', 'uncategorised')
    group by l.category_id, l.month
  ), bounds as (
    select b.first_month,
           case when p_through is null then b.last_month
                else greatest(b.last_month, least(private.month_of(p_through),
                                                  private.add_months(private.month_of(p_today), 12)))
           end as through
    from private.engine_bounds(p_budget, p_today) b
  ), months as (
    select g::date as month
    from bounds b, generate_series(b.first_month::timestamp, b.through::timestamp, interval '1 month') g
  ), cats as (
    select c.id as category_id
    from public.categories c
    where c.budget_id = p_budget and not c.is_inflow
      and (c.deleted_at is null
           or exists (select 1 from activity x where x.category_id = c.id)
           or exists (select 1 from public.assignments s where s.category_id = c.id and s.amount <> 0))
    union all
    select null::uuid
  ), grid as (
    select c.category_id, m.month, coalesce(s.amount, 0) as assigned, coalesce(x.amount, 0) as activity
    from cats c cross join months m
    left join public.assignments s on s.category_id = c.category_id and s.month = m.month
    left join activity x on x.category_id is not distinct from c.category_id and x.month = m.month
  ), running as (
    select g.*, sum(g.assigned + g.activity) over (partition by g.category_id order by g.month) as s
    from grid g
  ), floored as (
    select r.*, least(0, coalesce(min(r.s) over (partition by r.category_id order by r.month
                                                rows between unbounded preceding and 1 preceding), 0)) as floor
    from running r
  )
  select f.category_id, f.month,
         (f.s - f.floor - f.assigned - f.activity)::bigint, f.assigned::bigint, f.activity::bigint,
         (f.s - f.floor)::bigint
  from floored f
$$;

-- 3. Months (rules §2) ------------------------------------------------------------------------

-- L(m) = Σ_{k≤m} income − Σ_{k≤m} assigned − Σ_{k<m} overspent; A(m) = Σ_{k>m} assigned;
-- F = min(max(0, L), max(0, A)); RTA = L − F; over_assigned_months = later months up to
-- last_month with RTA < 0 (the same whatever range was asked for).
create function private.engine_months(p_budget uuid, p_today date, p_through date)
returns table (month date, income bigint, assigned_total bigint, activity_total bigint, overspent bigint,
               l bigint, a bigint, f bigint, rta bigint, over_assigned_months date[])
language sql stable set search_path = '' as $$
  with per_month as (
    select g.month, sum(g.assigned) as assigned_total, sum(g.activity) as activity_total,
           sum(greatest(0, -g.available)) as overspent
    from private.engine_categories(p_budget, p_today, p_through) g
    group by g.month
  ), income as (
    select l.month, sum(l.amount_budget) as income
    from public.v_budget_lines l
    where l.budget_id = p_budget and l.role = 'income'
    group by l.month
  ), totals as (
    select p.*, coalesce(i.income, 0) as income from per_month p left join income i on i.month = p.month
  ), lafa as (
    select t.*,
           sum(t.income - t.assigned_total) over w
             - coalesce(sum(t.overspent) over (order by t.month rows between unbounded preceding and 1 preceding), 0) as l,
           sum(t.assigned_total) over () - sum(t.assigned_total) over w as a
    from totals t
    window w as (order by t.month)
  ), rta as (
    select x.*, least(greatest(0, x.l), greatest(0, x.a)) as f from lafa x
  )
  select r.month, r.income::bigint, r.assigned_total::bigint, r.activity_total::bigint, r.overspent::bigint,
         r.l::bigint, r.a::bigint, r.f::bigint, (r.l - r.f)::bigint,
         array(select r2.month from rta r2
               where r2.month > r.month and r2.month <= b.last_month and r2.l - r2.f < 0 order by r2.month)
  from rta r, private.engine_bounds(p_budget, p_today) b
$$;

-- 4. Targets (rules §13) ----------------------------------------------------------------------

-- Per category and month from the target's created_month on, with the target's current
-- parameters. funded is what counts toward the target before this month's assignment, so
-- progress = (funded + assigned) / target_amount for every type:
--   spending_monthly / weekly: 0 (set_aside) or carry_in (refill); target_amount = T or T_m;
--   spending_by_date: Σ assigned earlier in the cycle, plus carry_in at the cycle's first
--     month for refill; cycles are a partition key;
--   balance, balance_by_date: available − assigned (the base).
-- A by-date target's first cycle starts at created_month; each later yearly cycle starts the
-- month after the previous due month. A once target keeps one cycle after its due month.
-- Rules §13 writes the start as max(created_month, D_eff − 11), which agrees wherever the
-- target was created within the year before its first due month (Examples 37–40) but leaves
-- the earlier months of a target created further ahead outside any cycle, and would drop
-- what was assigned in them; starting at created_month keeps it (a reading, not yet a rule).
create function private.engine_targets(p_budget uuid, p_today date, p_through date)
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
           end as cycle_start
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
             when f.type = 'balance' then 0
             when f.type in ('spending_monthly', 'spending_weekly') then greatest(0, f.tm - f.funded)
             else greatest(0, private.round_div(f.tm - f.funded, f.months_left))
           end as needed
    from f
  ), s as (
    select n.*,
           greatest(0, n.needed - n.assigned) as underfunded,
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
           when s.type = 'spending_by_date' and s.repeat = 'once' and s.month > s.anchor then
             case when s.progress = 100 then 'complete' else 'overdue' end
           when s.underfunded = 0 then 'funded'
           else 'underfunded'
         end,
         s.tm::bigint, s.funded::bigint, s.d_eff, s.months_left
  from g left join s on s.category_id = g.category_id and s.month = g.month
$$;

-- 5. Entry points -----------------------------------------------------------------------------

create function private.require_member(p_budget uuid) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if private.app_user_id() is null then
    raise exception 'a signed-in user is required' using errcode = '42501';
  end if;
  if p_budget is null or not exists (select 1 from private.my_budget_ids() b where b = p_budget) then
    raise exception 'not a member of this budget' using errcode = '42501';
  end if;
end $$;

create function public.budget_months(p_budget uuid, p_from date, p_to date, p_today date)
returns table (month date, income bigint, assigned_total bigint, activity_total bigint, overspent bigint,
               l bigint, a bigint, f bigint, rta bigint, over_assigned_months date[])
language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require_member(p_budget);
  if p_today is null then
    raise exception 'p_today is required (budget-rules.md §0)' using errcode = '22004';
  end if;
  return query
    select m.* from private.engine_months(p_budget, p_today, p_to) m
    where m.month between private.month_of(p_from) and p_to
    order by m.month;
end $$;
comment on function public.budget_months(uuid, date, date, date) is
  'Per month: income, assigned_total, activity_total, overspent, L, A, F, RTA and later months with a negative RTA (budget-rules.md §2), for the months between p_from and p_to from first_month to last_month (§0), or on to p_to, at most 12 months past the current month. Cents in the budget currency. p_today is the Europe/Dublin date.';

create function public.category_months(p_budget uuid, p_from date, p_to date, p_today date)
returns table (category_id uuid, month date, carry_in bigint, assigned bigint, activity bigint, available bigint,
               needed bigint, underfunded bigint, progress int, state text,
               target_amount bigint, funded bigint, due_month date, months_left int)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require_member(p_budget);
  if p_today is null then
    raise exception 'p_today is required (budget-rules.md §0)' using errcode = '22004';
  end if;
  return query
    select c.* from private.engine_targets(p_budget, p_today, p_to) c
    where c.month between private.month_of(p_from) and p_to
    order by c.month, c.category_id nulls first;
end $$;
comment on function public.category_months(uuid, date, date, date) is
  'Per category (null = Uncategorised) and month: carry_in, assigned, activity, available (budget-rules.md §3) and, where a target applies, needed, underfunded, progress, state, target_amount (T or T_m), funded (before this month''s assignment; the base for balance targets), due_month (effective) and months_left (§13). Months as budget_months.';

-- Balances per account (rules §0, §8, §12): native and budget-currency balances over every
-- live row; cleared and working balances (native, as reconciliation compares) through p_as_of.
create function public.account_balances(p_budget uuid, p_as_of date)
returns table (account_id uuid, account_name text, on_budget boolean, currency char(3), closed boolean,
               balance_native bigint, balance_budget bigint, cleared_balance bigint, working_balance bigint)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require_member(p_budget);
  if p_as_of is null then
    raise exception 'p_as_of is required' using errcode = '22004';
  end if;
  return query
    select a.id, a.name, a.on_budget, a.currency, a.closed_at is not null,
           coalesce(sum(t.amount), 0)::bigint,
           coalesce(sum(t.amount_budget), 0)::bigint,
           coalesce(sum(t.amount) filter (where t.date <= p_as_of and t.cleared <> 'uncleared'), 0)::bigint,
           coalesce(sum(t.amount) filter (where t.date <= p_as_of), 0)::bigint
    from public.accounts a
    left join public.transactions t on t.account_id = a.id and t.deleted_at is null
    where a.budget_id = p_budget
    group by a.id
    order by a.sort_order, a.name;
end $$;
comment on function public.account_balances(uuid, date) is
  'Per account: balance_native (account currency) and balance_budget (budget currency, at historical rates) over every live row; cleared_balance (cleared and reconciled) and working_balance (all) through p_as_of, in the account currency (budget-rules.md §8, §12).';

-- Thin wrappers for the app: today in Europe/Dublin. The engine itself never reads the clock.
create function public.budget_months(p_budget uuid, p_from date, p_to date)
returns table (month date, income bigint, assigned_total bigint, activity_total bigint, overspent bigint,
               l bigint, a bigint, f bigint, rta bigint, over_assigned_months date[])
language sql stable set search_path = '' as $$
  select * from public.budget_months(p_budget, p_from, p_to, (pg_catalog.now() at time zone 'Europe/Dublin')::date) $$;

create function public.category_months(p_budget uuid, p_from date, p_to date)
returns table (category_id uuid, month date, carry_in bigint, assigned bigint, activity bigint, available bigint,
               needed bigint, underfunded bigint, progress int, state text,
               target_amount bigint, funded bigint, due_month date, months_left int)
language sql stable set search_path = '' as $$
  select * from public.category_months(p_budget, p_from, p_to, (pg_catalog.now() at time zone 'Europe/Dublin')::date) $$;

create function public.account_balances(p_budget uuid)
returns table (account_id uuid, account_name text, on_budget boolean, currency char(3), closed boolean,
               balance_native bigint, balance_budget bigint, cleared_balance bigint, working_balance bigint)
language sql stable set search_path = '' as $$
  select * from public.account_balances(p_budget, (pg_catalog.now() at time zone 'Europe/Dublin')::date) $$;

-- 6. Nightly month summary (data-model.md §5 v_month_summary), run by pg_cron from M1c.
create function private.refresh_month_summary_cache(p_today date) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_from date := private.add_months(private.month_of(p_today), -13);
  v_to date := private.add_months(private.month_of(p_today), 2);
  b record;
begin
  for b in select x.id from public.budgets x loop
    delete from public.month_summary_cache c where c.budget_id = b.id;
    insert into public.month_summary_cache (budget_id, month, payload)
    select b.id, m.month, to_jsonb(m) - 'month'
    from private.engine_months(b.id, p_today, v_to) m
    where m.month between v_from and v_to;
  end loop;
end $$;

revoke all on function private.engine_bounds(uuid, date), private.engine_categories(uuid, date, date),
  private.engine_months(uuid, date, date), private.engine_targets(uuid, date, date), private.require_member(uuid),
  private.refresh_month_summary_cache(date) from public;
revoke all on function public.budget_months(uuid, date, date, date), public.category_months(uuid, date, date, date),
  public.account_balances(uuid, date), public.budget_months(uuid, date, date),
  public.category_months(uuid, date, date), public.account_balances(uuid) from public;
grant execute on function public.budget_months(uuid, date, date, date), public.category_months(uuid, date, date, date),
  public.account_balances(uuid, date), public.budget_months(uuid, date, date),
  public.category_months(uuid, date, date), public.account_balances(uuid)
  to authenticated, claude_reader;
