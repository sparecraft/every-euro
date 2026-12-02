// scripts/migrate-ynab against PGlite with every migration (docs/bank-sync.md §11,
// data-model.md §7, budget-rules.md §16): the synthetic export into a staging budget, the
// parity report clean on it and failing on the inconsistent copy, reloads, the refusals, the
// milliunit abort, the cutover into the bootstrap's budget, and a CSV upload after migration
// claiming a migrated row instead of duplicating it. Everything here is invented.
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { asUser, freshDb } from '../../engine/tests/harness.ts'
import { CutoverBlocked, deleteStaging, load, usdCutover } from '../../scripts/migrate-ynab/load.ts'
import { uuidV5 } from '../../scripts/migrate-ynab/mapping.ts'
import { formatReport, parity } from '../../scripts/migrate-ynab/report.ts'
import { MigrationError } from '../../scripts/migrate-ynab/ynab.ts'
import { BAD, fixture, pgliteDb, realBudget, rows, users, Y } from './helpers.ts'

let db: PGlite
let w: string
let s: string
let staging: string
const ours = (kind: string, ynab: string) => uuidV5(staging, `ynab:${kind}:${ynab}`)
const failure = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    return e as Error
  }
  throw new Error('expected a failure')
}

beforeAll(async () => {
  db = await freshDb()
  ;({ w, s } = await users(db))
  await realBudget(db, 'Alice', [w])
  const r = await load(pgliteDb(db), fixture(), { budgetName: 'Alice', staging: true })
  staging = r.budgetId
})

describe('load into a staging budget', () => {
  test('a staging budget named like the real one, seen by the real one’s members only', async () => {
    expect(await rows(db, `select name, is_staging, currency, first_month::text from public.budgets where id = $1`, [staging]))
      .toEqual([{ name: 'Alice', is_staging: true, currency: 'EUR', first_month: '2026-06-01' }])
    expect(await rows(db, `select user_id from public.budget_members where budget_id = $1`, [staging])).toEqual([{ user_id: w }])
  })

  test('every mapped row is there: accounts, groups, categories, payees, rows, lines, transfers, assignments, targets', async () => {
    const [counts] = await rows<Record<string, number>>(db, `
      select (select count(*) from public.accounts where budget_id = $1)::int as accounts,
             (select count(*) from public.accounts where budget_id = $1 and closed_at is not null)::int as closed,
             (select count(*) from public.category_groups where budget_id = $1)::int as groups,
             (select count(*) from public.categories where budget_id = $1)::int as categories,
             (select count(*) from public.categories where budget_id = $1 and hidden)::int as hidden,
             (select count(*) from public.payees where budget_id = $1)::int as payees,
             (select count(*) from public.transactions where budget_id = $1)::int as transactions,
             (select count(*) from public.transactions where budget_id = $1 and import_source = 'ynab' and source_id like 'ynab:%')::int as ynab,
             (select count(*) from public.transaction_lines where budget_id = $1)::int as lines,
             (select count(*) from public.transfers where budget_id = $1)::int as transfers,
             (select count(*) from public.assignments where budget_id = $1)::int as assignments,
             (select count(*) from public.targets where budget_id = $1)::int as targets`, [staging])
    expect(counts).toEqual({ accounts: 6, closed: 1, groups: 4, categories: 12, hidden: 2, payees: 11, transactions: 21, ynab: 21,
      lines: 4, transfers: 4, assignments: 18, targets: 3 })
  })

  test('kinds, the loan adjustment and the Uncategorized row', async () => {
    expect(await rows(db, `
      select a.name, t.kind::text, t.amount::int, t.category_id is null as uncategorised, t.date::text
      from public.transactions t join public.accounts a on a.id = t.account_id
      where t.budget_id = $1 and (t.kind <> 'normal' or t.source_id = $2) order by a.sort_order, t.date, t.amount`,
      [staging, `ynab:${Y.txn(12)}`])).toEqual([
      { name: 'Current', kind: 'starting_balance', amount: 200000, uncategorised: false, date: '2027-01-01' },
      { name: 'Current', kind: 'normal', amount: -2500, uncategorised: true, date: '2027-02-15' },
      { name: 'Current', kind: 'reconciliation_adjustment', amount: -400, uncategorised: false, date: '2027-02-28' },
      { name: 'Savings', kind: 'starting_balance', amount: 300000, uncategorised: false, date: '2026-06-01' },
      { name: 'Brokerage', kind: 'starting_balance', amount: 500000, uncategorised: true, date: '2027-01-01' },
      { name: 'Mortgage', kind: 'starting_balance', amount: -15000000, uncategorised: true, date: '2027-01-01' },
      { name: 'Mortgage', kind: 'balance_adjustment', amount: -15000, uncategorised: true, date: '2027-02-28' },
    ])
  })

  test('bulk load: no per-row audit, one bulk row', async () => {
    expect(await rows(db, `select action, table_name, actor, new ->> 'job' as job, new -> 'counts' ->> 'transactions' as n
                           from public.audit_log where budget_id = $1`, [staging]))
      .toEqual([{ action: 'bulk', table_name: 'budgets', actor: 'db:postgres', job: 'migrate-ynab', n: '20' }])
  })

  test('the member sees the rules’ numbers through the app’s engine functions (Fixture A and the examples)', async () => {
    const months = await asUser(db, w, async (tx) => (await tx.query<{ month: string; rta: number; l: number }>(
      `select month::text, rta::int, l::int from public.budget_months($1, '2026-12-01', '2027-03-01', '2027-02-28')`, [staging])).rows)
    expect(months).toEqual([
      { month: '2026-12-01', rta: 0, l: 220000 }, { month: '2027-01-01', rta: 0, l: 165000 },
      { month: '2027-02-01', rta: 129600, l: 129600 }, { month: '2027-03-01', rta: 124100, l: 124100 }])
    const [ci] = await asUser(db, w, async (tx) => (await tx.query<Record<string, unknown>>(
      `select needed::int, underfunded::int, progress, funded::int, months_left from public.category_months($1, '2027-02-01', '2027-02-01', '2027-02-28')
       where category_id = $2`, [staging, ours('category', Y.carInsurance)])).rows)
    expect(ci).toEqual({ needed: 12000, underfunded: 0, progress: 68, funded: 90000, months_left: 5 }) // Example 37
  })

  test('the parity report is clean on the synthetic export', async () => {
    const p = await db.transaction((tx) => parity({ query: (q, v) => tx.query(q, v) as never }, staging, fixture()))
    expect(p.diffs).toEqual([])
    expect(p.compared).toEqual({ months: 10, categories: 10, accounts: 6, targets: 3 })
    expect(formatReport(p, 'h')[1]).toBe('PASSED: no differences; 10 months, 10 categories, 6 accounts, 3 targets compared.')
  })

  test('the parity report fails on the inconsistent copy and prints the three differences only', async () => {
    const p = await db.transaction((tx) => parity({ query: (q, v) => tx.query(q, v) as never }, staging, fixture(BAD)))
    expect(p.diffs).toEqual([
      { checks: [7], month: '2027-01-01', subject: 'Car Insurance', field: 'goal_under_funded', ours: 16670, ynab: 21667 },
      { checks: [1], month: '2027-02-01', subject: null, field: 'to_be_budgeted', ours: 1296000, ynab: 1306000 },
      { checks: [2], month: '2027-02-01', subject: 'Groceries', field: 'balance', ours: 509500, ynab: 519500 },
    ])
    expect(formatReport(p, 'h').slice(1, 6)).toEqual([
      'check  month    category / account  field                  ours      YNAB',
      '7      2027-01  Car Insurance       goal_under_funded     16.67    21.667',
      '1      2027-02                      to_be_budgeted     1,296.00  1,306.00',
      '2      2027-02  Groceries           balance              509.50    519.50',
      'FAILED: 3 differences (checks 1, 2, 7); 10 months, 10 categories, 6 accounts, 3 targets compared.',
    ])
  })

  test('a balance target is compared on goal_overall_left: YNAB’s funded field may still count money spent', async () => {
    const f = fixture()
    const vacation = (month: string) => f.plan.months.find((m) => m.month === month)!.categories.find((c) => c.name === 'Vacation')!
    const check = () => db.transaction((tx) => parity({ query: (q, v) => tx.query(q, v) as never }, staging, f))
    vacation('2027-02-01').goal_overall_funded = 1250000 // as if 50.00 had been spent: YNAB keeps it in funded
    expect((await check()).diffs).toEqual([])
    vacation('2027-02-01').goal_overall_left = 1750000
    expect((await check()).diffs).toEqual([
      { checks: [7], month: '2027-02-01', subject: 'Vacation', field: 'goal_overall_left', ours: 1800000, ynab: 1750000 },
    ])
  })
})

describe('reload, refusals and aborts', () => {
  test('reloading a staging budget deletes it first: same id, nothing doubled, edits made since are gone', async () => {
    await db.query(`insert into public.transactions (budget_id, account_id, date, amount, amount_budget, import_source)
                    values ($1, $2, '2027-02-20', -100, -100, 'manual')`, [staging, ours('account', Y.current)])
    const again = await load(pgliteDb(db), fixture(), { budgetName: 'Alice', staging: true })
    expect(again).toMatchObject({ budgetId: staging, replaced: true })
    expect(again.parity.diffs).toEqual([])
    expect(await rows(db, `select count(*)::int as n, count(*) filter (where import_source = 'manual')::int as manual
                           from public.transactions where budget_id = $1`, [staging])).toEqual([{ n: 21, manual: 0 }])
    expect(await rows(db, `select count(*)::int as n from public.budgets where name = 'Alice' and is_staging`)).toEqual([{ n: 1 }])
    expect(await rows(db, `select count(*)::int as n from public.audit_log where budget_id = $1 and action = 'bulk'`, [staging]))
      .toEqual([{ n: 2 }])
  })

  test.each(['csv', 'enable_banking'])('a staging budget holding %s rows is not reloaded', async (source) => {
    const before = await rows(db, `select count(*)::int as n from public.transactions where budget_id = $1`, [staging])
    await db.transaction(async (tx) => {
      await tx.query(`insert into public.transactions (budget_id, account_id, date, amount, amount_budget, import_source, source_id)
                      values ($1, $2, '2027-02-20', -100, -100, $3, 'x:1')`, [staging, ours('account', Y.cash), source])
    })
    const e = await failure(load(pgliteDb(db), fixture(), { budgetName: 'Alice', staging: true }))
    expect(e).toBeInstanceOf(MigrationError)
    expect(e.message).toMatch(new RegExp(`refusing to reload staging budget "Alice" \\(${staging}\\): it holds ${source} rows`))
    await db.query(`delete from public.transactions where budget_id = $1 and source_id = 'x:1'`, [staging])
    expect(await rows(db, `select count(*)::int as n from public.transactions where budget_id = $1`, [staging])).toEqual(before)
  })

  test('milliunits that are not whole cents abort the load and leave everything as it was', async () => {
    const odd = fixture()
    odd.plan.transactions.find((t) => t.id === Y.txn(3))!.amount = -45505
    const e = await failure(load(pgliteDb(db), odd, { budgetName: 'Odd', staging: true }))
    expect(e.message).toMatch(new RegExp(`transaction ${Y.txn(3)} amount is -45505 milliunits, not a whole number of cents; nothing was loaded`))
    expect(await rows(db, `select count(*)::int as n from public.budgets where name = 'Odd'`)).toEqual([{ n: 0 }])
  })

  test('the load runs as postgres only', async () => {
    const e = await failure(pgliteDb(db).transaction(async (q) => {
      await q.query(`set local role authenticated`)
      return load({ transaction: (fn) => fn(q), close: async () => {} }, fixture(), { budgetName: 'X', staging: true })
    }))
    expect(e.message).toBe("the load runs as postgres (the session pooler's postgres user), not authenticated")
  })
})

describe('the cutover load into the bootstrap’s budget', () => {
  test('a clean report commits; a second cutover into the same budget is refused', async () => {
    const real = await realBudget(db, 'Household', [w, s])
    const r = await load(pgliteDb(db), fixture(), { budgetName: 'Household', staging: false })
    expect(r).toMatchObject({ budgetId: real.budget, staging: false })
    expect(r.parity.diffs).toEqual([])
    const [row] = await rows<{ category_id: string }>(db,
      `select category_id from public.transactions where budget_id = $1 and source_id = $2`, [real.budget, `ynab:${Y.txn(1)}`])
    expect(row!.category_id).toBe(real.inflow) // the bootstrap's Inflow, not a new one
    const e = await failure(load(pgliteDb(db), fixture(), { budgetName: 'Household', staging: false }))
    expect(e.message).toMatch(/refusing the cutover: budget "Household" already has accounts, transactions/)
  })

  test('the USD account: opened, the migrated balance moved by one transfer priced from the EUR side, the old one closed', async () => {
    const [hh] = await rows<{ id: string }>(db, `select id from public.budgets where name = 'Household' and not is_staging`)
    const before = await asUser(db, w, async (tx) => (await tx.query(
      `select month::text, rta::int from public.budget_months($1, '2027-02-01', '2027-03-01', '2027-02-28')`, [hh!.id])).rows)
    const r = await usdCutover(pgliteDb(db), { budgetId: hh!.id, account: 'Cash', usd: 7560, today: '2027-02-28' })
    expect(r).toMatchObject({ movedEur: 7000, arrivedUsd: 7560 })
    const balances = await asUser(db, w, async (tx) => (await tx.query(
      `select account_name, currency::text, closed, balance_native::int, balance_budget::int
       from public.account_balances($1, '2027-02-28') where account_name like 'Cash%' order by account_name`, [hh!.id])).rows)
    expect(balances).toEqual([
      { account_name: 'Cash', currency: 'EUR', closed: true, balance_native: 0, balance_budget: 0 },
      { account_name: 'Cash USD', currency: 'USD', closed: false, balance_native: 7560, balance_budget: 7000 }])
    expect(await rows(db, `select fx_rate_micro::int as rate from public.transactions where account_id = $1`, [r.newAccountId]))
      .toEqual([{ rate: 1080000 }])
    const after = await asUser(db, w, async (tx) => (await tx.query(
      `select month::text, rta::int from public.budget_months($1, '2027-02-01', '2027-03-01', '2027-02-28')`, [hh!.id])).rows)
    expect(after).toEqual(before) // a transfer between two on-budget accounts moves no budget number
    const again = await failure(usdCutover(pgliteDb(db), { budgetId: hh!.id, account: 'Cash', usd: 1, today: '2027-02-28' }))
    expect(again.message).toMatch(/must be an open EUR account/)
  })

  test('tracking: the USD account is off-budget and an on-budget balance leaves the budget through a category', async () => {
    const [hh] = await rows<{ id: string }>(db, `select id from public.budgets where name = 'Household' and not is_staging`)
    const [cat] = await rows<{ id: string; name: string }>(db,
      `select id, name from public.categories where budget_id = $1 and not is_inflow and deleted_at is null order by name limit 1`, [hh!.id])
    const [bal] = await rows<{ eur: number }>(db,
      `select coalesce(sum(t.amount), 0)::int as eur from public.transactions t join public.accounts a on a.id = t.account_id
       where a.budget_id = $1 and a.name = 'Current' and t.deleted_at is null`, [hh!.id])
    const eur = bal!.eur
    expect(eur).toBeGreaterThan(0)
    const usd = Math.round(eur * 1.08)
    const noCategory = await failure(usdCutover(pgliteDb(db), { budgetId: hh!.id, account: 'Current', usd, today: '2027-02-28', tracking: true }))
    expect(noCategory.message).toMatch(/outflow from the budget .* --category/)
    const stray = await failure(usdCutover(pgliteDb(db), { budgetId: hh!.id, account: 'Current', usd, today: '2027-02-28', category: cat!.name }))
    expect(stray.message).toMatch(/--category applies only/)
    const r = await usdCutover(pgliteDb(db), { budgetId: hh!.id, account: 'Current', usd, today: '2027-02-28', tracking: true, category: cat!.name })
    expect(r).toMatchObject({ movedEur: eur, arrivedUsd: usd, onBudget: false, categoryId: cat!.id })
    const sides = await rows<{ account_id: string; category_id: string | null; amount: number; amount_budget: number }>(db,
      `select account_id, category_id, amount::int, amount_budget::int from public.transactions where transfer_id = $1 order by amount`, [r.transferId])
    expect(sides).toEqual([
      { account_id: r.oldAccountId, category_id: cat!.id, amount: -eur, amount_budget: -eur },
      { account_id: r.newAccountId, category_id: null, amount: usd, amount_budget: eur }])
    const balances = await asUser(db, w, async (tx) => (await tx.query(
      `select account_name, on_budget, closed, balance_native::int, balance_budget::int
       from public.account_balances($1, '2027-02-28') where account_name like 'Current%' order by account_name`, [hh!.id])).rows)
    expect(balances).toEqual([
      { account_name: 'Current', on_budget: true, closed: true, balance_native: 0, balance_budget: 0 },
      { account_name: 'Current USD', on_budget: false, closed: false, balance_native: usd, balance_budget: eur }])
    // the euros left the budget as that category's activity (rules §8): an outflow, not a transfer
    const [line] = await asUser(db, w, async (tx) => (await tx.query(
      `select activity::int from public.category_months($1, '2027-02-01', '2027-03-01', '2027-02-28') where category_id = $2 and month = '2027-02-01'`,
      [hh!.id, cat!.id])).rows as { activity: number }[])
    expect(line!.activity).toBeLessThanOrEqual(-eur)
  })

  test('a cutover whose report is not clean is rolled back', async () => {
    const real = await realBudget(db, 'Bob', [s])
    const e = await failure(load(pgliteDb(db), fixture(BAD), { budgetName: 'Bob', staging: false }))
    expect(e).toBeInstanceOf(CutoverBlocked)
    expect((e as CutoverBlocked).parity.diffs).toHaveLength(3)
    expect(await rows(db, `select count(*)::int as n from public.accounts where budget_id = $1`, [real.budget])).toEqual([{ n: 0 }])
  })

  test('the cutover needs the real budget to exist once', async () => {
    const e = await failure(load(pgliteDb(db), fixture(), { budgetName: 'Nobody', staging: false }))
    expect(e.message).toMatch(/must exist once .*found 0/)
  })

  test('an unused budget with starter categories accepts the cutover cleanly, replacing the untouched starter groups', async () => {
    const starter = await realBudget(db, 'StarterToYnab', [w])
    const [g] = await rows<{ id: string }>(
      db,
      `insert into public.category_groups (budget_id, name, sort_order) values ($1, 'Monthly Bills', 0) returning id`,
      [starter.budget],
    )
    await db.query(`insert into public.categories (budget_id, group_id, name, sort_order) values ($1, $2, 'Rent or Mortgage', 0)`,
      [starter.budget, g!.id])
    const r = await load(pgliteDb(db), fixture(), { budgetName: 'StarterToYnab', staging: false })
    expect(r.parity.diffs).toEqual([])
    expect(await rows(db, `select count(*)::int as n from public.category_groups where budget_id = $1 and name = 'Monthly Bills'`,
      [starter.budget])).toEqual([{ n: 0 }])
  })
})

describe('delete-staging', () => {
  test('deletes a staging budget and everything in it; never a real budget', async () => {
    const r = await load(pgliteDb(db), fixture(), { budgetName: 'Throwaway', staging: true })
    expect(await deleteStaging(pgliteDb(db), r.budgetId)).toEqual({ name: 'Throwaway' })
    expect(await rows(db, `select (select count(*) from public.budgets where id = $1)::int as b,
                                  (select count(*) from public.transactions where budget_id = $1)::int as t,
                                  (select count(*) from public.categories where budget_id = $1)::int as c`, [r.budgetId]))
      .toEqual([{ b: 0, t: 0, c: 0 }])
    const [real] = await rows<{ id: string }>(db, `select id from public.budgets where name = 'Alice' and not is_staging`)
    const e = await failure(deleteStaging(pgliteDb(db), real!.id))
    expect(e.message).toMatch(/is a real budget; only staging budgets are deleted here/)
  })
})

describe('after the migration: a CSV upload claims migrated rows (bank-sync.md §4 step 3)', () => {
  test('a booked CSV row matching a ynab row converts it; one with no twin before the cutover is held', async () => {
    const current = ours('account', Y.current)
    const spec = {
      account_id: current, file_name: 'current.csv', today: '2027-03-02',
      rows: [
        { line: 2, date: '2027-02-15', amount: -2500, payee_raw: 'UNKNOWN MERCHANT 4411', status: 'booked' },
        { line: 3, date: '2027-02-20', amount: -1234, payee_raw: 'NEWSAGENT', status: 'booked' },
        { line: 4, date: '2027-03-01', amount: -500, payee_raw: 'BAKERY', status: 'booked' },
      ],
    }
    const [{ r }] = await asUser(db, w, async (tx) => (await tx.query<{ r: Record<string, unknown> }>(
      `select public.import_rows(gen_random_uuid(), $1::jsonb, true) as r`, [JSON.stringify(spec)])).rows)
    expect(r).toMatchObject({ rows: 3, new: 1, matched: 1, duplicate: 0, held: 1,
      held_rows: [expect.objectContaining({ line: 3, reason: 'before_opening' })] })
    const [claimed] = await rows<Record<string, unknown>>(db, `
      select source_id, import_source::text, bank_status::text, cleared::text, date::text, source_ref ? 'csv_id' as has_csv_id
      from public.transactions where account_id = $1 and source_id = $2`, [current, `ynab:${Y.txn(12)}`])
    expect(claimed).toEqual({ source_id: `ynab:${Y.txn(12)}`, import_source: 'ynab', bank_status: 'booked', cleared: 'reconciled',
      date: '2027-02-15', has_csv_id: true })
    // the same file again changes nothing
    const [{ r: again }] = await asUser(db, w, async (tx) => (await tx.query<{ r: Record<string, unknown> }>(
      `select public.import_rows(gen_random_uuid(), $1::jsonb, true) as r`, [JSON.stringify(spec)])).rows)
    expect(again).toMatchObject({ new: 0, matched: 0, duplicate: 2, held: 1 })
    // the export date stays the line after the opening date moves back (bank-sync.md §4 "The cutover stays the line")
    expect(await rows(db, `select opened_on::text, cutover_on::text from public.accounts where id = $1`, [current]))
      .toEqual([{ opened_on: '2027-02-28', cutover_on: '2027-02-28' }])
    await asUser(db, w, (tx) => tx.query(
      `select public.update_account($1, (select name from public.accounts where id = $1), null, '2026-06-01')`, [current]))
    const [{ r: moved }] = await asUser(db, w, async (tx) => (await tx.query<{ r: Record<string, unknown> }>(
      `select public.import_rows(gen_random_uuid(), $1::jsonb, true) as r`, [JSON.stringify(spec)])).rows)
    expect(moved).toMatchObject({ new: 0, held: 1 })
    const [{ r: applied }] = await asUser(db, w, async (tx) => (await tx.query<{ r: Record<string, unknown> }>(
      `select public.apply_account_held_rows($1, true) as r`, [current])).rows)
    expect(applied).toMatchObject({ applied: 0, new: 0, rebase: null, held_review: 1 })
  })
})
