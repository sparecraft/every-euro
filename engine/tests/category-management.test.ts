// Category management from the budget screen (redesign; docs/budget-rules.md §1, §10; data-model.md
// §4): update_category_group() and update_category() rename, reorder, hide and move; delete_category_group()
// removes an empty group or moves its categories first; delete_category() follows rules §10: an empty
// category goes as it is, any other moves every live row, split line and assignment to the category
// chosen (Example 25 through the writer), with payee defaults and rules following and its target gone.
// Each is members-only and audited as the person; since 2026-10-25 Claude's too, which
// claude-categories.test.ts covers. Every row here is invented.
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { cents, loadFixture, readFixtureFile, runStep } from './fixture'
import { asUser, freshDb } from './harness'
import { seedWorld, type BudgetIds, type World } from './seed'

let db: PGlite
let world: World
let W: BudgetIds
let X: BudgetIds
beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
  ;({ W, X } = world.budgets)
})

const pg = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows
const asW = async <T>(sql: string, params: unknown[] = []) =>
  asUser(db, world.users.w, async (tx) => (await tx.query<T>(sql, params)).rows)
const failure = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    return e as Error & { code?: string }
  }
  throw new Error('expected a failure')
}

let n = 0
const group = async (budget = W.budget, name = `Group ${++n}`, sort = 0) =>
  (await pg<{ id: string }>(`insert into public.category_groups (budget_id, name, sort_order) values ($1, $2, $3) returning id`,
    [budget, name, sort]))[0]!.id
const category = async (groupId: string | null, name = `Category ${++n}`, sort = 0, budget = W.budget) =>
  (await pg<{ id: string }>(`insert into public.categories (budget_id, group_id, name, sort_order) values ($1, $2, $3, $4) returning id`,
    [budget, groupId, name, sort]))[0]!.id
const audit = (table: string, id: string) => pg<{ action: string; actor: string; new: Record<string, unknown> | null }>(
  `select action, actor, new from public.audit_log where table_name = $1 and row_key ->> 'id' = $2 order by id`, [table, id])

describe('update_category_group()', () => {
  test('renames (trimmed), reorders and hides; a null argument keeps the field; audited as the person', async () => {
    const g = await group()
    expect(await asW(`select public.update_category_group($1, $2) as r`, [g, '  Bills   and  rent '])).toEqual([
      { r: { id: g, name: 'Bills and rent', sort_order: 0, hidden: false } },
    ])
    expect((await asW<{ r: unknown }>(`select public.update_category_group($1, null, 7, true) as r`, [g]))[0]!.r)
      .toEqual({ id: g, name: 'Bills and rent', sort_order: 7, hidden: true })
    expect((await asW<{ r: unknown }>(`select public.update_category_group($1, p_hidden => false) as r`, [g]))[0]!.r)
      .toMatchObject({ sort_order: 7, hidden: false })
    const log = await audit('category_groups', g)
    expect(log.slice(1).map((l) => l.actor)).toEqual(Array(3).fill(`user:${world.users.w}`))
    expect(log[1]!.new).toEqual({ name: 'Bills and rent' })
  })

  test('refuses an empty name, another budget\'s group, a deleted group and a JWT without a member', async () => {
    const g = await group()
    expect((await failure(asW(`select public.update_category_group($1, '   ')`, [g]))).message).toMatch(/needs a name/)
    expect((await failure(asW(`select public.update_category_group($1, $2)`, [g, 'x'.repeat(101)]))).message).toMatch(/at most 100/)
    const theirs = await failure(asW(`select public.update_category_group($1, 'Mine now')`, [X.group]))
    expect(theirs.code).toBe('P0002')
    await pg(`update public.category_groups set deleted_at = now() where id = $1`, [g])
    expect((await failure(asW(`select public.update_category_group($1, 'Back')`, [g]))).message).toMatch(/deleted/)
    expect(await pg(`select name from public.category_groups where id = $1`, [X.group])).toEqual([{ name: 'Everyday' }])
  })
})

describe('delete_category_group()', () => {
  test('an empty group is soft-deleted; one with categories is refused without a group to move them to', async () => {
    const empty = await group()
    expect((await asW<{ r: unknown }>(`select public.delete_category_group($1) as r`, [empty]))[0]!.r)
      .toEqual({ group_id: empty, moved_to: null, categories_moved: 0 })
    expect(await pg(`select deleted_at is not null as gone from public.category_groups where id = $1`, [empty])).toEqual([{ gone: true }])

    const full = await group()
    await category(full)
    const hidden = await category(full)
    await pg(`update public.categories set hidden = true where id = $1`, [hidden])
    const e = await failure(asW(`select public.delete_category_group($1)`, [full]))
    expect([e.code, e.message]).toEqual(['23514', expect.stringMatching(/still has 2 categories/)])
    expect(await pg(`select deleted_at from public.category_groups where id = $1`, [full])).toEqual([{ deleted_at: null }])
  })

  test('with p_move_to its categories (hidden ones too) move after the other group\'s own, in order, then it goes', async () => {
    const from = await group()
    const into = await group()
    const kept = await category(into, 'Kept', 4)
    const b = await category(from, 'B', 2)
    const a = await category(from, 'A', 1)
    await pg(`update public.categories set hidden = true where id = $1`, [b])
    expect((await asW<{ r: unknown }>(`select public.delete_category_group($1, $2) as r`, [from, into]))[0]!.r)
      .toEqual({ group_id: from, moved_to: into, categories_moved: 2 })
    expect(await pg(`select id, sort_order, hidden from public.categories where group_id = $1 order by sort_order`, [into])).toEqual([
      { id: kept, sort_order: 4, hidden: false }, { id: a, sort_order: 5, hidden: false }, { id: b, sort_order: 6, hidden: true },
    ])
    const log = await audit('categories', a)
    expect(log.at(-1)).toMatchObject({ action: 'update', actor: `user:${world.users.w}`, new: { group_id: into, sort_order: 5 } })
  })

  test('refuses moving into itself, into another budget\'s group or a deleted one; another budget\'s group is not yours', async () => {
    const from = await group()
    await category(from)
    expect((await failure(asW(`select public.delete_category_group($1, $1)`, [from]))).message).toMatch(/another group/)
    expect((await failure(asW(`select public.delete_category_group($1, $2)`, [from, X.group]))).message).toMatch(/not a live group/)
    const gone = await group()
    await pg(`update public.category_groups set deleted_at = now() where id = $1`, [gone])
    expect((await failure(asW(`select public.delete_category_group($1, $2)`, [from, gone]))).message).toMatch(/not a live group/)
    expect((await failure(asW(`select public.delete_category_group($1)`, [X.group]))).code).toBe('P0002')
  })
})

describe('update_category()', () => {
  test('renames, moves to another group, reorders and hides; null keeps', async () => {
    const g1 = await group()
    const g2 = await group()
    const c = await category(g1, 'Coffe')
    expect((await asW<{ r: unknown }>(`select public.update_category($1, ' Coffee ') as r`, [c]))[0]!.r)
      .toEqual({ id: c, name: 'Coffee', group_id: g1, sort_order: 0, hidden: false })
    expect((await asW<{ r: unknown }>(`select public.update_category($1, null, $2, 3, true) as r`, [c, g2]))[0]!.r)
      .toEqual({ id: c, name: 'Coffee', group_id: g2, sort_order: 3, hidden: true })
    expect((await audit('categories', c)).at(-1)).toMatchObject({ actor: `user:${world.users.w}`, new: { group_id: g2, sort_order: 3, hidden: true } })
  })

  test('refuses Inflow, a deleted category, a group of another budget, an empty name and another budget\'s category', async () => {
    expect((await failure(asW(`select public.update_category($1, 'Income')`, [W.inflow]))).message).toMatch(/Inflow: Ready to Assign/)
    const c = await category(W.group)
    expect((await failure(asW(`select public.update_category($1, null, $2)`, [c, X.group]))).message).toMatch(/not a live group/)
    expect((await failure(asW(`select public.update_category($1, '')`, [c]))).message).toMatch(/needs a name/)
    await pg(`update public.categories set deleted_at = now() where id = $1`, [c])
    expect((await failure(asW(`select public.update_category($1, 'Back')`, [c]))).message).toMatch(/deleted/)
    expect((await failure(asW(`select public.update_category($1, 'Mine')`, [X.fun]))).code).toBe('P0002')
  })
})

describe('delete_category() (rules §10)', () => {
  test('an empty category is deleted as it is, its target and rules cleared', async () => {
    const c = await category(W.group)
    await pg(`insert into public.assignments (budget_id, category_id, month, amount) values ($1, $2, '2026-11-01', 0)`, [W.budget, c])
    await pg(`insert into public.targets (category_id, budget_id, type, amount, created_month) values ($1, $2, 'balance', 100, '2026-10-01')`,
      [c, W.budget])
    expect((await asW<{ r: Record<string, unknown> }>(`select public.delete_category($1) as r`, [c]))[0]!.r).toMatchObject({
      category_id: c, moved_to: null, transactions: 0, lines: 0, assignment_months: 0,
    })
    expect(await pg(`select count(*)::int as n from public.targets where category_id = $1`, [c])).toEqual([{ n: 0 }])
    expect(await pg(`select deleted_at is not null as gone from public.categories where id = $1`, [c])).toEqual([{ gone: true }])
  })

  test('one with history is refused until a category is chosen; then rows, lines, assignments, defaults and rules move', async () => {
    // the seed's Fun: a −10.00 row, a −20.00 split line, 50.00 assigned in Oct 2026, a target and a rule
    const into = await category(W.group, 'Fun and games')
    await pg(`insert into public.assignments (budget_id, category_id, month, amount) values ($1, $2, '2026-10-01', 1500)`,
      [W.budget, into])
    await pg(`update public.payees set default_category_id = $1 where id = $2`, [W.fun, W.payee])
    const rtaBefore = await asW<{ rta: string }>(`select rta::text from public.budget_months($1, '2026-10-01', '2026-10-01', '2026-10-20')`,
      [W.budget])
    const e = await failure(asW(`select public.delete_category($1)`, [W.fun]))
    expect([e.code, e.message]).toEqual(['23514', expect.stringMatching(/still has transactions or assignments; choose a category/)])

    const r = (await asW<{ r: Record<string, unknown> }>(`select public.delete_category($1, $2) as r`, [W.fun, into]))[0]!.r
    expect(r).toEqual({ category_id: W.fun, moved_to: into, transactions: 1, lines: 1, assignment_months: 1, payee_defaults: 1, rules: 1 })
    expect(await pg(`select category_id from public.transactions where id = $1`, [W.plain])).toEqual([{ category_id: into }])
    expect(await pg(`select category_id from public.transaction_lines where id = $1`, [W.lineFun])).toEqual([{ category_id: into }])
    expect(await pg(`select category_id, amount::int from public.assignments where category_id in ($1, $2) order by amount`,
      [W.fun, into])).toEqual([{ category_id: W.fun, amount: 0 }, { category_id: into, amount: 6500 }])
    expect(await pg(`select default_category_id from public.payees where id = $1`, [W.payee])).toEqual([{ default_category_id: into }])
    expect(await pg(`select category_id from public.payee_aliases where budget_id = $1 and pattern = 'SHOP 123'`, [W.budget]))
      .toEqual([{ category_id: into }])
    expect(await pg(`select count(*)::int as n from public.targets where category_id = $1`, [W.fun])).toEqual([{ n: 0 }])
    // the engine leaves the deleted category out and Ready to Assign does not move
    const months = await asW<{ category_id: string; assigned: string; activity: string }>(
      `select category_id, assigned::text, activity::text from public.category_months($1, '2026-10-01', '2026-10-01', '2026-10-20')`,
      [W.budget])
    expect(months.find((m) => m.category_id === W.fun)).toBeUndefined()
    expect(months.find((m) => m.category_id === into)).toMatchObject({ assigned: '6500', activity: '-3000' })
    expect(await asW(`select rta::text from public.budget_months($1, '2026-10-01', '2026-10-01', '2026-10-20')`, [W.budget]))
      .toEqual(rtaBefore)
    const log = await pg<{ table_name: string; actor: string }>(
      `select table_name, actor from public.audit_log where actor = $1 and table_name in ('transactions', 'transaction_lines', 'assignments', 'categories')
         and (row_key ->> 'id' in ($2, $3, $4) or row_key ->> 'category_id' in ($4, $5))`,
      [`user:${world.users.w}`, W.plain, W.lineFun, W.fun, into])
    expect(new Set(log.map((l) => l.table_name))).toEqual(new Set(['transactions', 'transaction_lines', 'assignments', 'categories']))
  })

  test('refuses Inflow, moving into Inflow or itself, a deleted or foreign target, and another budget\'s category', async () => {
    const H = world.budgets.H
    expect((await failure(asW(`select public.delete_category($1, $2)`, [W.inflow, W.rent]))).message).toMatch(/cannot be deleted/)
    expect((await failure(asW(`select public.delete_category($1, $2)`, [W.rent, W.inflow]))).message).toMatch(/cannot move to Inflow/)
    expect((await failure(asW(`select public.delete_category($1, $1)`, [W.rent]))).message).toMatch(/another category/)
    expect((await failure(asW(`select public.delete_category($1, $2)`, [W.rent, H.rent]))).message).toMatch(/not a live category/)
    expect((await failure(asW(`select public.delete_category($1)`, [X.rent]))).code).toBe('P0002')
    expect(await pg(`select deleted_at from public.categories where id in ($1, $2)`, [W.rent, X.rent]))
      .toEqual([{ deleted_at: null }, { deleted_at: null }])
  })

  test('Example 25 through the writer: Fun hidden, then deleted into Groceries', async () => {
    const fx = readFixtureFile('ex25-hidden-then-deleted')
    const [l] = await loadFixture(db, fx)
    await runStep(db, l!, fx.steps![0]!.do, fx.today)
    const fun = l!.categoryId.get('Fun')!
    const groceries = l!.categoryId.get('Groceries')!
    await asUser(db, l!.userId, (tx) => tx.query(`select public.delete_category($1, $2)`, [fun, groceries]))
    const read = <T>(sql: string) => asUser(db, l!.userId, async (tx) => (await tx.query<T>(sql, [l!.budgetId, fx.today])).rows)
    const rta = await read<{ rta: string }>(`select rta::text from public.budget_months($1, '2027-02-01', '2027-02-01', $2)`)
    const feb = await read<{ category_id: string; assigned: string; available: string }>(
      `select category_id, assigned::text, available::text from public.category_months($1, '2027-02-01', '2027-02-01', $2)`)
    const want = fx.steps![1]!.expect
    expect(BigInt(rta[0]!.rta)).toBe(cents(want.months!['2027-02']!.rta!))
    const g = feb.find((c) => c.category_id === groceries)!
    expect([BigInt(g.assigned), BigInt(g.available)]).toEqual([cents('400.00'), cents('654.50')])
    expect(feb.find((c) => c.category_id === fun)).toBeUndefined()
  })
})
