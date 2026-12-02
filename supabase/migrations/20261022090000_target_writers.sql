-- Targets from the app (docs/budget-rules.md §13; data-model.md §2 targets, §4). M6.
--
-- * set_target(p_category, p_type, p_amount, p_mode, p_weekday, p_due_month, p_repeat,
--   p_linked_account): a member sets the one target of a category of their budget, inserting it
--   or replacing its parameters (rules §1: at most one per category). The parameters must be
--   exactly those rules §13 gives the type, so the table's check never has to refuse anything:
--     spending_monthly  amount, mode                       (a linked account: debt payment)
--     spending_weekly   amount, mode, weekday 1–7 (ISO: 1 = Monday … 7 = Sunday)
--     spending_by_date  amount, mode, due month, repeat (yearly or once)
--     balance           amount
--     balance_by_date   amount, due month
--   An amount is whole cents above zero; a due month is stored as its first day (the anchor,
--   never advanced in storage); a once or balance-by-date due month before the current month is
--   refused unless it is the one already stored (editing an overdue target keeps its date). A
--   linked account belongs to the category's budget, is open, and is for spending_monthly only.
--   created_month is the current month (Europe/Dublin) when the target is created and stays
--   when it changes: the engine computes every month from created_month on with the current
--   parameters (rules §13). Inflow: Ready to Assign and deleted categories take none.
-- * delete_target(p_category): a member removes a category's target (no app role has a delete
--   grant on targets). Returns whether there was one.
-- The audit trigger on targets (M1a) records both, with the person as actor. Not Claude's
-- (data-model.md §4: Claude writes no budgeting state).

create function private.member_category_for_target(p_category uuid)
returns table (id uuid, budget_id uuid, name text, is_inflow boolean, deleted boolean)
language plpgsql security definer set search_path = '' as $$
begin
  return query
    select c.id, c.budget_id, c.name, c.is_inflow, c.deleted_at is not null
    from public.categories c
    where c.id = p_category and c.budget_id in (select private.my_budget_ids())
    for update of c;
  if not found then
    raise exception 'no category % in your budgets', p_category using errcode = 'P0002';
  end if;
end $$;

create function public.set_target(p_category uuid, p_type public.target_type, p_amount bigint,
                                  p_mode public.target_mode default null, p_weekday int default null,
                                  p_due_month date default null, p_repeat public.target_repeat default null,
                                  p_linked_account uuid default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  c record;
  prev record;
  v_current date := private.month_of((pg_catalog.now() at time zone 'Europe/Dublin')::date);
  v_due date := case when p_due_month is not null then private.month_of(p_due_month) end;
  v_ok boolean;
  v_needs text;
  t record;
begin
  perform private.require_user();
  select * into c from private.member_category_for_target(p_category);
  perform private.require_member(c.budget_id);
  if c.is_inflow then
    raise exception 'Inflow: Ready to Assign takes no target' using errcode = '22023';
  end if;
  if c.deleted then
    raise exception 'category % is deleted', c.name using errcode = '22023';
  end if;
  if p_type is null then
    raise exception 'a target needs a type' using errcode = '22004';
  end if;
  if p_amount is null or p_amount <= 0 then
    raise exception 'a target needs an amount above zero, in cents' using errcode = '22023';
  end if;

  -- exactly the parameters rules §13 gives the type
  v_ok := case p_type
    when 'spending_monthly' then p_mode is not null and p_weekday is null and v_due is null and p_repeat is null
    when 'spending_weekly'  then p_mode is not null and p_weekday is not null and v_due is null and p_repeat is null
    when 'spending_by_date' then p_mode is not null and p_weekday is null and v_due is not null and p_repeat is not null
    when 'balance'          then p_mode is null and p_weekday is null and v_due is null and p_repeat is null
    when 'balance_by_date'  then p_mode is null and p_weekday is null and v_due is not null and p_repeat is null
  end;
  if not v_ok then
    v_needs := case p_type
      when 'spending_monthly' then 'a mode (set_aside or refill) and no weekday, due month or repeat'
      when 'spending_weekly'  then 'a mode and a weekday, and no due month or repeat'
      when 'spending_by_date' then 'a mode, a due month and a repeat (yearly or once), and no weekday'
      when 'balance'          then 'only the amount: no mode, weekday, due month or repeat'
      when 'balance_by_date'  then 'the amount and a due month: no mode, weekday or repeat'
    end;
    raise exception 'a % target takes %', p_type, v_needs using errcode = '22023';
  end if;
  if p_weekday is not null and p_weekday not between 1 and 7 then
    raise exception 'the weekday is 1 (Monday) to 7 (Sunday), not %', p_weekday using errcode = '22023';
  end if;
  if p_linked_account is not null then
    if p_type <> 'spending_monthly' then
      raise exception 'only a monthly spending target links to an account (a debt payment)' using errcode = '22023';
    end if;
    if not exists (select 1 from public.accounts a
                   where a.id = p_linked_account and a.budget_id = c.budget_id and a.closed_at is null) then
      raise exception 'the linked account is not an open account of this budget' using errcode = '22023';
    end if;
  end if;

  select x.type, x.due_month, x.created_month into prev from public.targets x where x.category_id = c.id for update;
  if v_due is not null and v_due < v_current
     and (p_type = 'balance_by_date' or (p_type = 'spending_by_date' and p_repeat = 'once'))
     and v_due is distinct from prev.due_month then
    raise exception 'the due month % has passed; choose this month or a later one', to_char(v_due, 'YYYY-MM')
      using errcode = '22023';
  end if;

  insert into public.targets as x (category_id, budget_id, type, amount, mode, weekday, due_month, repeat,
                                   created_month, linked_account_id)
  values (c.id, c.budget_id, p_type, p_amount, p_mode, p_weekday, v_due, p_repeat, v_current, p_linked_account)
  on conflict (category_id) do update
    set type = excluded.type, amount = excluded.amount, mode = excluded.mode, weekday = excluded.weekday,
        due_month = excluded.due_month, repeat = excluded.repeat, linked_account_id = excluded.linked_account_id
  returning x.* into t;
  return jsonb_build_object(
    'category_id', t.category_id, 'type', t.type, 'amount', t.amount, 'mode', t.mode, 'weekday', t.weekday,
    'due_month', t.due_month, 'repeat', t.repeat, 'created_month', t.created_month,
    'linked_account_id', t.linked_account_id, 'created', prev.created_month is null);
end $$;
comment on function public.set_target(uuid, public.target_type, bigint, public.target_mode, int, date, public.target_repeat, uuid) is
  'Set the target of a category of your budget (budget-rules.md §13), creating it (created_month = this month in Europe/Dublin) or replacing its parameters (created_month kept). Exactly the parameters the type takes: spending_monthly amount and mode (optionally a linked account); spending_weekly amount, mode and ISO weekday; spending_by_date amount, mode, due month and repeat; balance amount; balance_by_date amount and due month. Amount in cents above zero; a once or balance-by-date due month must not have passed unless unchanged. Returns the stored target and whether it was created. The app only; audited.';

create function public.delete_target(p_category uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  c record;
begin
  perform private.require_user();
  select * into c from private.member_category_for_target(p_category);
  perform private.require_member(c.budget_id);
  delete from public.targets x where x.category_id = c.id;
  return found;
end $$;
comment on function public.delete_target(uuid) is
  'Remove the target of a category of your budget; the category''s numbers stay, only needed, underfunded, progress and state go. Returns whether there was one. The app only; audited.';

revoke all on function private.member_category_for_target(uuid) from public;
revoke all on function public.set_target(uuid, public.target_type, bigint, public.target_mode, int, date, public.target_repeat, uuid),
  public.delete_target(uuid) from public;
grant execute on function public.set_target(uuid, public.target_type, bigint, public.target_mode, int, date, public.target_repeat, uuid),
  public.delete_target(uuid) to authenticated;
