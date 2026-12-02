// Account settings (M6; docs/budget-rules.md §7, §10; bank-sync.md §4 step 0; data-model.md §4):
// update_account() renames, notes and moves the opening date, never past a row the account
// holds from its opening on and never after today (the same rule guards a direct update);
// apply_account_held_rows() then imports the rows held before_opening that now fall on or after
// it, with the starting balance re-based or not. Members only, audited, not Claude's. Every row
// here is invented.
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { asClaude, asUser, freshDb } from './harness'
import { seedWorld, type BudgetIds, type World } from './seed'

let db: PGlite
let world: World
let W: BudgetIds
let X: BudgetIds
let today: string
beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
  ;({ W, X } = world.budgets)
  today = (await db.query<{ d: string }>(`select ((now() at time zone 'Europe/Dublin')::date)::text as d`)).rows[0]!.d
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
const daysAgo = (n: number) => {
  const d = new Date(`${today}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() - n)
  return d.toISOString().slice(0, 10)
}

let nAccount = 0
/** An account opened `openedDaysAgo` days ago with a starting balance, as the app's Add account does. */
async function account(openedDaysAgo: number, balance = 100000, onBudget = true) {
  nAccount += 1
  return (await asW<{ id: string }>(`select public.open_account($1, $2, 'checking', $3, $4, $5) as id`,
    [W.budget, `Settings ${nAccount}`, onBudget, daysAgo(openedDaysAgo), balance]))[0]!.id
}
async function upload(accountId: string, rows: { days: number; amount: number; payee: string }[]) {
  const spec = {
    account_id: accountId, file_name: 'statement.csv', today,
    rows: rows.map((r, i) => ({ line: i + 2, date: daysAgo(r.days), amount: r.amount, payee_raw: r.payee })),
  }
  return (await asW<{ r: Record<string, number> }>(`select public.import_rows(gen_random_uuid(), $1::jsonb, true) as r`,
    [JSON.stringify(spec)]))[0]!.r
}
const settings = async (accountId: string, name: string, note: string | null, openedOn: string | null) =>
  (await asW<{ r: Record<string, unknown> }>(`select public.update_account($1, $2, $3, $4) as r`,
    [accountId, name, note, openedOn]))[0]!.r
const applyHeld = async (accountId: string, rebase: boolean) =>
  (await asW<{ r: Record<string, unknown> }>(`select public.apply_account_held_rows($1, $2) as r`, [accountId, rebase]))[0]!.r
const balance = async (accountId: string) => Number((await pg<{ b: string }>(
  `select coalesce(sum(amount), 0)::text as b from public.transactions where account_id = $1 and deleted_at is null`, [accountId]))[0]!.b)
const held = (accountId: string) => pg<{ date: string; amount: string }>(
  `select br.payload ->> 'date' as date, br.amount::text from public.bank_rows br
   join public.import_batches ib on ib.id = br.import_batch_id
   where ib.account_id = $1 and br.held_reason = 'before_opening' and br.transaction_id is null order by 1`, [accountId])
const starting = (accountId: string) => pg<{ amount: string; date: string; deleted: boolean }>(
  `select amount::text, date::text, deleted_at is not null as deleted from public.transactions
   where account_id = $1 and kind = 'starting_balance' order by created_at`, [accountId])

const STATEMENT = [
  { days: 40, amount: -2500, payee: 'CARD PAYMENT TESCO 1' },
  { days: 30, amount: -1200, payee: 'CARD PAYMENT CAFE 2' },
  { days: 20, amount: 50000, payee: 'SALARY ACME' },
  { days: 5, amount: -3000, payee: 'CARD PAYMENT TESCO 3' },
]

describe('update_account()', () => {
  test('renames, sets the note, and is audited as the person', async () => {
    const id = await account(10)
    expect(await settings(id, '  Joint   current ', '  For bills  ', null)).toMatchObject({
      account_id: id, name: 'Joint current', note: 'For bills', opened_on: daysAgo(10), held_ready: 0, held_waiting: 0,
    })
    const [row] = await pg<{ name: string; note: string | null }>(`select name, note from public.accounts where id = $1`, [id])
    expect(row).toEqual({ name: 'Joint current', note: 'For bills' })
    expect((await settings(id, 'Joint current', '', null)).note).toBeNull()
    const log = await pg<{ actor: string; new: Record<string, unknown> }>(
      `select actor, new from public.audit_log where table_name = 'accounts' and row_key ->> 'id' = $1 and action = 'update' order by id`, [id])
    expect(log).toEqual([
      { actor: `user:${world.users.w}`, new: { name: 'Joint current', note: 'For bills' } },
      { actor: `user:${world.users.w}`, new: { note: null } },
    ])
  })

  test('the opening date never passes a row the account holds from its opening on, nor today', async () => {
    const id = await account(10)
    await asW(`select public.add_transaction($1, $2, -500, 'Shop')`, [id, daysAgo(6)])
    // the starting balance is dated the opening day, so even one day later passes a row
    let e = await failure(settings(id, 'X', null, daysAgo(9)))
    expect([e.code, e.message]).toEqual(['22023', `this account has rows from ${daysAgo(10)}; it can open on ${daysAgo(10)} at the latest`])
    e = await failure(settings(id, 'X', null, daysAgo(-1)))
    expect(e.message).toMatch(/cannot open after today/)
    // a direct update through the column grant meets the same rule
    e = await failure(asW(`update public.accounts set opened_on = $2 where id = $1`, [id, daysAgo(3)]))
    expect([e.code, e.message]).toEqual(['23514', expect.stringMatching(/has rows from/)])
    // earlier is always possible, and back again as long as no row is passed
    expect((await settings(id, 'X', null, daysAgo(30))).opened_on).toBe(daysAgo(30))
    expect((await settings(id, 'X', null, daysAgo(10))).opened_on).toBe(daysAgo(10))
  })

  test('rows from before the opening date (a migrated account) do not stop a later date', async () => {
    const id = await account(10, 0)
    await pg(`insert into public.transactions (budget_id, account_id, date, amount, cleared, approved)
              values ($1, $2, $3, -700, 'cleared', true)`, [W.budget, id, daysAgo(200)])
    expect((await settings(id, 'Migrated', null, daysAgo(8))).opened_on).toBe(daysAgo(8))
  })

  test('a closed account keeps its date; another budget\'s account is not yours; Claude cannot', async () => {
    const id = await account(10, 0)
    await asW(`select public.close_account($1, $2)`, [id, today])
    expect((await failure(settings(id, 'Old', null, daysAgo(20)))).message).toMatch(/is closed; its opening date stays/)
    expect((await settings(id, 'Old', 'closed in October', null)).name).toBe('Old')
    expect((await failure(settings(X.current, 'Mine', null, null))).code).toBe('P0002')
    expect((await failure(settings(W.current, '   ', null, null))).message).toMatch(/needs a name/)
    for (const sql of [`select public.update_account($1, 'C', null, null)`, `select public.apply_account_held_rows($1, true)`]) {
      await expect(asClaude(db, 'claude_m1', (tx) => tx.query(sql, [W.current]))).rejects.toThrow(/permission denied/)
    }
  })
})

describe('apply_account_held_rows()', () => {
  test('moving the opening date back and re-basing imports the held rows and keeps the balance', async () => {
    const id = await account(10)
    const up = await upload(id, STATEMENT)
    expect(up).toMatchObject({ new: 1, held: 3 })
    const before = await balance(id)
    expect(before).toBe(100000 - 3000)
    expect((await held(id)).map((h) => h.date)).toEqual([daysAgo(40), daysAgo(30), daysAgo(20)])

    expect(await settings(id, 'Current', null, daysAgo(30))).toMatchObject({
      opened_on: daysAgo(30), held_ready: 2, held_ready_from: daysAgo(30), held_waiting: 1, held_waiting_from: daysAgo(40),
    })
    const r = await applyHeld(id, true)
    expect(r).toMatchObject({ applied: 2, new: 2, held: 0, sum: 48800, held_waiting: 1, held_waiting_from: daysAgo(40) })
    expect(r.rebase).toMatchObject({ from: 100000, to: 51200, date: daysAgo(30) })
    expect(await balance(id)).toBe(before)
    expect(await starting(id)).toEqual([{ amount: '51200', date: daysAgo(30), deleted: false }])
    expect((await held(id)).map((h) => h.date)).toEqual([daysAgo(40)])
    // the rows went through the pipeline: payees cleaned, imported from CSV
    const rows = await pg<{ date: string; source: string }>(
      `select date::text, import_source::text as source from public.transactions
       where account_id = $1 and kind = 'normal' and deleted_at is null order by date`, [id])
    expect(rows).toEqual([
      { date: daysAgo(30), source: 'csv' }, { date: daysAgo(20), source: 'csv' }, { date: daysAgo(5), source: 'csv' },
    ])
    // nothing left that fits: a second call imports nothing and changes nothing
    expect(await applyHeld(id, true)).toMatchObject({ applied: 0, new: 0, rebase: null })
    // the last one, then the same statement again adds nothing
    await settings(id, 'Current', null, daysAgo(40))
    expect(await applyHeld(id, true)).toMatchObject({ applied: 1, new: 1, sum: -2500, held_waiting: 0 })
    expect(await starting(id)).toEqual([{ amount: '53700', date: daysAgo(40), deleted: false }])
    expect(await upload(id, STATEMENT)).toMatchObject({ new: 0, duplicate: 4, held: 0 })
    expect(await balance(id)).toBe(before)
  })

  test('without re-basing the rows add to the balance; the starting balance stays where it was', async () => {
    const id = await account(10, 20000)
    await upload(id, STATEMENT)
    await settings(id, 'Current', null, daysAgo(45))
    expect(await applyHeld(id, false)).toMatchObject({ applied: 3, new: 3, sum: 46300, rebase: null })
    expect(await balance(id)).toBe(20000 - 3000 + 46300)
    expect(await starting(id)).toEqual([{ amount: '20000', date: daysAgo(10), deleted: false }])
  })

  test('re-basing takes out only the rows dated before the starting balance; the others add to the balance', async () => {
    const redate = (id: string, days: number) =>
      pg(`update public.transactions set date = $2 where account_id = $1 and kind = 'starting_balance'`, [id, daysAgo(days)])
    // a starting balance from long before the statement counted none of it
    const old = await account(10)
    await redate(old, 100)
    await upload(old, STATEMENT)
    const oldBefore = await balance(old)
    await settings(old, 'Old start', null, daysAgo(45))
    expect(await applyHeld(old, true)).toMatchObject({ applied: 3, new: 3, sum: 46300, rebase: null })
    expect(await starting(old)).toEqual([{ amount: '100000', date: daysAgo(100), deleted: false }])
    expect(await balance(old)).toBe(oldBefore + 46300)

    // one between the rows counted the two before it only
    const mid = await account(10)
    await redate(mid, 25)
    await upload(mid, STATEMENT)
    const midBefore = await balance(mid)
    await settings(mid, 'Mid start', null, daysAgo(45))
    const r = await applyHeld(mid, true)
    expect(r).toMatchObject({ applied: 3, new: 3, sum: 46300 })
    expect(r.rebase).toMatchObject({ from: 100000, to: 103700, date: daysAgo(45), rows: 2 })
    expect(await balance(mid)).toBe(midBefore + 50000)
  })

  test('re-basing an account opened at zero writes a starting balance; one that comes to zero goes', async () => {
    const zero = await account(10, 0)
    await upload(zero, [{ days: 20, amount: -1500, payee: 'SHOP A' }])
    await settings(zero, 'Zero', null, daysAgo(20))
    const r = await applyHeld(zero, true)
    expect(r.rebase).toMatchObject({ from: 0, to: 1500, date: daysAgo(20) })
    expect(await starting(zero)).toEqual([{ amount: '1500', date: daysAgo(20), deleted: false }])
    expect(await balance(zero)).toBe(0)

    const even = await account(10, 1500)
    await upload(even, [{ days: 15, amount: 1500, payee: 'REFUND B' }])
    await settings(even, 'Even', null, daysAgo(15))
    expect((await applyHeld(even, true)).rebase).toMatchObject({ from: 1500, to: 0 })
    expect(await starting(even)).toEqual([{ amount: '0', date: daysAgo(15), deleted: true }])
    expect(await balance(even)).toBe(1500)
  })

  test('another budget\'s account, a closed one, and a missing choice are refused', async () => {
    expect((await failure(applyHeld(X.current, true))).code).toBe('P0002')
    expect((await failure(asW(`select public.apply_account_held_rows($1, null)`, [W.current]))).code).toBe('22004')
    const id = await account(5, 0)
    await asW(`select public.close_account($1, $2)`, [id, today])
    expect((await failure(applyHeld(id, false))).message).toMatch(/is closed/)
  })
})
