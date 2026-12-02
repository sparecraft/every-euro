-- Target snooze (docs/budget-rules.md §13 "Snooze" and Example 45; data-model.md §2
-- target_snoozes, §3, §4 snooze_target): snooze a category's target for the current month.
--
-- * target_snoozes: one row per category and month in which its target is snoozed. budget_id as
--   on every budget-scoped table, a composite foreign key to categories (id, budget_id) so a
--   snooze cannot leave its budget, and a foreign key to targets on delete cascade: a snooze
--   belongs to the target, so removing the target (delete_target, delete_category) removes its
--   snoozes. Row-level security in the one policy shape: members and their Claude roles read it;
--   no app role inserts, updates or deletes it (snooze_target() is the only writer). Audited.
-- * snooze_target(p_category, p_month, p_snoozed): a member snoozes (true) or un-snoozes (false)
--   the target of a category of their budget for the month of p_month. Snoozing needs a target
--   and a month that has not passed (Europe/Dublin); un-snoozing works for any month. Returns
--   whether anything changed. The app only: Claude writes no budgeting state (data-model.md §4).
-- * private.engine_targets: in a snoozed month the target's underfunded is 0 and its state is
--   'snoozed'; needed, funded, progress, target_amount, due_month and months_left are as without
--   the snooze, and no other month changes (a snooze moves no money). Otherwise unchanged from
--   20261022220000_targets_ynab_parity.sql. category_months() returns it, so the app's totals,
--   strips and Underfunded list, the monthly review and Claude's queries all leave it out alike.

-- 1. The table ------------------------------------------------------------------------------------

create table public.target_snoozes (
  budget_id   uuid not null references public.budgets,
  category_id uuid not null references public.targets (category_id) on delete cascade,
  month       date not null check (extract(day from month) = 1),
  created_by  text,
  created_at  timestamptz not null default now(),
  primary key (budget_id, category_id, month),
  foreign key (category_id, budget_id) references public.categories (id, budget_id)
);
create index target_snoozes_category on public.target_snoozes (category_id, month);
comment on table public.target_snoozes is
  'Months in which a category''s target is snoozed (budget-rules.md §13): that month the target asks for nothing (underfunded 0, state snoozed). Written only by snooze_target(); removed with the target.';

alter table public.target_snoozes enable row level security;
create policy target_snoozes_sel on public.target_snoozes for select to authenticated, claude_reader
  using (budget_id in (select private.my_budget_ids()));
grant select on public.target_snoozes to authenticated, claude_reader;

create trigger audit after insert or update or delete on public.target_snoozes
  for each row execute function private.audit('category_id', 'month');

-- 2. The writer -----------------------------------------------------------------------------------

create function public.snooze_target(p_category uuid, p_month date, p_snoozed boolean) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  c record;
  v_month date := private.month_of(p_month);
  v_current date := private.month_of((pg_catalog.now() at time zone 'Europe/Dublin')::date);
begin
  perform private.require_user();
  select * into c from private.member_category_for_target(p_category);
  perform private.require_member(c.budget_id);
  if p_month is null then
    raise exception 'p_month is required' using errcode = '22004';
  end if;
  if p_snoozed is null then
    raise exception 'p_snoozed is required: true snoozes, false un-snoozes' using errcode = '22004';
  end if;

  if not p_snoozed then
    delete from public.target_snoozes x
    where x.budget_id = c.budget_id and x.category_id = c.id and x.month = v_month;
    return found;
  end if;

  perform 1 from public.targets t where t.category_id = c.id for share;
  if not found then
    raise exception '% has no target to snooze', c.name using errcode = '22023';
  end if;
  if v_month < v_current then
    raise exception '% has passed; a target is snoozed for this month or a later one', to_char(v_month, 'YYYY-MM')
      using errcode = '22023';
  end if;
  insert into public.target_snoozes (budget_id, category_id, month, created_by)
  values (c.budget_id, c.id, v_month, private.actor())
  on conflict do nothing;
  return found;
end $$;
comment on function public.snooze_target(uuid, date, boolean) is
  'Snooze (p_snoozed true) or un-snooze (false) the target of a category of your budget for the month of p_month (budget-rules.md §13): that month it asks for nothing (underfunded 0, state snoozed); nothing else changes. Snoozing needs a target and this month or a later one (Europe/Dublin); un-snoozing works for any month. Returns whether anything changed. The app only; audited.';

revoke all on function public.snooze_target(uuid, date, boolean) from public;
grant execute on function public.snooze_target(uuid, date, boolean) to authenticated;

-- 3. The engine -----------------------------------------------------------------------------------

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
  'Per category (null = Uncategorised) and month: carry_in, assigned, activity, available (budget-rules.md §3) and, where a target applies, needed, underfunded, progress, state (funded, underfunded, overdue, complete, on_track, or snoozed: a snoozed month asks for nothing, underfunded 0), target_amount (T or T_m), funded (before this month''s assignment; the base for balance targets), due_month (effective) and months_left (§13). Months as budget_months.';
