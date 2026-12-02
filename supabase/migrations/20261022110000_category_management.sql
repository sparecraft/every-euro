-- Category groups and categories managed from the budget screen (docs/budget-rules.md §1, §10;
-- data-model.md §4). Redesign (2026-10-22): until now the app wrote names, hiding and order
-- straight into the tables (column grants of M1a, which stay), and nothing could delete a group
-- or a category with history. These writers do it in one transaction each, under the caller's
-- membership, with the audit triggers of M1a recording every row they touch.
--
-- * update_category_group(p_group, p_name, p_sort_order, p_hidden): rename, reorder, hide or show
--   a live group of your budget; a null argument keeps that field. A name is trimmed, 1–100
--   characters.
-- * delete_category_group(p_group, p_move_to): soft-deletes a live group. A group that still holds
--   live categories (hidden ones included) is refused (23514) unless p_move_to names another live
--   group of the same budget: its categories then move there first, after that group's own and in
--   their order. Rows, assignments and targets stay with their categories (a group affects no
--   number, rules §1).
-- * update_category(p_category, p_name, p_group, p_sort_order, p_hidden): rename, move to another
--   live group of the same budget, reorder, hide or show a live category; null keeps. Inflow: Ready
--   to Assign is not changed here.
-- * delete_category(p_category, p_move_to): rules §10. An empty category (no live row or split
--   line of a live row, no assignment other than zero) is soft-deleted as it is. Otherwise
--   p_move_to (a live category of the same budget, not Inflow: Ready to Assign, not itself) takes
--   every live row and split line, and every month's assignment is added to its own (the deleted
--   category's is then zero, so trigger category_delete_check passes); without p_move_to it is
--   refused (23514). Payee defaults and rules that set the category follow it (or are cleared for
--   an empty one); its target is removed. Returns what moved.
-- The two categories are locked in id order, so two deletes into each other wait rather than
-- deadlock. Assignments change version (bump_version), so the other phone's next assign() of
-- either category is refused with EE409 and reloads. None is Claude's (data-model.md §4).

create function public.update_category_group(p_group uuid, p_name text default null, p_sort_order int default null,
                                             p_hidden boolean default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_name text := nullif(btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g')), '');
  g record;
begin
  perform private.require_user();
  select x.id, x.budget_id, x.deleted_at into g from public.category_groups x
  where x.id = p_group and x.budget_id in (select private.my_budget_ids())
  for update;
  if not found then
    raise exception 'no category group % in your budgets', p_group using errcode = 'P0002';
  end if;
  perform private.require_member(g.budget_id);
  if g.deleted_at is not null then
    raise exception 'this group is deleted' using errcode = '22023';
  end if;
  if p_name is not null and v_name is null then
    raise exception 'a group needs a name' using errcode = '22023';
  end if;
  if char_length(coalesce(v_name, '')) > 100 then
    raise exception 'a group name has at most 100 characters' using errcode = '22023';
  end if;
  update public.category_groups x
  set name = coalesce(v_name, x.name), sort_order = coalesce(p_sort_order, x.sort_order),
      hidden = coalesce(p_hidden, x.hidden)
  where x.id = g.id
  returning x.id, x.name, x.sort_order, x.hidden into g;
  return jsonb_build_object('id', g.id, 'name', g.name, 'sort_order', g.sort_order, 'hidden', g.hidden);
end $$;
comment on function public.update_category_group(uuid, text, int, boolean) is
  'Rename, reorder, hide or show a category group of your budget; a null argument keeps that field. The app only; audited.';

create function public.delete_category_group(p_group uuid, p_move_to uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  g record;
  v_live int;
  v_base int;
  v_moved int := 0;
begin
  perform private.require_user();
  select x.id, x.budget_id, x.name, x.deleted_at into g from public.category_groups x
  where x.id = p_group and x.budget_id in (select private.my_budget_ids())
  for update;
  if not found then
    raise exception 'no category group % in your budgets', p_group using errcode = 'P0002';
  end if;
  perform private.require_member(g.budget_id);
  if g.deleted_at is not null then
    raise exception 'this group is deleted' using errcode = '22023';
  end if;

  select count(*)::int into v_live from public.categories c where c.group_id = g.id and c.deleted_at is null;
  if v_live > 0 then
    if p_move_to is null then
      raise exception 'the group % still has % categor%; move them to another group first', g.name, v_live,
        case when v_live = 1 then 'y' else 'ies' end
        using errcode = '23514', hint = 'Choose a group to move them to, or delete each category first.';
    end if;
    if p_move_to = g.id then
      raise exception 'choose another group to move the categories to' using errcode = '22023';
    end if;
    perform 1 from public.category_groups x
    where x.id = p_move_to and x.budget_id = g.budget_id and x.deleted_at is null
    for update;
    if not found then
      raise exception 'the group to move to is not a live group of this budget' using errcode = '22023';
    end if;
    select coalesce(max(c.sort_order) + 1, 0) into v_base
    from public.categories c where c.group_id = p_move_to and c.deleted_at is null;
    with moving as (
      select c.id, row_number() over (order by c.sort_order, c.name, c.id) - 1 as n
      from public.categories c where c.group_id = g.id and c.deleted_at is null
    )
    update public.categories c set group_id = p_move_to, sort_order = v_base + m.n
    from moving m where c.id = m.id;
    get diagnostics v_moved = row_count;
  end if;

  update public.category_groups x set deleted_at = now() where x.id = g.id;
  return jsonb_build_object('group_id', g.id, 'moved_to', case when v_moved > 0 then p_move_to end,
                            'categories_moved', v_moved);
end $$;
comment on function public.delete_category_group(uuid, uuid) is
  'Soft-delete a category group of your budget. Refused while it holds live categories unless p_move_to names another live group of the budget, which then takes them (after its own, in order). Returns the categories moved. The app only; audited.';

create function public.update_category(p_category uuid, p_name text default null, p_group uuid default null,
                                       p_sort_order int default null, p_hidden boolean default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_name text := nullif(btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g')), '');
  c record;
begin
  perform private.require_user();
  select x.id, x.budget_id, x.is_inflow, x.deleted_at into c from public.categories x
  where x.id = p_category and x.budget_id in (select private.my_budget_ids())
  for update;
  if not found then
    raise exception 'no category % in your budgets', p_category using errcode = 'P0002';
  end if;
  perform private.require_member(c.budget_id);
  if c.is_inflow then
    raise exception 'Inflow: Ready to Assign is not changed here' using errcode = '22023';
  end if;
  if c.deleted_at is not null then
    raise exception 'this category is deleted' using errcode = '22023';
  end if;
  if p_name is not null and v_name is null then
    raise exception 'a category needs a name' using errcode = '22023';
  end if;
  if char_length(coalesce(v_name, '')) > 100 then
    raise exception 'a category name has at most 100 characters' using errcode = '22023';
  end if;
  if p_group is not null and not exists (
    select 1 from public.category_groups x where x.id = p_group and x.budget_id = c.budget_id and x.deleted_at is null
  ) then
    raise exception 'the group is not a live group of this budget' using errcode = '22023';
  end if;
  update public.categories x
  set name = coalesce(v_name, x.name), group_id = coalesce(p_group, x.group_id),
      sort_order = coalesce(p_sort_order, x.sort_order), hidden = coalesce(p_hidden, x.hidden)
  where x.id = c.id
  returning x.id, x.name, x.group_id, x.sort_order, x.hidden into c;
  return jsonb_build_object('id', c.id, 'name', c.name, 'group_id', c.group_id, 'sort_order', c.sort_order,
                            'hidden', c.hidden);
end $$;
comment on function public.update_category(uuid, text, uuid, int, boolean) is
  'Rename, move to another group, reorder, hide or show a category of your budget; a null argument keeps that field. Not Inflow: Ready to Assign. The app only; audited.';

create function public.delete_category(p_category uuid, p_move_to uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  c record;
  t record;
  v_to uuid;
  v_rows int := 0;
  v_lines int := 0;
  v_months int := 0;
  v_payees int := 0;
  v_rules int := 0;
  a record;
begin
  perform private.require_user();
  -- both rows locked in id order (a concurrent delete into each other waits instead of deadlocking)
  perform 1 from public.categories x
  where x.id in (p_category, p_move_to) and x.budget_id in (select private.my_budget_ids())
  order by x.id
  for update;
  select x.id, x.budget_id, x.name, x.is_inflow, x.deleted_at into c from public.categories x
  where x.id = p_category and x.budget_id in (select private.my_budget_ids());
  if not found then
    raise exception 'no category % in your budgets', p_category using errcode = 'P0002';
  end if;
  perform private.require_member(c.budget_id);
  if c.is_inflow then
    raise exception 'Inflow: Ready to Assign cannot be deleted' using errcode = '23514';
  end if;
  if c.deleted_at is not null then
    raise exception 'this category is already deleted' using errcode = '22023';
  end if;

  if p_move_to is not null then
    select x.id, x.budget_id, x.name, x.is_inflow, x.deleted_at into t from public.categories x
    where x.id = p_move_to and x.budget_id = c.budget_id;
    if not found or t.deleted_at is not null then
      raise exception 'the category to move to is not a live category of this budget' using errcode = '22023';
    end if;
    if t.id = c.id then
      raise exception 'choose another category to move to' using errcode = '22023';
    end if;
    if t.is_inflow then
      raise exception 'rows and assignments cannot move to Inflow: Ready to Assign; choose a spending category'
        using errcode = '22023';
    end if;
    v_to := t.id;
  elsif exists (select 1 from public.transactions x where x.category_id = c.id and x.deleted_at is null)
     or exists (select 1 from public.transaction_lines l join public.transactions x on x.id = l.transaction_id
                where l.category_id = c.id and x.deleted_at is null)
     or exists (select 1 from public.assignments x where x.category_id = c.id and x.amount <> 0) then
    raise exception 'the category % still has transactions or assignments; choose a category to move them to', c.name
      using errcode = '23514', hint = 'Rules §10: every row, split line and assignment moves to the category you choose.';
  end if;

  if v_to is not null then
    update public.transactions x set category_id = v_to where x.category_id = c.id and x.deleted_at is null;
    get diagnostics v_rows = row_count;
    update public.transaction_lines l set category_id = v_to
    from public.transactions x
    where l.category_id = c.id and x.id = l.transaction_id and x.deleted_at is null;
    get diagnostics v_lines = row_count;
    for a in
      select x.month, x.amount from public.assignments x where x.category_id = c.id and x.amount <> 0 order by x.month
    loop
      insert into public.assignments as y (budget_id, category_id, month, amount, updated_by)
      values (c.budget_id, v_to, a.month, a.amount, private.actor())
      on conflict (category_id, month) do update set amount = y.amount + excluded.amount, updated_by = excluded.updated_by;
      update public.assignments x set amount = 0, updated_by = private.actor()
      where x.category_id = c.id and x.month = a.month;
      v_months := v_months + 1;
    end loop;
  end if;

  update public.payees x set default_category_id = v_to where x.default_category_id = c.id;
  get diagnostics v_payees = row_count;
  update public.payee_aliases x set category_id = v_to,
    -- a rule that approved the rows it categorised keeps doing so only with a category
    auto_approve = x.auto_approve and v_to is not null
  where x.category_id = c.id;
  get diagnostics v_rules = row_count;
  delete from public.targets x where x.category_id = c.id;
  update public.categories x set deleted_at = now() where x.id = c.id;

  return jsonb_build_object('category_id', c.id, 'moved_to', v_to, 'transactions', v_rows, 'lines', v_lines,
                            'assignment_months', v_months, 'payee_defaults', v_payees, 'rules', v_rules);
end $$;
comment on function public.delete_category(uuid, uuid) is
  'Delete a category of your budget (budget-rules.md §10): an empty one as it is; otherwise p_move_to (a live spending category of the budget) takes every live row and split line and each month''s assignment is added to its own, then the category is soft-deleted. Payee defaults and rules follow it; its target is removed. Returns the counts moved. The app only; audited.';

revoke all on function public.update_category_group(uuid, text, int, boolean), public.delete_category_group(uuid, uuid),
  public.update_category(uuid, text, uuid, int, boolean), public.delete_category(uuid, uuid) from public;
grant execute on function public.update_category_group(uuid, text, int, boolean), public.delete_category_group(uuid, uuid),
  public.update_category(uuid, text, uuid, int, boolean), public.delete_category(uuid, uuid) to authenticated;
