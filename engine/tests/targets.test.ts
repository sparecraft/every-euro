// Targets from the app (M6; docs/budget-rules.md §13; data-model.md §4): set_target() creates
// each of the five types with exactly the parameters the rules give it, in the current month,
// and category_months() then computes needed, underfunded, progress and state for it; a change
// keeps created_month; invalid combinations are refused with a sentence; delete_target()
// removes one; snooze_target() (2026-10-23) snoozes one for a month, so that month asks for
// nothing; all three are members-only, audited, and not Claude's. Every row here is invented.
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { asClaude, asUser, freshDb } from './harness'
import { seedWorld, type BudgetIds, type World } from './seed'

let db: PGlite
let world: World
let W: BudgetIds
let X: BudgetIds
let today: string
let month: string
beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
  ;({ W, X } = world.budgets)
  // created_month follows the clock (Europe/Dublin), so the months here are counted from today
  today = (await db.query<{ d: string }>(`select ((now() at time zone 'Europe/Dublin')::date)::text as d`)).rows[0]!.d
  month = `${today.slice(0, 7)}-01`
})

const pg = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows
const asW = async <T>(sql: string, params: unknown[] = [], claims?: Record<string, unknown>) =>
  asUser(db, world.users.w, async (tx) => (await tx.query<T>(sql, params)).rows, claims)
const failure = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    return e as Error & { code?: string }
  }
  throw new Error('expected a failure')
}
const addMonths = (m: string, n: number) => {
  const [y, mm] = m.split('-').map(Number) as [number, number]
  const i = y * 12 + (mm - 1) + n
  return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}-01`
}
/** ISO weekday d's occurrences in the month of m (rules §13, spending_weekly). */
const occurrences = (m: string, d: number) => {
  const [y, mm] = m.split('-').map(Number) as [number, number]
  let n = 0
  for (let day = 1; day <= new Date(Date.UTC(y, mm, 0)).getUTCDate(); day++) {
    if (((new Date(Date.UTC(y, mm - 1, day)).getUTCDay() + 6) % 7) + 1 === d) n += 1
  }
  return n
}

let nCategory = 0
async function category(budget = W.budget) {
  nCategory += 1
  return (await pg<{ id: string }>(`insert into public.categories (budget_id, group_id, name) values ($1, null, $2) returning id`,
    [budget, `Target ${nCategory}`]))[0]!.id
}

interface Spec {
  type: string
  amount: number
  mode?: string | null
  weekday?: number | null
  due?: string | null
  repeat?: string | null
  linked?: string | null
}
const SET = `select public.set_target($1, $2::public.target_type, $3, $4::public.target_mode, $5, $6::date,
                                     $7::public.target_repeat, $8) as r`
const set = async (cat: string, s: Spec) => (await asW<{ r: Record<string, unknown> }>(SET,
  [cat, s.type, s.amount, s.mode ?? null, s.weekday ?? null, s.due ?? null, s.repeat ?? null, s.linked ?? null]))[0]!.r
const monthOf = async (cat: string, m = month) => (await asW<Record<string, unknown>>(
  `select needed::int, underfunded::int, progress, state, target_amount::int, funded::int, due_month::text, months_left
   from public.category_months($1, $2, $2, $3) where category_id = $4`, [W.budget, m, today, cat]))[0]!
const assign = (cat: string, amount: number, m = month) =>
  asW(`select public.assign($1, $2, $3, null)`, [cat, m, amount])

describe('set_target(): the five types', () => {
  test('spending_monthly, set aside: created this month, needed the whole amount until assigned', async () => {
    const cat = await category()
    expect(await set(cat, { type: 'spending_monthly', amount: 30000, mode: 'set_aside' })).toEqual({
      category_id: cat, type: 'spending_monthly', amount: 30000, mode: 'set_aside', weekday: null, due_month: null,
      repeat: null, created_month: month, linked_account_id: null, created: true,
    })
    expect(await monthOf(cat)).toMatchObject({ needed: 30000, underfunded: 30000, progress: 0, state: 'underfunded' })
    await assign(cat, 20000)
    expect(await monthOf(cat)).toMatchObject({ needed: 30000, underfunded: 10000, progress: 66, state: 'underfunded' })
    await asW(`select public.assign($1, $2, 30000, 1)`, [cat, month])
    expect(await monthOf(cat)).toMatchObject({ underfunded: 0, progress: 100, state: 'funded' })
  })

  test('spending_weekly, refill: the weekday\'s occurrences in the month times the amount', async () => {
    const cat = await category()
    const r = await set(cat, { type: 'spending_weekly', amount: 5000, mode: 'refill', weekday: 5 })
    expect(r).toMatchObject({ type: 'spending_weekly', weekday: 5, mode: 'refill', created_month: month })
    const tm = 5000 * occurrences(month, 5)
    expect(await monthOf(cat)).toMatchObject({ target_amount: tm, needed: tm, underfunded: tm, state: 'underfunded' })
    const next = addMonths(month, 1)
    expect((await monthOf(cat, next)).target_amount).toBe(5000 * occurrences(next, 5))
  })

  test('spending_by_date, yearly, set aside: the remainder over the months left to the due month', async () => {
    const cat = await category()
    const due = addMonths(month, 5)
    expect(await set(cat, { type: 'spending_by_date', amount: 120000, mode: 'set_aside', due, repeat: 'yearly' }))
      .toMatchObject({ due_month: due, repeat: 'yearly', created: true })
    expect(await monthOf(cat)).toMatchObject({ months_left: 6, needed: 20000, underfunded: 20000, due_month: due, state: 'underfunded' })
  })

  test('balance: nothing asked each month; on track until the balance is there', async () => {
    const cat = await category()
    await set(cat, { type: 'balance', amount: 100000 })
    expect(await monthOf(cat)).toMatchObject({ needed: 0, underfunded: 0, progress: 0, state: 'on_track' })
    await assign(cat, 100000)
    expect(await monthOf(cat)).toMatchObject({ progress: 100, state: 'complete' })
  })

  test('balance_by_date: the balance still missing over the months left', async () => {
    const cat = await category()
    const due = addMonths(month, 2)
    await set(cat, { type: 'balance_by_date', amount: 60000, due })
    expect(await monthOf(cat)).toMatchObject({ months_left: 3, needed: 20000, underfunded: 20000, state: 'underfunded' })
  })

  test('a due month on another day is stored as its month; a once target in a later month', async () => {
    const cat = await category()
    const due = addMonths(month, 3)
    const r = await set(cat, { type: 'spending_by_date', amount: 40000, mode: 'refill', due: `${due.slice(0, 7)}-17`, repeat: 'once' })
    expect(r.due_month).toBe(due)
    expect(await monthOf(cat)).toMatchObject({ months_left: 4, needed: 10000 })
  })

  test('a monthly target may name an open account of the budget as the debt it pays', async () => {
    const cat = await category()
    const r = await set(cat, { type: 'spending_monthly', amount: 80000, mode: 'set_aside', linked: W.brokerage })
    expect(r.linked_account_id).toBe(W.brokerage)
  })
})

describe('set_target(): changing a target', () => {
  test('replaces the parameters and keeps created_month; the type may change', async () => {
    const cat = await category()
    await set(cat, { type: 'spending_monthly', amount: 10000, mode: 'refill' })
    const earlier = addMonths(month, -3)
    await pg(`update public.targets set created_month = $2 where category_id = $1`, [cat, earlier])
    const r = await set(cat, { type: 'balance', amount: 50000 })
    expect(r).toMatchObject({ type: 'balance', amount: 50000, mode: null, created_month: earlier, created: false })
    expect(await pg(`select count(*)::int as n from public.targets where category_id = $1`, [cat])).toEqual([{ n: 1 }])
    // the engine computes with the current parameters (rules §13)
    expect((await monthOf(cat)).state).toBe('on_track')
  })

  test('an overdue once target keeps its passed due month when its amount changes', async () => {
    const cat = await category()
    await set(cat, { type: 'spending_by_date', amount: 20000, mode: 'set_aside', due: addMonths(month, 1), repeat: 'once' })
    const passed = addMonths(month, -2)
    await pg(`update public.targets set due_month = $2, created_month = $3 where category_id = $1`, [cat, passed, addMonths(month, -4)])
    expect(await set(cat, { type: 'spending_by_date', amount: 25000, mode: 'set_aside', due: passed, repeat: 'once' }))
      .toMatchObject({ amount: 25000, due_month: passed })
    expect((await monthOf(cat)).state).toBe('overdue')
  })
})

describe('set_target(): refusals', () => {
  test('each type takes exactly its parameters', async () => {
    const cat = await category()
    const due = addMonths(month, 4)
    const bad: [Spec, RegExp][] = [
      [{ type: 'spending_monthly', amount: 1000 }, /spending_monthly target takes a mode/],
      [{ type: 'spending_monthly', amount: 1000, mode: 'set_aside', weekday: 3 }, /no weekday, due month or repeat/],
      [{ type: 'spending_monthly', amount: 1000, mode: 'refill', due }, /no weekday, due month or repeat/],
      [{ type: 'spending_weekly', amount: 1000, mode: 'refill' }, /spending_weekly target takes a mode and a weekday/],
      [{ type: 'spending_weekly', amount: 1000, weekday: 2 }, /spending_weekly target takes a mode and a weekday/],
      [{ type: 'spending_weekly', amount: 1000, mode: 'refill', weekday: 8 }, /weekday is 1 \(Monday\) to 7 \(Sunday\), not 8/],
      [{ type: 'spending_weekly', amount: 1000, mode: 'refill', weekday: 0 }, /not 0/],
      [{ type: 'spending_by_date', amount: 1000, mode: 'refill', due }, /a due month and a repeat/],
      [{ type: 'spending_by_date', amount: 1000, mode: 'refill', repeat: 'yearly' }, /a due month and a repeat/],
      [{ type: 'spending_by_date', amount: 1000, due, repeat: 'once' }, /a due month and a repeat/],
      [{ type: 'balance', amount: 1000, mode: 'set_aside' }, /balance target takes only the amount/],
      [{ type: 'balance', amount: 1000, due }, /balance target takes only the amount/],
      [{ type: 'balance_by_date', amount: 1000 }, /balance_by_date target takes the amount and a due month/],
      [{ type: 'balance_by_date', amount: 1000, due, repeat: 'yearly' }, /no mode, weekday or repeat/],
      [{ type: 'balance_by_date', amount: 1000, due, mode: 'refill' }, /no mode, weekday or repeat/],
      [{ type: 'spending_monthly', amount: 0, mode: 'set_aside' }, /amount above zero/],
      [{ type: 'balance', amount: -500 }, /amount above zero/],
      [{ type: 'balance', amount: 1000, linked: W.brokerage }, /only a monthly spending target links/],
      [{ type: 'spending_monthly', amount: 1000, mode: 'set_aside', linked: X.brokerage }, /not an open account of this budget/],
      [{ type: 'spending_by_date', amount: 1000, mode: 'set_aside', due: addMonths(month, -1), repeat: 'once' }, /has passed/],
      [{ type: 'balance_by_date', amount: 1000, due: addMonths(month, -1) }, /has passed/],
    ]
    for (const [spec, error] of bad) {
      const e = await failure(set(cat, spec))
      expect({ spec, message: e.message }).toEqual({ spec, message: expect.stringMatching(error) })
      expect({ spec, code: e.code }).toEqual({ spec, code: '22023' })
    }
    expect(await pg(`select count(*)::int as n from public.targets where category_id = $1`, [cat])).toEqual([{ n: 0 }])
    // a passed anchor is fine for a yearly target: it repeats
    expect(await set(cat, { type: 'spending_by_date', amount: 1000, mode: 'set_aside', due: addMonths(month, -1), repeat: 'yearly' }))
      .toMatchObject({ created: true })
  })

  test('Inflow, a deleted category, another budget\'s category, a JWT without sub', async () => {
    expect((await failure(set(W.inflow, { type: 'balance', amount: 1000 }))).message).toMatch(/Inflow: Ready to Assign takes no target/)
    const gone = await category()
    await pg(`update public.categories set deleted_at = now() where id = $1`, [gone])
    expect((await failure(set(gone, { type: 'balance', amount: 1000 }))).message).toMatch(/is deleted/)
    const theirs = await failure(set(X.rent, { type: 'balance', amount: 1000 }))
    expect([theirs.code, theirs.message]).toEqual(['P0002', expect.stringMatching(/no category .* in your budgets/)])
    const noSub = await failure(asW(SET, [W.rent, 'balance', 1000, null, null, null, null, null], { sub: undefined }))
    expect(noSub.code).toBe('42501')
    expect(await pg(`select count(*)::int as n from public.targets where category_id in ($1, $2)`, [W.rent, X.rent])).toEqual([{ n: 0 }])
  })

  test('Claude cannot set or delete a target', async () => {
    for (const sql of [`select public.set_target($1, 'balance', 1000)`, `select public.delete_target($1)`]) {
      await expect(asClaude(db, 'claude_m1', (tx) => tx.query(sql, [W.rent]))).rejects.toThrow(/permission denied/)
    }
  })
})

describe('delete_target()', () => {
  test('removes a category\'s target and says whether there was one; every step is audited as the person', async () => {
    const cat = await category()
    await set(cat, { type: 'spending_monthly', amount: 10000, mode: 'set_aside' })
    await set(cat, { type: 'spending_monthly', amount: 12000, mode: 'set_aside' })
    expect(await asW(`select public.delete_target($1) as r`, [cat])).toEqual([{ r: true }])
    expect(await asW(`select public.delete_target($1) as r`, [cat])).toEqual([{ r: false }])
    expect((await monthOf(cat)).state).toBeNull()
    const log = await pg<{ action: string; actor: string; new: Record<string, unknown> | null }>(
      `select action, actor, new from public.audit_log where table_name = 'targets' and row_key ->> 'category_id' = $1 order by id`, [cat])
    expect(log.map((l) => [l.action, l.actor])).toEqual([
      ['insert', `user:${world.users.w}`], ['update', `user:${world.users.w}`], ['delete', `user:${world.users.w}`],
    ])
    expect(log[1]!.new).toEqual({ amount: 12000 })
  })

  test('another budget\'s target is not yours to delete', async () => {
    const e = await failure(asW(`select public.delete_target($1)`, [X.fun]))
    expect(e.code).toBe('P0002')
    expect(await pg(`select count(*)::int as n from public.targets where category_id = $1`, [X.fun])).toEqual([{ n: 1 }])
  })
})

// 2026-10-23: a target snoozed for a month (budget-rules.md §13 "Snooze", Example 45 for the numbers).
describe('snooze_target()', () => {
  const SNOOZE = `select public.snooze_target($1, $2::date, $3) as r`
  const snooze = async (cat: string, m: string, on: boolean, claims?: Record<string, unknown>) =>
    (await asW<{ r: boolean }>(SNOOZE, [cat, m, on], claims))[0]!.r
  const snoozes = (cat: string) =>
    pg<{ month: string; created_by: string | null }>(
      `select month::text, created_by from public.target_snoozes where category_id = $1 order by month`, [cat])

  test('snoozes this month: underfunded 0 and state snoozed, the rest as before; un-snoozing restores it', async () => {
    const cat = await category()
    await set(cat, { type: 'spending_monthly', amount: 10000, mode: 'set_aside' })
    await assign(cat, 4000)
    const before = await monthOf(cat)
    expect(before).toMatchObject({ needed: 10000, underfunded: 6000, progress: 40, state: 'underfunded' })
    // any day of the month names the month; snoozing twice changes nothing the second time
    expect(await snooze(cat, `${month.slice(0, 8)}15`, true)).toBe(true)
    expect(await snooze(cat, month, true)).toBe(false)
    expect(await snoozes(cat)).toEqual([{ month, created_by: `user:${world.users.w}` }])
    expect(await monthOf(cat)).toEqual({ ...before, underfunded: 0, state: 'snoozed' })
    // the next month is computed as if nothing had been snoozed
    expect(await monthOf(cat, addMonths(month, 1))).toMatchObject({ needed: 10000, underfunded: 10000, state: 'underfunded' })
    expect(await snooze(cat, month, false)).toBe(true)
    expect(await snooze(cat, month, false)).toBe(false)
    expect(await monthOf(cat)).toEqual(before)
    const log = await pg<{ action: string; actor: string }>(
      `select action, actor from public.audit_log where table_name = 'target_snoozes' and row_key ->> 'category_id' = $1 order by id`,
      [cat])
    expect(log).toEqual([
      { action: 'insert', actor: `user:${world.users.w}` }, { action: 'delete', actor: `user:${world.users.w}` },
    ])
  })

  test('a later month may be snoozed ahead; a passed month, a category without a target or null arguments are refused', async () => {
    const cat = await category()
    expect((await failure(snooze(cat, month, true))).message).toMatch(/has no target to snooze/)
    await set(cat, { type: 'balance', amount: 50000 })
    expect(await snooze(cat, addMonths(month, 2), true)).toBe(true)
    expect((await monthOf(cat, addMonths(month, 2))).state).toBe('snoozed')
    expect((await monthOf(cat)).state).toBe('on_track')
    const passed = await failure(snooze(cat, addMonths(month, -1), true))
    expect([passed.code, passed.message]).toEqual(['22023', expect.stringMatching(/has passed/)])
    expect((await failure(asW(SNOOZE, [cat, null, true]))).code).toBe('22004')
    expect((await failure(asW(SNOOZE, [cat, month, null]))).code).toBe('22004')
    // un-snoozing a month that has passed is allowed (nothing to refuse); here there is none
    expect(await snooze(cat, addMonths(month, -1), false)).toBe(false)
    expect(await snoozes(cat)).toEqual([{ month: addMonths(month, 2), created_by: `user:${world.users.w}` }])
  })

  test('removing the target removes its snoozes', async () => {
    const cat = await category()
    await set(cat, { type: 'spending_monthly', amount: 10000, mode: 'refill' })
    await snooze(cat, month, true)
    await asW(`select public.delete_target($1)`, [cat])
    expect(await snoozes(cat)).toEqual([])
    await set(cat, { type: 'spending_monthly', amount: 10000, mode: 'refill' })
    expect((await monthOf(cat)).state).toBe('underfunded')
  })

  test('only a member: another budget\'s category, a JWT without sub; not Claude; no direct writes', async () => {
    const theirs = await failure(snooze(X.fun, month, true))
    expect([theirs.code, theirs.message]).toEqual(['P0002', expect.stringMatching(/no category .* in your budgets/)])
    expect((await failure(snooze(W.fun, month, true, { sub: undefined }))).code).toBe('42501')
    await expect(asClaude(db, 'claude_m1', (tx) => tx.query(SNOOZE, [W.fun, month, true]))).rejects.toThrow(/permission denied/)
    for (const sql of [
      `insert into public.target_snoozes (budget_id, category_id, month) values ('${W.budget}', '${W.fun}', '${month}')`,
      `delete from public.target_snoozes where category_id = '${W.fun}'`,
      `update public.target_snoozes set month = '${month}' where category_id = '${W.fun}'`,
    ]) {
      await expect(asW(sql)).rejects.toThrow(/permission denied/)
      await expect(asClaude(db, 'claude_m1', (tx) => tx.query(sql))).rejects.toThrow(/permission denied/)
    }
    // members' Claude roles read the snoozes of their budgets (rls.test.ts checks every login)
    const seen = await asClaude(db, 'claude_m1', async (tx) => (await tx.query<{ b: string }>(
      `select distinct budget_id::text as b from public.target_snoozes order by 1`)).rows.map((r) => r.b))
    expect(seen).toEqual([W.budget, world.budgets.H.budget].sort())
  })
})
