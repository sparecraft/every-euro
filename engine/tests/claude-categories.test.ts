// Claude restructures categories (2026-10-25; migration 20261025100000; data-model.md §4;
// docs/db-guide.md §5; budget-rules.md §10): a Claude session adds, renames, hides, moves and
// merges the categories and groups of its person's budgets and Household, with the writers the
// budget screen uses plus add_category_group() and add_category(). Every change is audited as
// claude:<role>; the other person's budget stays out of reach; Inflow: Ready to Assign is never
// renamed, hidden, deleted or merged into. Every row here is invented.
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { asClaude, asUser, freshDb } from './harness'
import { seedWorld, type BudgetIds, type World } from './seed'

let db: PGlite
let world: World
let W: BudgetIds
let S: BudgetIds
let H: BudgetIds
let X: BudgetIds
beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
  ;({ W, S, H, X } = world.budgets)
})

const pg = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows
const asClaudeW = async <T>(sql: string, params: unknown[] = []) =>
  asClaude(db, 'claude_m1', async (tx) => (await tx.query<T>(sql, params)).rows)
const id = async (sql: string, params: unknown[] = []) => (await asClaudeW<{ id: string }>(sql, params))[0]!.id
const failure = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    return e as Error & { code?: string }
  }
  throw new Error('expected a failure')
}
const audit = (table: string, rowId: string) => pg<{ action: string; actor: string; new: Record<string, unknown> | null }>(
  `select action, actor, new from public.audit_log where table_name = $1 and row_key ->> 'id' = $2 order by id`, [table, rowId])
const CLAUDE_W = 'claude:claude_m1'

let n = 0
// her own budget and Household, by key: the ids exist only once beforeAll has seeded them
const BUDGETS = [['her budget', 'W'], ['Household', 'H']] as const

describe('add_category_group() and add_category()', () => {
  for (const [label, key] of BUDGETS) {
    test(`claude_m1 adds a group and a category to ${label}, after the live ones, audited as Claude`, async () => {
      const B = world.budgets[key]
      const g = await id(`select public.add_category_group($1, '  Car   costs ') as id`, [B.budget])
      const c = await id(`select public.add_category($1, 'Car insurance') as id`, [g])
      const c2 = await id(`select public.add_category($1, 'Car tax') as id`, [g])
      expect(await pg(`select budget_id, name, hidden, deleted_at, sort_order > (select max(sort_order) from public.category_groups
                         where budget_id = $2 and id <> $1 and deleted_at is null) as last
                       from public.category_groups where id = $1`, [g, B.budget]))
        .toEqual([{ budget_id: B.budget, name: 'Car costs', hidden: false, deleted_at: null, last: true }])
      expect(await pg(`select id, budget_id, group_id, name, is_inflow, hidden, sort_order from public.categories
                       where group_id = $1 order by sort_order`, [g]))
        .toEqual([
          { id: c, budget_id: B.budget, group_id: g, name: 'Car insurance', is_inflow: false, hidden: false, sort_order: 0 },
          { id: c2, budget_id: B.budget, group_id: g, name: 'Car tax', is_inflow: false, hidden: false, sort_order: 1 },
        ])
      expect(await audit('category_groups', g)).toEqual([expect.objectContaining({ action: 'insert', actor: CLAUDE_W })])
      expect(await audit('categories', c)).toEqual([expect.objectContaining({ action: 'insert', actor: CLAUDE_W })])
      // the budget's members see who did it, under Alice's name
      for (const who of key === 'H' ? (['w', 's'] as const) : (['w'] as const)) {
        const seen = await asUser(db, world.users[who], async (tx) => (await tx.query(
          `select table_name, action, actor, actor_name from public.v_audit
           where budget_id = $1 and row_key ->> 'id' in ($2, $3) order by id`, [B.budget, g, c])).rows)
        expect({ who, seen }).toEqual({ who, seen: [
          { table_name: 'category_groups', action: 'insert', actor: CLAUDE_W, actor_name: 'w' },
          { table_name: 'categories', action: 'insert', actor: CLAUDE_W, actor_name: 'w' },
        ] })
      }
    })
  }

  test('an explicit order is kept; an empty, too long or taken name is refused, in any case', async () => {
    const g = await id(`select public.add_category_group($1, 'Pets', 42) as id`, [W.budget])
    expect(await pg(`select sort_order from public.category_groups where id = $1`, [g])).toEqual([{ sort_order: 42 }])
    const hidden = await id(`select public.add_category($1, 'Hobbies') as id`, [W.group])
    await asClaudeW(`select public.update_category($1, p_hidden => true)`, [hidden])
    for (const [sql, params, error, code] of [
      [`select public.add_category_group($1, '   ')`, [W.budget], /needs a name/, '22023'],
      [`select public.add_category_group($1, $2)`, [W.budget, 'x'.repeat(101)], /at most 100/, '22023'],
      [`select public.add_category_group($1, ' pets ')`, [W.budget], /already has a group named pets/, '23505'],
      [`select public.add_category($1, null)`, [g], /needs a name/, '22023'],
      [`select public.add_category($1, $2)`, [g, 'x'.repeat(101)], /at most 100/, '22023'],
      // taken by a live category of another group of the budget, or by a hidden one (show it again instead)
      [`select public.add_category($1, 'RENT')`, [g], /already has a category named RENT/, '23505'],
      [`select public.add_category($1, 'hobbies')`, [g], /already has a category named hobbies/, '23505'],
    ] as const) {
      const e = await failure(asClaudeW(sql, [...params]))
      expect({ sql, message: e.message, code: e.code }).toEqual({ sql, message: expect.stringMatching(error), code })
    }
    // a name taken only in another budget, or by a deleted category, is free
    const old = await id(`select public.add_category($1, 'Vet') as id`, [g])
    await asClaudeW(`select public.delete_category($1)`, [old])
    await id(`select public.add_category($1, 'Vet') as id`, [g])
    await id(`select public.add_category($1, 'Vet') as id`, [H.group])
    await asClaudeW(`select public.delete_category_group($1, $2)`, [g, W.group])
    expect((await failure(asClaudeW(`select public.add_category($1, 'Food')`, [g]))).message).toMatch(/this group is deleted/)
  })
})

describe('rename, reorder, move and hide', () => {
  for (const [label, key] of BUDGETS) {
    test(`claude_m1 renames, moves and hides a category and a group in ${label}`, async () => {
      const B = world.budgets[key]
      const c = await id(`select public.add_category($1, $2) as id`, [B.group, `Gym ${++n}`])
      const g = await id(`select public.add_category_group($1, $2) as id`, [B.budget, `Health ${++n}`])
      expect((await asClaudeW<{ r: unknown }>(`select public.update_category($1, ' Gym  and sport ') as r`, [c]))[0]!.r)
        .toMatchObject({ id: c, name: 'Gym and sport', group_id: B.group, hidden: false })
      expect((await asClaudeW<{ r: unknown }>(`select public.update_category($1, p_group => $2, p_sort_order => 30) as r`, [c, g]))[0]!.r)
        .toMatchObject({ name: 'Gym and sport', group_id: g, sort_order: 30, hidden: false })
      expect((await asClaudeW<{ r: unknown }>(`select public.update_category($1, p_hidden => true) as r`, [c]))[0]!.r)
        .toMatchObject({ name: 'Gym and sport', group_id: g, hidden: true })
      expect((await asClaudeW<{ r: unknown }>(`select public.update_category_group($1, 'Health and sport', 5, true) as r`, [g]))[0]!.r)
        .toEqual({ id: g, name: 'Health and sport', sort_order: 5, hidden: true })

      const changes = [...await audit('categories', c), ...await audit('category_groups', g)].filter((a) => a.action === 'update')
      expect(changes.map((a) => [a.actor, a.new])).toEqual([
        [CLAUDE_W, { name: 'Gym and sport' }],
        [CLAUDE_W, { group_id: g, sort_order: 30 }],
        [CLAUDE_W, { hidden: true }],
        [CLAUDE_W, { name: 'Health and sport', sort_order: 5, hidden: true }],
      ])
    })
  }
})

describe('merge with move (budget-rules.md §10)', () => {
  for (const [label, key] of BUDGETS) {
    test(`claude_m1 merges a category into another in ${label}: rows, split lines, assignments, payee defaults and rules move, the target goes, Ready to Assign stays`, async () => {
      const B = world.budgets[key]
      const from = await id(`select public.add_category($1, $2) as id`, [B.group, `Coffee ${++n}`])
      const into = await id(`select public.add_category($1, $2) as id`, [B.group, `Eating out ${++n}`])
      const [{ id: row }] = await pg<{ id: string }>(
        `insert into public.transactions (budget_id, account_id, date, amount, category_id, payee_id, cleared, approved)
         values ($1, $2, '2026-10-20', -450, $3, $4, 'cleared', true) returning id`, [B.budget, B.current, from, B.payee])
      const line = await db.transaction(async (tx) => {
        const [{ id: parent }] = (await tx.query<{ id: string }>(
          `insert into public.transactions (budget_id, account_id, date, amount, is_split, cleared, approved)
           values ($1, $2, '2026-10-21', -1500, true, 'cleared', true) returning id`, [B.budget, B.current])).rows
        await tx.query(`insert into public.transaction_lines (transaction_id, budget_id, amount, amount_budget, category_id, sort_order)
                        values ($1, $2, -1000, -1000, $3, 0)`, [parent, B.budget, B.fun])
        return (await tx.query<{ id: string }>(
          `insert into public.transaction_lines (transaction_id, budget_id, amount, amount_budget, category_id, sort_order)
           values ($1, $2, -500, -500, $3, 1) returning id`, [parent, B.budget, from])).rows[0]!.id
      })
      await pg(`insert into public.assignments (budget_id, category_id, month, amount)
                values ($1, $2, '2026-10-01', 3000), ($1, $2, '2026-11-01', 2000), ($1, $3, '2026-10-01', 7000)`,
        [B.budget, from, into])
      const payee = (await pg<{ id: string }>(`insert into public.payees (budget_id, name, default_category_id)
                                               values ($1, $2, $3) returning id`, [B.budget, `Cafe ${++n}`, from]))[0]!.id
      const rule = (await pg<{ id: string }>(`insert into public.payee_aliases (budget_id, pattern, payee_id, category_id, auto_approve)
                                              values ($1, $2, $3, $4, true) returning id`, [B.budget, `CAFE ${n}`, payee, from]))[0]!.id
      await pg(`insert into public.targets (category_id, budget_id, type, amount, mode, created_month)
                values ($1, $2, 'spending_monthly', 3000, 'set_aside', '2026-10-01')`, [from, B.budget])
      const rta = () => asClaudeW<{ month: string; rta: number }>(
        `select month::text, rta::int from public.budget_months($1, '2026-10-01', '2026-11-01', '2026-10-25') order by month`,
        [B.budget])
      const before = await rta()

      expect((await asClaudeW<{ r: unknown }>(`select public.delete_category($1, $2) as r`, [from, into]))[0]!.r).toEqual({
        category_id: from, moved_to: into, transactions: 1, lines: 1, assignment_months: 2, payee_defaults: 1, rules: 1,
      })
      expect(await pg(`select deleted_at is not null as gone from public.categories where id = $1`, [from])).toEqual([{ gone: true }])
      expect(await pg(`select category_id from public.transactions where id = $1`, [row])).toEqual([{ category_id: into }])
      expect(await pg(`select category_id from public.transaction_lines where id = $1`, [line])).toEqual([{ category_id: into }])
      expect(await pg(`select category_id = $1 as merged, month::text, amount::int from public.assignments
                       where category_id in ($1, $2) order by month, merged`, [into, from])).toEqual([
        { merged: false, month: '2026-10-01', amount: 0 },
        { merged: true, month: '2026-10-01', amount: 10000 },
        { merged: false, month: '2026-11-01', amount: 0 },
        { merged: true, month: '2026-11-01', amount: 2000 },
      ])
      expect(await pg(`select default_category_id from public.payees where id = $1`, [payee])).toEqual([{ default_category_id: into }])
      expect(await pg(`select category_id, auto_approve from public.payee_aliases where id = $1`, [rule]))
        .toEqual([{ category_id: into, auto_approve: true }])
      expect(await pg(`select count(*)::int as n from public.targets where category_id = $1`, [from])).toEqual([{ n: 0 }])
      expect(await rta()).toEqual(before)

      // one request, every row it wrote audited as Claude
      const writes = await pg<{ table_name: string; actor: string }>(`
        select distinct l.table_name, l.actor from public.audit_log l
        where l.xact = (select x.xact from public.audit_log x
                        where x.table_name = 'categories' and x.row_key ->> 'id' = $1 and x.action = 'update' and x.new ? 'deleted_at')
        order by 1`, [from])
      expect(writes).toEqual(['assignments', 'categories', 'payee_aliases', 'payees', 'targets', 'transaction_lines', 'transactions']
        .map((table_name) => ({ table_name, actor: CLAUDE_W })))
    })

    test(`claude_m1 merges a group into another in ${label}; its categories follow, in order`, async () => {
      const B = world.budgets[key]
      const g = await id(`select public.add_category_group($1, $2) as id`, [B.budget, `Old ${++n}`])
      const a = await id(`select public.add_category($1, $2) as id`, [g, `First ${++n}`])
      const b = await id(`select public.add_category($1, $2) as id`, [g, `Second ${++n}`])
      expect(await failure(asClaudeW(`select public.delete_category_group($1)`, [g]))).toMatchObject({ code: '23514' })
      expect((await asClaudeW<{ r: unknown }>(`select public.delete_category_group($1, $2) as r`, [g, B.group]))[0]!.r)
        .toEqual({ group_id: g, moved_to: B.group, categories_moved: 2 })
      const moved = await pg<{ id: string; sort_order: number }>(
        `select id, sort_order from public.categories where id in ($1, $2) and group_id = $3 order by sort_order`, [a, b, B.group])
      expect(moved.map((c) => c.id)).toEqual([a, b])
      expect((await audit('category_groups', g)).at(-1)).toMatchObject({ action: 'update', actor: CLAUDE_W })
      expect((await audit('categories', a)).at(-1)).toMatchObject({ action: 'update', actor: CLAUDE_W })
    })
  }
})

describe('not a member', () => {
  const snapshot = (b: BudgetIds) => pg(
    `select 'c' as kind, id, name, group_id, hidden, sort_order, deleted_at from public.categories where budget_id = $1
     union all select 'g', id, name, null, hidden, sort_order, deleted_at from public.category_groups where budget_id = $1
     order by kind, id`, [b.budget])

  test('claude_m1 cannot touch Bob\'s budget or a stranger\'s, even claiming to be Bob', async () => {
    for (const T of [S, X]) {
      const before = await snapshot(T)
      for (const [sql, params, error] of [
        [`select public.add_category_group($1, 'Mine now')`, [T.budget], /not a member/],
        [`select public.add_category($1, 'Mine now')`, [T.group], /no category group/],
        [`select public.update_category_group($1, 'Mine now')`, [T.group], /no category group/],
        [`select public.update_category_group($1, p_hidden => true)`, [T.group], /no category group/],
        [`select public.delete_category_group($1, null)`, [T.group], /no category group/],
        [`select public.update_category($1, 'Mine now')`, [T.rent], /no category/],
        [`select public.update_category($1, p_hidden => true)`, [T.fun], /no category/],
        [`select public.delete_category($1, null)`, [T.rent], /no category/],
        [`select public.delete_category($1, $2)`, [T.fun, T.rent], /no category/],
      ] as const) {
        await expect(asClaude(db, 'claude_m1', (tx) => tx.query(sql, [...params]), world.users.s), sql).rejects.toThrow(error)
      }
      expect(await snapshot(T)).toEqual(before)
      expect(await pg(`select count(*)::int as n from public.audit_log where budget_id = $1 and actor like 'claude:%'`, [T.budget]))
        .toEqual([{ n: 0 }])
    }
  })

  test('nor carry her own categories or rows into another budget', async () => {
    const g = await id(`select public.add_category_group($1, $2) as id`, [W.budget, `Reading ${++n}`])
    const mine = await id(`select public.add_category($1, $2) as id`, [g, `Books ${++n}`])
    for (const [sql, params, error] of [
      [`select public.update_category($1, p_group => $2)`, [mine, S.group], /not a live group of this budget/],
      [`select public.update_category($1, p_group => $2)`, [mine, H.group], /not a live group of this budget/],
      [`select public.delete_category($1, $2)`, [W.fun, S.rent], /not a live category of this budget/],
      [`select public.delete_category($1, $2)`, [W.fun, H.rent], /not a live category of this budget/],
      [`select public.delete_category_group($1, $2)`, [W.group, S.group], /not a live group of this budget/],
      [`select public.delete_category_group($1, $2)`, [g, H.group], /not a live group of this budget/],
    ] as const) {
      await expect(asClaudeW(sql, [...params]), sql).rejects.toThrow(error)
    }
    expect(await pg(`select group_id from public.categories where id = $1`, [mine])).toEqual([{ group_id: g }])
    expect(await pg(`select deleted_at from public.category_groups where id in ($1, $2)`, [g, W.group]))
      .toEqual([{ deleted_at: null }, { deleted_at: null }])
    expect(await pg(`select deleted_at from public.categories where id = $1`, [W.fun])).toEqual([{ deleted_at: null }])
  })

  test('claude_m2 has the same rights in his budget and Household, and none in Alice\'s', async () => {
    for (const B of [S, H]) {
      const g = (await asClaude(db, 'claude_m2', async (tx) => (await tx.query<{ id: string }>(
        `select public.add_category_group($1, $2) as id`, [B.budget, `Bob's ${++n}`])).rows))[0]!.id
      await asClaude(db, 'claude_m2', (tx) => tx.query(`select public.update_category_group($1, p_hidden => true)`, [g]))
      expect(await audit('category_groups', g)).toEqual([
        expect.objectContaining({ action: 'insert', actor: 'claude:claude_m2' }),
        expect.objectContaining({ action: 'update', actor: 'claude:claude_m2', new: { hidden: true } }),
      ])
    }
    await expect(asClaude(db, 'claude_m2', (tx) => tx.query(`select public.add_category_group($1, 'Mine now')`, [W.budget]),
      world.users.w)).rejects.toThrow(/not a member/)
    await expect(asClaude(db, 'claude_m2', (tx) => tx.query(`select public.update_category($1, 'Mine now')`, [W.rent])))
      .rejects.toThrow(/no category/)
  })

  test('the tables stay unwritable for Claude: the writers are the only way', async () => {
    for (const sql of [
      `insert into public.categories (budget_id, group_id, name) values ('${W.budget}', '${W.group}', 'Direct')`,
      `insert into public.category_groups (budget_id, name) values ('${W.budget}', 'Direct')`,
      `update public.categories set name = 'Direct' where id = '${W.rent}'`,
      `update public.category_groups set hidden = true where id = '${W.group}'`,
    ]) {
      await expect(asClaude(db, 'claude_m1', (tx) => tx.query(sql)), sql).rejects.toThrow(/permission denied/)
    }
  })
})

describe('Inflow: Ready to Assign stays protected', () => {
  test('Claude cannot rename, hide, regroup, delete or merge it, nor merge anything into it, nor add a second', async () => {
    for (const B of [W, H]) {
      const before = await pg(`select * from public.categories where id = $1`, [B.inflow])
      for (const [sql, params, error] of [
        [`select public.update_category($1, 'Income')`, [B.inflow], /not changed here/],
        [`select public.update_category($1, p_hidden => true)`, [B.inflow], /not changed here/],
        [`select public.update_category($1, p_group => $2)`, [B.inflow, B.group], /not changed here/],
        [`select public.delete_category($1, null)`, [B.inflow], /cannot be deleted/],
        [`select public.delete_category($1, $2)`, [B.inflow, B.fun], /cannot be deleted/],
        [`select public.delete_category($1, $2)`, [B.rent, B.inflow], /cannot move to Inflow/],
        [`select public.add_category($1, ' inflow:  ready to assign ')`, [B.group], /already has a category named/],
      ] as const) {
        await expect(asClaudeW(sql, [...params]), sql).rejects.toThrow(error)
      }
      expect(await pg(`select * from public.categories where id = $1`, [B.inflow])).toEqual(before)
      expect(await pg(`select deleted_at from public.categories where id = $1`, [B.rent])).toEqual([{ deleted_at: null }])
      expect(await pg(`select count(*)::int as n from public.categories where budget_id = $1 and is_inflow`, [B.budget]))
        .toEqual([{ n: 1 }])
    }
  })
})
