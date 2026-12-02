// The household bootstrap (SETUP.md "Core setup"; docs/data-model.md §1 decision 13, §3): from
// setup.local.json's members and budgets, as postgres, in one transaction. Idempotent: a second
// run with the same file changes nothing. It never removes anything: a membership, a budget or a
// slot that the file no longer lists stays until someone removes it by hand.
//
// For each member (their login must already exist in auth.users; `setup.ts bootstrap` can create
// it first through the Auth Admin API):
//   * the profile, its display name (replacing only the trigger's default, the email's local
//     part, so a name the person chose in the app is kept), member_slot and claude_role claude_m<N>;
//     a slot or role found on another profile moves here;
//   * must_change_password in the app metadata while the person has never signed in.
// For each budget: created by name (never a staging budget) in its currency, a different
// currency on an existing budget refused; its Inflow: Ready to Assign; memberships for its
// slots; and, when asked, the starter categories, only into a budget with no categories yet.

/** Something with node-pg's or PGlite's query(sql, params). */
export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>
}

/** About a dozen categories most households start from; rename or hide them in the app. */
export const STARTER_CATEGORIES: { group: string; categories: string[] }[] = [
  { group: 'Monthly Bills', categories: ['Rent or Mortgage', 'Energy', 'Phone & Internet', 'Insurance'] },
  { group: 'Everyday Expenses', categories: ['Groceries', 'Eating Out', 'Transport', 'Household & Personal'] },
  { group: 'True Expenses', categories: ['Annual Subscriptions', 'Gifts', 'Medical & Dental'] },
  { group: 'Savings & Goals', categories: ['Emergency Fund', 'Holidays'] },
]

export interface BootstrapInput {
  members: { slot: number; displayName: string; email: string }[]
  budgets: { name: string; currency: string; memberSlots: number[]; starterCategories: boolean }[]
  /** --starter-categories: every budget gets them (when it has no categories yet). */
  starterCategories: boolean
}

export const BOOTSTRAP_SQL = String.raw`
do $$
declare
  cfg jsonb := current_setting('every_euro.setup')::jsonb;
  m jsonb;
  b jsonb;
  g jsonb;
  c jsonb;
  v_user uuid;
  v_users jsonb := '{}';
  v_slot int;
  v_role name;
  v_missing text;
  v_budget uuid;
  v_currency text;
  v_group uuid;
begin
  -- 1. Every member's login exists
  select string_agg(x.email, ', ' order by x.email) into v_missing
  from jsonb_to_recordset(cfg -> 'members') x(email text)
  where not exists (select 1 from auth.users u where lower(u.email) = lower(x.email));
  if v_missing is not null then
    raise exception 'no login for %: create the users first (SETUP.md "Core setup")', v_missing using errcode = 'P0002';
  end if;

  -- 2. People
  for m in select value from jsonb_array_elements(cfg -> 'members') loop
    select u.id into v_user from auth.users u where lower(u.email) = lower(m ->> 'email');
    v_slot := (m ->> 'slot')::int;
    v_role := ('claude_m' || v_slot)::name;
    insert into public.profiles (user_id, display_name) values (v_user, m ->> 'displayName')
    on conflict (user_id) do nothing;
    update public.profiles p set display_name = m ->> 'displayName'
    from auth.users u
    where p.user_id = v_user and u.id = v_user and p.display_name <> m ->> 'displayName'
      and p.display_name = coalesce(nullif(split_part(u.email, '@', 1), ''), 'user');
    -- unique: take the slot and the role off any other profile first
    update public.profiles p set member_slot = null where p.member_slot = v_slot and p.user_id <> v_user;
    update public.profiles p set claude_role = null where p.claude_role = v_role and p.user_id <> v_user;
    update public.profiles p set member_slot = v_slot, claude_role = v_role
    where p.user_id = v_user and (p.member_slot is distinct from v_slot or p.claude_role is distinct from v_role);
    v_users := v_users || jsonb_build_object(v_slot::text, v_user);
  end loop;

  -- 3. Budgets
  for b in select value from jsonb_array_elements(cfg -> 'budgets') loop
    v_budget := null;
    select x.id, x.currency into v_budget, v_currency from public.budgets x
    where x.name = b ->> 'name' and not x.is_staging order by x.created_at limit 1;
    if v_budget is null then
      insert into public.budgets (name, currency) values (b ->> 'name', b ->> 'currency') returning id into v_budget;
    elsif v_currency <> b ->> 'currency' then
      raise exception 'the budget % exists in %, not %: a budget''s currency never changes; rename one of them',
        b ->> 'name', v_currency, b ->> 'currency' using errcode = '22023';
    end if;
    insert into public.categories (budget_id, name, is_inflow, sort_order)
    select v_budget, 'Inflow: Ready to Assign', true, -1
    where not exists (select 1 from public.categories x where x.budget_id = v_budget and x.is_inflow);

    insert into public.budget_members (budget_id, user_id)
    select v_budget, (v_users ->> s)::uuid from jsonb_array_elements_text(b -> 'memberSlots') s
    on conflict do nothing;

    if ((cfg ->> 'starterCategories')::boolean or (b ->> 'starterCategories')::boolean)
       and not exists (select 1 from public.categories x where x.budget_id = v_budget and not x.is_inflow)
       and not exists (select 1 from public.category_groups x where x.budget_id = v_budget) then
      for g in select value from jsonb_array_elements(cfg -> 'starter') loop
        insert into public.category_groups (budget_id, name, sort_order)
        values (v_budget, g ->> 'group', (select count(*) from public.category_groups x where x.budget_id = v_budget))
        returning id into v_group;
        insert into public.categories (budget_id, group_id, name, sort_order)
        select v_budget, v_group, n.value, n.ordinality - 1
        from jsonb_array_elements_text(g -> 'categories') with ordinality n;
      end loop;
    end if;
  end loop;

  -- 4. First sign-in: the app sends a flagged user to "change password" (app metadata, which
  -- only the server writes)
  update auth.users u
  set raw_app_meta_data = coalesce(u.raw_app_meta_data, '{}'::jsonb) || '{"must_change_password": true}'::jsonb
  where u.id in (select value::uuid from jsonb_each_text(v_users)) and u.last_sign_in_at is null
    and coalesce(u.raw_app_meta_data ->> 'must_change_password', '') <> 'true';
end $$`

export const SUMMARY_SQL = `
select b.name as budget, b.currency,
       string_agg(p.display_name || coalesce(' (slot ' || p.member_slot || ')', ''), ', ' order by p.member_slot nulls last, p.display_name) as members,
       (select count(*)::int from public.categories c where c.budget_id = b.id and not c.is_inflow and c.deleted_at is null) as categories
from public.budgets b
join public.budget_members m on m.budget_id = b.id
join public.profiles p on p.user_id = m.user_id
where not b.is_staging
group by b.id, b.name, b.currency
order by b.name`

export interface SummaryRow {
  budget: string
  currency: string
  members: string
  categories: number
}

/** Runs the bootstrap in one transaction on `q` and returns the budgets as they now are. */
export async function runBootstrap(q: Queryable, input: BootstrapInput): Promise<SummaryRow[]> {
  const cfg = { ...input, starter: STARTER_CATEGORIES }
  await q.query('begin')
  try {
    await q.query(`select set_config('every_euro.setup', $1, true)`, [JSON.stringify(cfg)])
    await q.query(BOOTSTRAP_SQL)
    const { rows } = await q.query<SummaryRow>(SUMMARY_SQL)
    await q.query('commit')
    return rows
  } catch (e) {
    await q.query('rollback')
    throw e
  }
}

/** The members' emails with no login yet. */
export async function missingLogins(q: Queryable, emails: string[]): Promise<string[]> {
  const { rows } = await q.query<{ email: string }>(
    `select lower(u.email) as email from auth.users u where lower(u.email) = any($1::text[])`, [emails.map((e) => e.toLowerCase())])
  const found = new Set(rows.map((r) => r.email))
  return emails.filter((e) => !found.has(e.toLowerCase()))
}
