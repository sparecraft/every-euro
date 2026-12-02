-- Claude restructures categories (AGENTS.md decision 7; data-model.md §3 "As built (M5)", §4;
-- docs/db-guide.md §5; budget-rules.md §1, §10). A Claude
-- session may add, rename, reorder, hide, move and merge the categories and groups of its
-- person's budgets, as that person does on the budget screen.
--
-- * add_category_group(p_budget, p_name, p_sort_order) and add_category(p_group, p_name,
--   p_sort_order): the app adds a group or a category with a plain insert under row-level
--   security (migration 20261021230000), which no Claude role may do (it writes no table,
--   data-model.md §3). These write the same row through security definer: a member's budget, a
--   name trimmed with its spaces collapsed, 1–100 characters, refused (23505) when a live group
--   or category of the budget already has it in any case (show a hidden one again instead), a
--   category in a live group of that budget, never Inflow: Ready to Assign; p_sort_order null
--   puts it after the live ones. Each returns the new id.
-- * claude_reader gets execute on those two and on the four writers of migration 20261022110000
--   (update_category_group, delete_category_group, update_category, delete_category), so
--   claude_m1 and claude_m2 get them through membership, in their own person's budgets
--   and Household only. The four already identify a Claude session as its person
--   (private.require_user() through private.app_user_id(), session_user mapped by
--   profiles.claude_role), check membership and are audited as claude:<role>; Inflow: Ready to
--   Assign stays refused by them. delete_category with p_move_to is the merge of rules §10 and
--   cannot be undone, so db-guide §5 has Claude propose it as a table first.
-- * Then the grants are checked as migration 20261022080000 checked them: claude_reader and both
--   login roles execute exactly the expected functions in public and private and write no table,
--   and the login roles hold nothing directly.

create function public.add_category_group(p_budget uuid, p_name text, p_sort_order int default null) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_name text := nullif(btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g')), '');
  v_id uuid;
begin
  perform private.require_member(p_budget);
  if v_name is null then
    raise exception 'a group needs a name' using errcode = '22023';
  end if;
  if char_length(v_name) > 100 then
    raise exception 'a group name has at most 100 characters' using errcode = '22023';
  end if;
  if exists (select 1 from public.category_groups x
             where x.budget_id = p_budget and x.deleted_at is null and lower(x.name) = lower(v_name)) then
    raise exception 'the budget already has a group named %', v_name
      using errcode = '23505', hint = 'Use that group (update_category_group shows a hidden one again), or choose another name.';
  end if;
  insert into public.category_groups (budget_id, name, sort_order)
  values (p_budget, v_name, coalesce(p_sort_order, (
    select coalesce(max(x.sort_order) + 1, 0) from public.category_groups x
    where x.budget_id = p_budget and x.deleted_at is null)))
  returning id into v_id;
  return v_id;
end $$;
comment on function public.add_category_group(uuid, text, int) is
  'Add a category group to your budget: a name (trimmed, 1–100 characters, not a live group''s of the budget in any case) and an order (null: after the live groups). Returns the id. Claude and the app; audited.';

create function public.add_category(p_group uuid, p_name text, p_sort_order int default null) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_name text := nullif(btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g')), '');
  g record;
  v_id uuid;
begin
  perform private.require_user();
  select x.id, x.budget_id, x.deleted_at into g from public.category_groups x
  where x.id = p_group and x.budget_id in (select private.my_budget_ids());
  if not found then
    raise exception 'no category group % in your budgets', p_group using errcode = 'P0002';
  end if;
  perform private.require_member(g.budget_id);
  if g.deleted_at is not null then
    raise exception 'this group is deleted' using errcode = '22023';
  end if;
  if v_name is null then
    raise exception 'a category needs a name' using errcode = '22023';
  end if;
  if char_length(v_name) > 100 then
    raise exception 'a category name has at most 100 characters' using errcode = '22023';
  end if;
  if exists (select 1 from public.categories x
             where x.budget_id = g.budget_id and x.deleted_at is null and lower(x.name) = lower(v_name)) then
    raise exception 'the budget already has a category named %', v_name
      using errcode = '23505', hint = 'Use that category (update_category shows a hidden one again), or choose another name.';
  end if;
  insert into public.categories (budget_id, group_id, name, sort_order)
  values (g.budget_id, g.id, v_name, coalesce(p_sort_order, (
    select coalesce(max(x.sort_order) + 1, 0) from public.categories x
    where x.group_id = g.id and x.deleted_at is null)))
  returning id into v_id;
  return v_id;
end $$;
comment on function public.add_category(uuid, text, int) is
  'Add a spending category to a live group of your budget: a name (trimmed, 1–100 characters, not a live category''s of the budget in any case) and an order (null: after the group''s live ones). Never Inflow: Ready to Assign. Returns the id. Claude and the app; audited.';

revoke all on function public.add_category_group(uuid, text, int), public.add_category(uuid, text, int) from public;
grant execute on function public.add_category_group(uuid, text, int), public.add_category(uuid, text, int)
  to authenticated, claude_reader;
grant execute on function public.update_category_group(uuid, text, int, boolean), public.delete_category_group(uuid, uuid),
  public.update_category(uuid, text, uuid, int, boolean), public.delete_category(uuid, uuid) to claude_reader;

comment on function public.update_category_group(uuid, text, int, boolean) is
  'Rename, reorder, hide or show a category group of your budget; a null argument keeps that field. Claude and the app; audited.';
comment on function public.delete_category_group(uuid, uuid) is
  'Soft-delete a category group of your budget. Refused while it holds live categories unless p_move_to names another live group of the budget, which then takes them (after its own, in order). Returns the categories moved. Claude and the app; audited.';
comment on function public.update_category(uuid, text, uuid, int, boolean) is
  'Rename, move to another group, reorder, hide or show a category of your budget; a null argument keeps that field. Not Inflow: Ready to Assign. Claude and the app; audited.';
comment on function public.delete_category(uuid, uuid) is
  'Delete a category of your budget (budget-rules.md §10): an empty one as it is; otherwise p_move_to (a live spending category of the budget) takes every live row and split line and each month''s assignment is added to its own, then the category is soft-deleted. Payee defaults and rules follow it; its target is removed. Cannot be undone. Returns the counts moved. Claude and the app; audited.';

-- The grants, checked (as migration 20261022080000) -----------------------------------------------------

do $$
declare
  v_role text;
  v_bad text;
  v_expected regprocedure[] := array[
    -- the audited writers Claude may call (data-model.md §4)
    'public.set_category(uuid, uuid)', 'public.set_payee(uuid, text)', 'public.set_memo(uuid, text)',
    'public.approve(uuid[])', 'public.add_payee_alias(uuid, text, public.match_kind, text, uuid, boolean)',
    'public.link_transfer(uuid, uuid)', 'public.unlink_transfer(uuid)', 'public.apply_rules(uuid)',
    -- 2026-10-25: categories and groups
    'public.add_category_group(uuid, text, int)', 'public.add_category(uuid, text, int)',
    'public.update_category_group(uuid, text, int, boolean)', 'public.delete_category_group(uuid, uuid)',
    'public.update_category(uuid, text, uuid, int, boolean)', 'public.delete_category(uuid, uuid)',
    -- the engine and its wrappers (data-model.md §5)
    'public.budget_months(uuid, date, date, date)', 'public.budget_months(uuid, date, date)',
    'public.category_months(uuid, date, date, date)', 'public.category_months(uuid, date, date)',
    'public.account_balances(uuid, date)', 'public.account_balances(uuid)',
    -- read only
    'public.rules_health(uuid, date)', 'public.sync_health(uuid)', 'public.v_connection_health(date)',
    'public.transfer_candidates(uuid)', 'public.fx_transfer_candidates(uuid)', 'public.normalise_payee(text)',
    -- what row-level security calls on the reader's behalf
    'private.app_user_id()', 'private.my_budget_ids()', 'private.actor()', 'private.my_connection_ids()',
    'private.my_bank_account_ids()', 'private.my_import_batch_ids()'
  ]::regprocedure[];
begin
  foreach v_role in array array['claude_reader', 'claude_m1', 'claude_m2'] loop
    select string_agg(x.fn, ', ' order by x.fn) into v_bad
    from (
      select 'execute ' || p.oid::regprocedure::text || ' (not Claude''s)' as fn
      from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
      where n.nspname in ('public', 'private')
        and not exists (select 1 from pg_catalog.pg_depend d where d.objid = p.oid and d.deptype = 'e')
        and pg_catalog.has_function_privilege(v_role, p.oid, 'execute')
        and p.oid <> all(v_expected::oid[])
      union all
      select 'cannot execute ' || e::text from unnest(v_expected) e
      where not pg_catalog.has_function_privilege(v_role, e, 'execute')
      union all
      select 'writes ' || n.nspname || '.' || c.relname
      from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname in ('public', 'private') and c.relkind in ('r', 'p', 'v', 'm', 'f')
        and (pg_catalog.has_any_column_privilege(v_role, c.oid, 'insert, update')
             or pg_catalog.has_table_privilege(v_role, c.oid, 'delete, truncate, references, trigger'))
    ) x;
    if v_bad is not null then
      raise exception 'the Claude access model (docs/data-model.md §3–§4) does not hold for %: %', v_role, v_bad;
    end if;
  end loop;

  select string_agg(x.obj, ', ' order by x.obj) into v_bad
  from (
    select r.rolname || ' on ' || c.oid::regclass::text as obj
    from pg_catalog.pg_class c, aclexplode(c.relacl) a join pg_catalog.pg_roles r on r.oid = a.grantee
    where c.relnamespace in ('public'::regnamespace, 'private'::regnamespace)
      and r.rolname in ('claude_m1', 'claude_m2')
    union all
    select r.rolname || ' on ' || p.oid::regprocedure::text
    from pg_catalog.pg_proc p, aclexplode(p.proacl) a join pg_catalog.pg_roles r on r.oid = a.grantee
    where p.pronamespace in ('public'::regnamespace, 'private'::regnamespace)
      and r.rolname in ('claude_m1', 'claude_m2')
  ) x;
  if v_bad is not null then
    raise exception 'a Claude login role holds a grant of its own (docs/data-model.md §3): %', v_bad;
  end if;
end $$;
