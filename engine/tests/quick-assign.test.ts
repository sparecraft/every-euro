// Quick assign (budget-rules.md §17): what quick_assign() returns and quick_assign_preview()
// says in Examples 46–50 and 54–56 (examples.test.ts checks their engine numbers), and the
// writer's guards: membership, the arguments, the categories it may touch, the audit, the
// versions, all or nothing, and that no Claude role or anon may call either function. Reduce
// overfunding (2026-10-27; down to the target since 2026-11-01) reads targets as seen on p_today;
// the examples pass their today.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import {
  QUICK_AMOUNTS, QUICK_MODE_FIELDS, euros, fixturesDir, loadFixture, readFixtureFile, runStep,
  type Fixture, type Loaded, type QuickAssignPreview, type QuickAssignReturn,
} from './fixture'
import { asAnon, asClaude, asUser, createUser, freshDb } from './harness'

const examples = readdirSync(fixturesDir)
  .filter((f) => /^ex\d{2}-[a-z0-9-]+\.json$/.test(f))
  .sort()
  .map((file) => ({ file, fx: JSON.parse(readFileSync(join(fixturesDir, file), 'utf8')) as Fixture }))
  .filter(({ fx }) => fx.rule.includes('§17'))

let db: PGlite
beforeAll(async () => {
  db = await freshDb()
})

interface Changed { category_id: string; before: number; after: number; version: number }
interface Result { changed: Changed[]; total_before: number; total_after: number }
interface PreviewCategory {
  category_id: string; in_whole_month: boolean; assigned: number; version: number | null
  assigned_last_month: number; spent_last_month: number; average_assigned: number; average_spent: number
  reduce_overfunding: number
}
interface PreviewMode { mode: string; changed: number; nonzero: number; total_before: number; total_after: number; rta_after: number | null }
interface Preview {
  month: string; rta: number | null; categories: PreviewCategory[]; modes: PreviewMode[]; target_modes: PreviewMode[]
}

const monthDate = (m: string) => `${m}-01`

/** The preview with targets as seen on `today`; without it, as the app calls it (today in Dublin). */
function preview(l: Loaded, month: string, today: string | null = null): Promise<Preview> {
  return asUser(db, l.userId, async (tx) => (await tx.query<{ p: Preview }>(
    `select public.quick_assign_preview($1, $2, $3) as p`, [l.budgetId, monthDate(month), today])).rows[0]!.p)
}

function quick(l: Loaded, month: string, mode: string, category: string | null = null, userId = l.userId,
               today: string | null = null): Promise<Result> {
  return asUser(db, userId, async (tx) => (await tx.query<{ r: Result }>(
    `select public.quick_assign($1, $2, $3, $4, $5) as r`, [l.budgetId, monthDate(month), mode, category, today])).rows[0]!.r)
}

/** A quick_assign() result in the fixtures' terms: changed categories by name as [before, after], euros. */
function named(l: Loaded, r: Result): QuickAssignReturn {
  return {
    changed: Object.fromEntries(r.changed.map((c) => [l.categoryName.get(c.category_id)!, [euros(c.before), euros(c.after)]])),
    total_before: euros(r.total_before), total_after: euros(r.total_after),
  }
}

async function checkPreview(file: string, l: Loaded, want: QuickAssignPreview, today: string) {
  const got = await preview(l, want.month, today)
  for (const [name, fields] of Object.entries(want.amounts ?? {})) {
    const row = got.categories.find((c) => l.categoryName.get(c.category_id) === name)
    const picked = Object.fromEntries(Object.keys(fields).map((k) => {
      if (!(QUICK_AMOUNTS as readonly string[]).includes(k)) throw new Error(`${file}: unknown quick amount ${k}`)
      return [k, row ? euros(row[k as (typeof QUICK_AMOUNTS)[number]]) : 'missing']
    }))
    expect({ category: name, ...picked }).toEqual({ category: name, ...fields })
  }
  for (const [mode, fields] of Object.entries(want.modes ?? {})) {
    const row = [...got.modes, ...got.target_modes].find((m) => m.mode === mode)
    const picked = Object.fromEntries(Object.keys(fields).map((k) => {
      if (!(QUICK_MODE_FIELDS as readonly string[]).includes(k)) throw new Error(`${file}: unknown mode field ${k}`)
      const v = row?.[k as keyof PreviewMode]
      return [k, row === undefined ? 'missing' : k === 'changed' || k === 'nonzero' || v === null ? v : euros(v as number)]
    }))
    expect({ mode, ...picked }).toEqual({ mode, ...fields })
  }
}

describe('Examples 46–50 and 54–56: what quick_assign() returns and the preview says', () => {
  test('the quick-assign examples are 46 to 50 and 54 to 56', () => {
    expect(examples.map((e) => e.fx.example)).toEqual([46, 47, 48, 49, 50, 54, 55, 56])
  })

  for (const { file, fx } of examples) {
    test(`Example ${fx.example}: ${fx.title}`, async () => {
      const [l] = await loadFixture(db, fx)
      let today = fx.today
      if (fx.quick_assign) await checkPreview(file, l!, fx.quick_assign, today)
      for (const step of fx.steps ?? []) {
        today = step.today ?? today
        const results = await runStep(db, l!, step.do, today)
        try {
          if (step.returns) expect(results.map((r) => named(l!, r as Result))).toEqual(step.returns)
          if (step.quick_assign) await checkPreview(file, l!, step.quick_assign, today)
        } catch (e) {
          ;(e as Error).message = `step "${step.title}": ${(e as Error).message}`
          throw e
        }
      }
    })
  }

  test('the preview equals what each mode then writes, for every category and mode', async () => {
    // Example 49's April: every mode from the same state, the preview's after-amounts against the write
    const [l] = await loadFixture(db, readFixtureFile('ex49-quick-assign-three-month-average'))
    const before = await preview(l!, '2027-04')
    const modes = ['assigned_last_month', 'spent_last_month', 'average_assigned', 'average_spent'] as const
    for (const mode of modes) {
      const r = await quick(l!, '2027-04', mode)
      const want = before.categories.filter((c) => c.in_whole_month && c[mode] !== 0)
      const after = await preview(l!, '2027-04')
      expect(Object.fromEntries(after.categories.filter((c) => c.assigned !== 0).map((c) => [c.category_id, c.assigned])))
        .toEqual(Object.fromEntries(want.map((c) => [c.category_id, c[mode]])))
      const m = before.modes.find((x) => x.mode === mode)!
      expect(r.total_after).toBe(m.total_after)
      expect(after.rta).toBe(m.rta_after)
      await quick(l!, '2027-04', 'reset')
    }
  })
})

describe('quick_assign()', () => {
  let l: Loaded
  let outsider: string
  beforeAll(async () => {
    ;[l] = (await loadFixture(db, readFixtureFile('ex46-quick-assign-one-category'))) as [Loaded]
    outsider = await createUser(db, `quick-outsider-${crypto.randomUUID()}@example.test`)
  })
  const id = (name: string) => l.categoryId.get(name)!

  test('a non-member is refused; anon and the Claude roles cannot call it or the preview at all', async () => {
    await expect(quick(l, '2027-03', 'reset', null, outsider)).rejects.toThrow(/not a member/)
    await expect(asUser(db, outsider, (tx) => tx.query(`select public.quick_assign_preview($1, '2027-03-01')`, [l.budgetId])))
      .rejects.toThrow(/not a member/)
    for (const sql of [`select public.quick_assign($1, '2027-03-01', 'reset')`, `select public.quick_assign_preview($1, '2027-03-01')`]) {
      await expect(asAnon(db, (tx) => tx.query(sql, [l.budgetId]))).rejects.toThrow(/permission denied/)
      for (const role of ['claude_m1', 'claude_m2']) {
        await expect(asClaude(db, role, (tx) => tx.query(sql, [l.budgetId]), l.userId)).rejects.toThrow(/permission denied/)
      }
    }
  })

  test('refuses a month that is not a first day, an unknown mode, and a category it may not assign', async () => {
    await expect(quick(l, '2027-03', 'nope')).rejects.toThrow(/p_mode must be/)
    await expect(asUser(db, l.userId, (tx) => tx.query(`select public.quick_assign($1, '2027-03-15', 'reset')`, [l.budgetId])))
      .rejects.toThrow(/first day of a month/)
    await expect(asUser(db, l.userId, (tx) => tx.query(`select public.quick_assign($1, null, 'reset')`, [l.budgetId])))
      .rejects.toThrow(/first day of a month/)
    await expect(quick(l, '2027-03', 'reset', id('Inflow: Ready to Assign'))).rejects.toThrow(/cannot be assigned to/)
    await expect(quick(l, '2027-03', 'reset', crypto.randomUUID())).rejects.toThrow(/no category .* in this budget/)
    // another budget's category, even the caller's own other budget's, is not this budget's
    const [other] = await loadFixture(db, readFixtureFile('ex46-quick-assign-one-category'))
    await expect(quick(l, '2027-03', 'reset', other!.categoryId.get('Groceries')!)).rejects.toThrow(/no category .* in this budget/)
  })

  test('a deleted category is refused on its own and never touched by the whole month', async () => {
    const [x] = await loadFixture(db, readFixtureFile('ex48-quick-assign-new-category'))
    const gifts = x!.categoryId.get('Gifts')!
    await quick(x!, '2027-03', 'reset', gifts)
    await db.query(`update public.categories set deleted_at = now() where id = $1`, [gifts])
    await expect(quick(x!, '2027-03', 'reset', gifts)).rejects.toThrow(/is deleted/)
    const p = await preview(x!, '2027-03')
    expect(p.categories.some((c) => c.category_id === gifts)).toBe(false)
    const r = await quick(x!, '2027-03', 'assigned_last_month')
    expect(r.changed.map((c) => x!.categoryName.get(c.category_id))).toEqual(['Groceries', 'Rent', 'Fun'])
  })

  test('one hidden category may be quick-assigned on its own; categories of a hidden group are left out of the month', async () => {
    const [x] = await loadFixture(db, readFixtureFile('ex46-quick-assign-one-category'))
    const group = (await db.query<{ id: string }>(
      `insert into public.category_groups (budget_id, name, hidden) values ($1, 'Hidden group', true) returning id`, [x!.budgetId])).rows[0]!.id
    await db.query(`update public.categories set group_id = $2 where id = $1`, [x!.categoryId.get('Rent'), group])
    await db.query(`update public.categories set hidden = true where id = $1`, [x!.categoryId.get('Fun')])
    const p = await preview(x!, '2027-03')
    const whole = p.categories.filter((c) => c.in_whole_month).map((c) => x!.categoryName.get(c.category_id))
    expect(whole).not.toContain('Rent')
    expect(whole).not.toContain('Fun')
    expect(whole).toContain('Groceries')
    expect(p.categories.some((c) => x!.categoryName.get(c.category_id) === 'Inflow: Ready to Assign')).toBe(false)
    const r = await quick(x!, '2027-03', 'assigned_last_month')
    expect(named(x!, r)).toEqual({ changed: { Groceries: ['0.00', '300.00'] }, total_before: '0.00', total_after: '300.00' })
    const one = await quick(x!, '2027-03', 'assigned_last_month', x!.categoryId.get('Fun')!)
    expect(named(x!, one)).toEqual({ changed: { Fun: ['0.00', '100.00'] }, total_before: '0.00', total_after: '100.00' })
  })

  test('writes through assign(): the versions it returns are the rows\', a stale one is refused, and the audit names the person', async () => {
    const [x] = await loadFixture(db, readFixtureFile('ex46-quick-assign-one-category'))
    const groceries = x!.categoryId.get('Groceries')!
    const r1 = await quick(x!, '2027-03', 'assigned_last_month', groceries)
    const version = async () => (await db.query<{ version: number }>(
      `select version from public.assignments where category_id = $1 and month = '2027-03-01'`, [groceries])).rows[0]!.version
    expect(r1.changed[0]!.version).toBe(await version())
    const r2 = await quick(x!, '2027-03', 'spent_last_month', groceries)
    expect(r2.changed[0]!.version).toBe(r1.changed[0]!.version + 1)
    expect(r2.changed[0]!.version).toBe(await version())
    // an Undo with the version the quick assign returned goes through; one with an older version is EE409
    await expect(asUser(db, x!.userId, (tx) => tx.query(`select public.assign($1, '2027-03-01', 30000, $2)`,
      [groceries, r1.changed[0]!.version]))).rejects.toMatchObject({ code: 'EE409' })
    await asUser(db, x!.userId, (tx) => tx.query(`select public.assign($1, '2027-03-01', 30000, $2)`, [groceries, r2.changed[0]!.version]))
    const { rows: audit } = await db.query<{ actor: string; action: string; amount: string | null }>(
      `select actor, action, new ->> 'amount' as amount from public.audit_log
       where table_name = 'assignments' and row_key ->> 'category_id' = $1 and row_key ->> 'month' = '2027-03-01' order by id`,
      [groceries])
    expect(audit.map((a) => [a.action, a.amount])).toEqual([['insert', '30000'], ['update', '6800'], ['update', '30000']])
    expect(audit.map((a) => a.actor)).toEqual(Array(3).fill(`user:${x!.userId}`))
  })

  test('all or nothing: when one category is refused, none changes', async () => {
    const [x] = await loadFixture(db, readFixtureFile('ex49-quick-assign-three-month-average'))
    const fun = x!.categoryId.get('Fun')!
    await db.exec(`create function pg_temp.refuse_fun() returns trigger language plpgsql as $$
      begin if new.category_id = '${fun}' then raise exception 'refused for the test'; end if; return new; end $$`)
    await db.exec(`create trigger refuse_fun before insert or update on public.assignments for each row execute function pg_temp.refuse_fun()`)
    try {
      await expect(quick(x!, '2027-04', 'average_assigned')).rejects.toThrow(/refused for the test/)
    } finally {
      await db.exec(`drop trigger refuse_fun on public.assignments`)
    }
    const { rows } = await db.query<{ n: number }>(
      `select count(*)::int as n from public.assignments where budget_id = $1 and month = '2027-04-01'`, [x!.budgetId])
    expect(rows[0]!.n).toBe(0)
  })

  test('activity counts split lines and the categorised side of an off-budget transfer; uncategorised rows are not a category', async () => {
    const [x] = await loadFixture(db, readFixtureFile('ex46-quick-assign-one-category'))
    const groceries = x!.categoryId.get('Groceries')!
    const investing = x!.categoryId.get('Investing')!
    const current = x!.accountId.get('Current')!
    const brokerage = x!.accountId.get('Brokerage')!
    await db.transaction(async (tx) => {
      const parent = (await tx.query<{ id: string }>(
        `insert into public.transactions (budget_id, account_id, date, amount, is_split) values ($1, $2, '2027-02-20', -5000, true) returning id`,
        [x!.budgetId, current])).rows[0]!.id
      await tx.query(`insert into public.transaction_lines (transaction_id, budget_id, amount, amount_budget, category_id, sort_order)
                      values ($1, $2, -2000, -2000, $3, 0), ($1, $2, -3000, -3000, null, 1)`, [parent, x!.budgetId, groceries])
      const transfer = (await tx.query<{ id: string }>(
        `insert into public.transfers (budget_id, date) values ($1, '2027-02-21') returning id`, [x!.budgetId])).rows[0]!.id
      await tx.query(`insert into public.transactions (budget_id, account_id, date, amount, category_id, transfer_id)
                      values ($1, $2, '2027-02-21', -12500, $3, $5), ($1, $4, '2027-02-21', 12500, null, $5)`,
        [x!.budgetId, current, investing, brokerage, transfer])
    })
    const p = await preview(x!, '2027-03')
    const of = (name: string) => p.categories.find((c) => c.category_id === x!.categoryId.get(name))!
    expect(euros(of('Groceries').spent_last_month)).toBe('88.00') // 68.00 + the 20.00 line
    expect(euros(of('Investing').spent_last_month)).toBe('125.00')
    expect(p.categories.every((c) => c.category_id !== null)).toBe(true)
  })

  test('the preview of a month before the budget has no RTA; a month with nothing anywhere asks nothing', async () => {
    const p = await preview(l, '1999-01')
    expect(p.rta).toBe(null)
    expect(p.modes.map((m) => [m.mode, m.changed, m.rta_after])).toEqual([
      ['assigned_last_month', 0, null], ['spent_last_month', 0, null], ['average_assigned', 0, null],
      ['average_spent', 0, null], ['reset', 0, null],
    ])
    expect(p.target_modes.map((m) => [m.mode, m.changed, m.rta_after])).toEqual([['reduce_overfunding', 0, null]])
  })
})

describe('Reduce overfunding (rules §17, 2026-10-27; down to the target 2026-11-01)', () => {
  /** Fixture A plus what a test lists, as an unnumbered example. */
  const fixtureA = (extra: Partial<Fixture>): Fixture =>
    ({ example: 0, title: 'reduce overfunding', rule: 'budget-rules.md §17', extends: 'fixture-a', today: '2027-02-15', ...extra })
  const byName = (l: Loaded, p: Preview) =>
    Object.fromEntries(p.categories.map((c) => [l.categoryName.get(c.category_id)!, c]))

  test('the preview equals what it then writes, and modes keeps the five modes an older app knows', async () => {
    // Example 55 after its first step: Fun snoozed for February, Eating Out hidden
    const fx = readFixtureFile('ex55-reduce-overfunding-across-target-types')
    const [x] = await loadFixture(db, fx)
    await runStep(db, x!, fx.steps![0]!.do, fx.today)
    const before = await preview(x!, '2027-02', fx.today)
    expect(before.modes.map((m) => m.mode)).toEqual(['assigned_last_month', 'spent_last_month', 'average_assigned', 'average_spent', 'reset'])
    expect(before.target_modes.map((m) => m.mode)).toEqual(['reduce_overfunding'])
    const r = await quick(x!, '2027-02', 'reduce_overfunding', null, x!.userId, fx.today)
    const after = await preview(x!, '2027-02', fx.today)
    for (const c of before.categories) {
      const now = after.categories.find((a) => a.category_id === c.category_id)!
      expect({ id: c.category_id, assigned: now.assigned }).toEqual({ id: c.category_id, assigned: c.in_whole_month ? c.reduce_overfunding : c.assigned })
    }
    const m = before.target_modes[0]!
    expect([r.total_before, r.total_after, r.changed.length]).toEqual([m.total_before, m.total_after, m.changed])
    expect(after.rta).toBe(m.rta_after)
    // a second preview has nothing left to reduce in the whole month
    expect(after.target_modes[0]!.changed).toBe(0)
  })

  test('balance by date counts available; no target that month, or nothing above it, keeps its amount', async () => {
    const [x] = await loadFixture(db, fixtureA({
      targets: [
        { category: 'Vacation', type: 'balance_by_date', amount: '500.00', due_month: '2027-06', created_month: '2027-01' },
        { category: 'Housing', type: 'spending_monthly', amount: '100.00', mode: 'set_aside', created_month: '2027-01' },
        { category: 'Investing', type: 'spending_monthly', amount: '50.00', mode: 'set_aside', created_month: '2027-03' },
      ],
      assignments: [
        { month: '2027-01', category: 'Vacation', amount: '400.00' },
        { month: '2027-02', category: 'Vacation', amount: '300.00' },
        { month: '2027-02', category: 'Housing', amount: '-20.00' },
        { month: '2027-02', category: 'Investing', amount: '80.00' },
      ],
    }))
    const p = byName(x!, await preview(x!, '2027-02', '2027-02-15'))
    // Vacation: available 700.00 against 500.00: excess 200.00 of the 300.00 assigned
    expect(euros(p.Vacation!.reduce_overfunding)).toBe('100.00')
    expect(euros(p.Housing!.reduce_overfunding)).toBe('-20.00') // −20.00 is below its 100.00 set aside
    expect(euros(p.Investing!.reduce_overfunding)).toBe('80.00') // its target starts in March
    expect(euros(p.Rent!.reduce_overfunding)).toBe('900.00') // no target
    const r = await quick(x!, '2027-02', 'reduce_overfunding', null, x!.userId, '2027-02-15')
    expect(named(x!, r).changed).toEqual({ Vacation: ['300.00', '100.00'] })
  })

  test('a weekly refill target: this month gives back its carry-in too, a future month only what is above T_m', async () => {
    // Fridays: 5 in January 2027 (T_m 250.00), 4 in February and in March (200.00)
    const [x] = await loadFixture(db, fixtureA({
      targets: [{ category: 'Food Delivery', type: 'spending_weekly', amount: '50.00', mode: 'refill', weekday: 5, created_month: '2027-01' }],
      assignments: [
        { month: '2027-01', category: 'Food Delivery', amount: '250.00' },
        { month: '2027-02', category: 'Food Delivery', amount: '200.00' },
        { month: '2027-03', category: 'Food Delivery', amount: '230.00' },
      ],
    }))
    const food = x!.categoryId.get('Food Delivery')!
    // February, the current month: 250.00 carried in and 200.00 assigned for a 200.00 target, so 250.00
    // comes back and February holds 200.00 (before 2026-11-01 the 200.00 assigned, leaving 250.00)
    const feb = await quick(x!, '2027-02', 'reduce_overfunding', food, x!.userId, '2027-02-15')
    expect(named(x!, feb).changed).toEqual({ 'Food Delivery': ['200.00', '-50.00'] })
    // March, a future month: needed is its whole 200.00 whatever is carried in; 30.00 comes back
    const mar = await quick(x!, '2027-03', 'reduce_overfunding', food, x!.userId, '2027-02-15')
    expect(named(x!, mar).changed).toEqual({ 'Food Delivery': ['230.00', '200.00'] })
  })

  test('what goes back never leaves a later month overspent (Example 56, viewed in March)', async () => {
    const fx = readFixtureFile('ex56-reduce-overfunding-down-to-the-target')
    const [x] = await loadFixture(db, {
      ...fx, today: '2027-03-15', steps: [],
      transactions: [{ account: 'Current', date: '2027-03-05', payee: 'Cinema', amount: '-400.00', category: 'Fun' }],
    })
    const fun = x!.categoryId.get('Fun')!
    // February had 450.00 and March has spent 400.00 of what it carried in: only 50.00 can come back
    const feb = await quick(x!, '2027-02', 'reduce_overfunding', fun, x!.userId, '2027-03-15')
    expect(named(x!, feb).changed).toEqual({ Fun: ['100.00', '50.00'] })
    const march = await asUser(db, x!.userId, async (tx) => (await tx.query<{ available: string }>(
      `select c.available::text from public.category_months($1, '2027-03-01', '2027-03-01', '2027-03-15') c where c.category_id = $2`,
      [x!.budgetId, fun])).rows[0]!.available)
    expect(euros(march)).toBe('0.00')
    // and with nothing assigned in the month: a row dated later that spends from it holds it back too
    const [y] = await loadFixture(db, fixtureA({
      targets: [{ category: 'Investing', type: 'balance', amount: '200.00', created_month: '2027-01' }],
      assignments: [{ month: '2027-01', category: 'Investing', amount: '300.00' }],
      transactions: [{ account: 'Current', date: '2027-03-10', payee: 'Broker', amount: '-250.00', category: 'Investing' }],
    }))
    const p = byName(y!, await preview(y!, '2027-02', '2027-02-15'))
    expect(euros(p.Investing!.reduce_overfunding)).toBe('-50.00') // 300.00 in February, 50.00 in March
  })

  test('a past month may go below zero as the current one may; a later month only down to zero', async () => {
    const [x] = await loadFixture(db, fixtureA({
      today: '2027-04-15',
      targets: [
        { category: 'Fun', type: 'spending_monthly', amount: '100.00', mode: 'refill', created_month: '2027-01' },
        { category: 'Vacation', type: 'spending_by_date', amount: '500.00', mode: 'set_aside', due_month: '2027-12',
          repeat: 'once', created_month: '2027-01' },
      ],
      assignments: [
        { month: '2027-01', category: 'Fun', amount: '350.00' },
        { month: '2027-01', category: 'Vacation', amount: '600.00' },
        { month: '2027-05', category: 'Vacation', amount: '40.00' },
      ],
    }))
    // February, past when viewed in April: 350.00 carried in and 100.00 assigned for a 100.00 refill target
    const feb = await quick(x!, '2027-02', 'reduce_overfunding', x!.categoryId.get('Fun')!, x!.userId, '2027-04-15')
    expect(named(x!, feb).changed).toEqual({ Fun: ['100.00', '-250.00'] })
    // May, a future month: 600.00 assigned before it and 40.00 in it, 140.00 beyond the 500.00 goal, but only
    // its own 40.00 can come back
    const may = await quick(x!, '2027-05', 'reduce_overfunding', x!.categoryId.get('Vacation')!, x!.userId, '2027-04-15')
    expect(named(x!, may).changed).toEqual({ Vacation: ['40.00', '0.00'] })
  })

  test('without p_today, as the app calls it, targets are seen on today in Dublin', async () => {
    const [x] = await loadFixture(db, readFixtureFile('ex54-reduce-overfunding-after-a-month-that-spent-less'))
    const today = (await db.query<{ d: string }>(`select ((now() at time zone 'Europe/Dublin')::date)::text as d`)).rows[0]!.d
    expect(await preview(x!, '2027-02')).toEqual(await preview(x!, '2027-02', today))
  })
})
