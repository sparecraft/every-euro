// The report views (data-model.md §5 "Report views", migration 20261023010000): v_net_worth_monthly
// gives each account's balance at the end of every month from its first transaction to the
// current month, in its own currency and in the budget's at the rate of each row's day
// (budget-rules.md §12), carried forward through empty months, closed accounts included, soft
// deletes left out, and only the reader's budgets. Every row here is invented.
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { asClaude, asUser, freshDb } from './harness'
import { seedWorld, type BudgetIds, type World } from './seed'

let db: PGlite
let world: World
let W: BudgetIds
let S: BudgetIds
let currentMonth: string
beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
  ;({ W, S } = world.budgets)
  currentMonth = (await db.query<{ m: string }>(
    `select date_trunc('month', now() at time zone 'Europe/Dublin')::date::text as m`)).rows[0]!.m
  // a strong dollar in June, parity in August: the history must keep each row at its own day's rate
  await db.query(`insert into public.fx_rates (currency, date, rate_micro) values ('USD', '2026-06-01', 1250000),
                  ('USD', '2026-08-03', 1000000) on conflict do nothing`)
})

const pg = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows

async function account(b: BudgetIds, name: string, p: { kind?: string; onBudget?: boolean; currency?: string } = {}) {
  const [r] = await pg<{ id: string }>(
    `insert into public.accounts (budget_id, name, kind, on_budget, currency, opened_on)
     values ($1, $2, $3, $4, $5, '2026-05-01') returning id`,
    [b.budget, name, p.kind ?? 'checking', p.onBudget ?? true, p.currency ?? 'EUR'])
  return r.id
}

async function row(b: BudgetIds, accountId: string, date: string, amount: number, category: string | null = null) {
  const [r] = await pg<{ id: string }>(
    `insert into public.transactions (budget_id, account_id, date, amount, category_id, cleared, approved)
     values ($1, $2, $3, $4, $5, 'cleared', true) returning id`, [b.budget, accountId, date, amount, category])
  return r.id
}

interface Month { month: string; balance_native: number; balance_budget: number; closed: boolean }
const history = (accountId: string, through = '2026-10-01') => pg<Month>(
  `select month::text, balance_native::int, balance_budget::int, closed from public.v_net_worth_monthly
   where account_id = $1 and month <= $2 order by month`, [accountId, through])

describe('v_net_worth_monthly', () => {
  test('a USD account: native balances in dollars, budget balances at each row\'s historical rate', async () => {
    const usd = await account(W, 'Dollar Pocket', { currency: 'USD' })
    await row(W, usd, '2026-06-02', 100000, W.inflow) // $1,000.00 at 1.2500 = €800.00
    await row(W, usd, '2026-08-04', -50000) //           −$500.00 at 1.0000 = −€500.00
    const rows = await history(usd)
    expect(rows.map((r) => [r.month, r.balance_native, r.balance_budget])).toEqual([
      ['2026-06-01', 100000, 80000],
      ['2026-07-01', 100000, 80000], // no rows in July: carried
      ['2026-08-01', 50000, 30000],
      ['2026-09-01', 50000, 30000],
      ['2026-10-01', 50000, 30000],
    ])
    // the same account in v_net_worth today: the budget balance is the history's latest one
    const [now] = await pg<{ b: number }>(`select balance_budget::int as b from public.v_net_worth where account_id = $1`, [usd])
    expect(now!.b).toBe(30000)
  })

  test('a gap of several months carries the balance; the last month is the current one; a soft delete never counts', async () => {
    const loan = await account(W, 'Car loan', { kind: 'loan', onBudget: false })
    await row(W, loan, '2026-05-01', -1200000)
    await row(W, loan, '2026-05-20', 30000)
    const gone = await row(W, loan, '2026-06-20', 99999)
    await row(W, loan, '2026-09-20', 30000)
    await pg(`update public.transactions set deleted_at = now() where id = $1`, [gone])
    const rows = await history(loan)
    expect(rows.map((r) => [r.month, r.balance_budget])).toEqual([
      ['2026-05-01', -1170000], ['2026-06-01', -1170000], ['2026-07-01', -1170000], ['2026-08-01', -1170000],
      ['2026-09-01', -1140000], ['2026-10-01', -1140000],
    ])
    const [last] = await pg<{ m: string; n: number }>(
      `select max(month)::text as m, count(*)::int as n from public.v_net_worth_monthly where account_id = $1`, [loan])
    expect(last!.m).toBe(currentMonth >= '2026-09-01' ? currentMonth : '2026-09-01')
    // one row per month, no duplicates
    const [{ d }] = await pg<{ d: number }>(
      `select count(distinct month)::int as d from public.v_net_worth_monthly where account_id = $1`, [loan])
    expect(d).toBe(last!.n)
  })

  test('a closed account keeps its history, marked closed, at zero after it was emptied', async () => {
    const old = await account(W, 'Old savings', { kind: 'savings' })
    await row(W, old, '2026-06-01', 50000, W.inflow)
    await row(W, old, '2026-07-10', -20000, W.fun)
    await row(W, old, '2026-08-05', -30000, W.fun)
    await pg(`update public.accounts set closed_at = '2026-08-06T10:00:00Z' where id = $1`, [old])
    const rows = await history(old)
    expect(rows.map((r) => [r.month, r.balance_budget, r.closed])).toEqual([
      ['2026-06-01', 50000, true], ['2026-07-01', 30000, true], ['2026-08-01', 0, true], ['2026-09-01', 0, true],
      ['2026-10-01', 0, true],
    ])
  })

  test('net worth per month is the sum over a budget\'s accounts, budget name carried', async () => {
    const S1 = await account(S, 'Bob savings', { kind: 'savings' })
    await row(S, S1, '2026-07-15', 250000, S.inflow)
    const rows = await pg<{ month: string; budget_name: string; net: number }>(
      `select month::text, budget_name, sum(balance_budget)::int as net from public.v_net_worth_monthly
       where budget_id = $1 and month between '2026-07-01' and '2026-09-01' group by month, budget_name order by month`, [S.budget])
    expect(rows).toEqual([
      { month: '2026-07-01', budget_name: 'Budget S', net: 250000 },
      { month: '2026-08-01', budget_name: 'Budget S', net: 250000 },
      { month: '2026-09-01', budget_name: 'Budget S', net: 250000 },
    ])
  })

  test('two budgets stay apart: each person and their Claude read only their own budgets\' accounts', async () => {
    const mine = await account(W, 'W only', { kind: 'cash' })
    const theirs = await account(S, 'S only', { kind: 'cash' })
    await row(W, mine, '2026-09-01', 1000, W.inflow)
    await row(S, theirs, '2026-09-01', 2000, S.inflow)
    const seen = (rows: { b: string }[]) => rows.map((r) => r.b).sort()
    const sql = `select distinct budget_id::text as b from public.v_net_worth_monthly`
    const w = await asUser(db, world.users.w, async (tx) => (await tx.query<{ b: string }>(sql)).rows)
    const s = await asUser(db, world.users.s, async (tx) => (await tx.query<{ b: string }>(sql)).rows)
    expect(seen(w)).toEqual([W.budget, world.budgets.H.budget].sort())
    expect(seen(s)).toEqual([S.budget, world.budgets.H.budget].sort())
    const byAccount = `select count(*)::int as n from public.v_net_worth_monthly where account_id = $1`
    expect(await asUser(db, world.users.w, async (tx) => (await tx.query<{ n: number }>(byAccount, [theirs])).rows[0]!.n)).toBe(0)
    expect(await asClaude(db, 'claude_m2', async (tx) => (await tx.query<{ n: number }>(byAccount, [mine])).rows[0]!.n)).toBe(0)
    expect(await asClaude(db, 'claude_m1', async (tx) => (await tx.query<{ n: number }>(byAccount, [mine])).rows[0]!.n))
      .toBeGreaterThan(0)
  })
})
