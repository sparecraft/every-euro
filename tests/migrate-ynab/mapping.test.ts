// The pure half of scripts/migrate-ynab: YNAB plan → our rows (docs/data-model.md §7), goals →
// targets (budget-rules.md §13 table), milliunits → cents, and the §16 comparison itself on
// hand-made numbers. No database.
import { describe, expect, test } from 'vitest'
import { cents, mapGoal, mapPlan, uuidV5 } from '../../scripts/migrate-ynab/mapping.ts'
import { compare, formatReport, money, type OurNumbers } from '../../scripts/migrate-ynab/report.ts'
import { MigrationError, type YnabCategory } from '../../scripts/migrate-ynab/ynab.ts'
import { fixture, Y } from './helpers.ts'

const BUDGET = '11111111-2222-4333-8444-555555555555'
const INFLOW = '99999999-2222-4333-8444-555555555555'

describe('ids and amounts', () => {
  test('uuidV5 is RFC 4122 version 5 (the RFC example: www.example.com in the DNS namespace)', () => {
    expect(uuidV5('6ba7b810-9dad-11d1-80b4-00c04fd430c8', 'www.example.com')).toBe('2ed6657d-e927-568b-95e1-2665a8aea6a2')
  })

  test('milliunits become cents only when they divide by 10 (rules §16 check 4)', () => {
    expect(cents(-45500, 'x')).toBe(-4550)
    expect(cents(0, 'x')).toBe(0)
    expect(() => cents(-45505, 'transaction t1 amount')).toThrow(/transaction t1 amount is -45505 milliunits, not a whole number of cents/)
    expect(() => cents(1.5, 'x')).toThrow(MigrationError)
  })

  test('money() prints euros, three decimals when YNAB is not on whole cents', () => {
    expect(money(1296000)).toBe('1,296.00')
    expect(money(-25000)).toBe('-25.00')
    expect(money(8333)).toBe('8.333')
    expect(money(null)).toBe('—')
  })
})

describe('mapGoal (budget-rules.md §13 table)', () => {
  const goal = (g: Partial<YnabCategory>): YnabCategory => ({
    id: 'c', category_group_id: 'g', name: 'Goal', hidden: false, budgeted: 0, activity: 0, balance: 0, deleted: false,
    goal_target: 120000, goal_creation_month: '2027-01-01', goal_cadence_frequency: 1, ...g,
  })
  const map = (g: Partial<YnabCategory>) => mapGoal(goal(g), 'ours', '2026-01-01')
  const base = { category_id: 'ours', amount: 12000, weekday: null, due_month: null, repeat: null, created_month: '2027-01-01' }

  test('no goal, no target', () => {
    expect(map({ goal_type: null })).toEqual({ target: null, fixup: null })
  })
  test('NEED monthly: set aside (needs whole amount) or refill', () => {
    expect(map({ goal_type: 'NEED', goal_cadence: 1, goal_needs_whole_amount: true }).target)
      .toEqual({ ...base, type: 'spending_monthly', mode: 'set_aside' })
    expect(map({ goal_type: 'NEED', goal_cadence: 1, goal_needs_whole_amount: false }).target)
      .toEqual({ ...base, type: 'spending_monthly', mode: 'refill' })
  })
  test('NEED with goal_needs_whole_amount null (goals older than the choice) is refill, as YNAB computes it', () => {
    expect(map({ goal_type: 'NEED', goal_cadence: 1, goal_needs_whole_amount: null }).target)
      .toEqual({ ...base, type: 'spending_monthly', mode: 'refill' })
    expect(map({ goal_type: 'NEED', goal_cadence: 0, goal_target_month: '2027-09-01' }).target?.mode).toBe('refill')
  })
  test('MF and DEBT are monthly set-aside', () => {
    expect(map({ goal_type: 'MF' }).target).toEqual({ ...base, type: 'spending_monthly', mode: 'set_aside' })
    expect(map({ goal_type: 'DEBT' }).target).toEqual({ ...base, type: 'spending_monthly', mode: 'set_aside' })
  })
  test('NEED weekly: goal_day 0 (Sunday) is ISO 7, 5 is Friday', () => {
    expect(map({ goal_type: 'NEED', goal_cadence: 2, goal_day: 0, goal_needs_whole_amount: false }).target)
      .toEqual({ ...base, type: 'spending_weekly', mode: 'refill', weekday: 7 })
    expect(map({ goal_type: 'NEED', goal_cadence: 2, goal_day: 5 }).target?.weekday).toBe(5)
    expect(map({ goal_type: 'NEED', goal_cadence: 2, goal_day: null }).fixup).toMatch(/without a weekday/)
  })
  test('NEED yearly (cadence 13) and once (cadence 0) by date: the due month of goal_target_date', () => {
    expect(map({ goal_type: 'NEED', goal_cadence: 13, goal_target_date: '2027-06-30', goal_needs_whole_amount: false }).target)
      .toEqual({ ...base, type: 'spending_by_date', mode: 'refill', due_month: '2027-06-01', repeat: 'yearly' })
    expect(map({ goal_type: 'NEED', goal_cadence: 0, goal_target_month: '2027-09-01', goal_needs_whole_amount: true }).target)
      .toEqual({ ...base, type: 'spending_by_date', mode: 'set_aside', due_month: '2027-09-01', repeat: 'once' })
    expect(map({ goal_type: 'NEED', goal_cadence: 13 }).fixup).toMatch(/yearly without a target date/)
  })
  test('TB is balance; TBD is balance by date', () => {
    expect(map({ goal_type: 'TB' }).target).toEqual({ ...base, type: 'balance', mode: null })
    expect(map({ goal_type: 'TBD', goal_target_date: '2027-07-15' }).target)
      .toEqual({ ...base, type: 'balance_by_date', mode: null, due_month: '2027-07-01' })
    expect(map({ goal_type: 'TBD' }).fixup).toMatch(/without a target date/)
  })
  test('unsupported cadences and frequencies go to the fix-up list with no target', () => {
    expect(map({ goal_type: 'NEED', goal_cadence: 3 })).toEqual({ target: null, fixup: expect.stringMatching(/every 2 months \(goal_cadence 3\)/) })
    expect(map({ goal_type: 'NEED', goal_cadence: 14 }).fixup).toMatch(/every 2 years/)
    expect(map({ goal_type: 'NEED', goal_cadence: 1, goal_cadence_frequency: 2 })).toEqual({
      target: null, fixup: 'NEED every 2 months (goal_cadence 1, frequency 2) is not supported' })
    expect(map({ goal_type: 'NEED', goal_cadence: 13, goal_cadence_frequency: 2, goal_target_date: '2027-06-01' }).fixup)
      .toMatch(/every 2 years/)
    expect(map({ goal_type: 'NEED', goal_cadence: null }).fixup).toMatch(/without a goal_cadence/)
  })
  test('a snoozed goal is migrated without the snooze and listed', () => {
    const r = map({ goal_type: 'TB', goal_snoozed_at: '2027-02-01T00:00:00Z' })
    expect(r.target?.type).toBe('balance')
    expect(r.fixup).toMatch(/snoozed/)
  })
  test('a target amount that is not whole cents needs a hand; a missing creation month falls back to the first month', () => {
    expect(map({ goal_type: 'TB', goal_target: 1005 }).fixup).toMatch(/not a whole, non-negative number of cents/)
    expect(map({ goal_type: 'TB', goal_creation_month: null }).target?.created_month).toBe('2026-01-01')
  })
})

describe('mapPlan on the synthetic export', () => {
  const m = mapPlan(fixture(), BUDGET, INFLOW)
  const id = (kind: string, ynab: string) => uuidV5(BUDGET, `ynab:${kind}:${ynab}`)
  const txn = (n: number) => m.transactions.find((t) => t.source_id === `ynab:${Y.txn(n)}`)!

  test('internal groups are skipped; Inflow and Uncategorized are system buckets; the deleted group and category come back hidden', () => {
    expect(m.groups.map((g) => [g.name, g.hidden])).toEqual([['Bills', false], ['Everyday', false], ['Goals', false], ['Old Stuff', true]])
    expect(m.categories.map((c) => c.name)).toEqual(['Rent', 'Housing', 'Car Insurance', 'Household Plan', 'Groceries', 'Eating Out',
      'Fun', 'Food Delivery', 'Investing', 'Vacation', 'Old Gym'])
    expect(m.categories.filter((c) => c.hidden).map((c) => c.name)).toEqual(['Fun', 'Old Gym'])
    expect(m.categories.find((c) => c.name === 'Old Gym')!.group_id).toBe(id('group', 'b0000000-0000-4000-8000-000000000005'))
  })

  test('accounts: type → kind, on- or off-budget as in YNAB, opened on the export date (the cutover)', () => {
    expect(m.accounts.map((a) => [a.name, a.kind, a.on_budget, a.opened_on, a.closed])).toEqual([
      ['Current', 'checking', true, '2027-02-28', false], ['Savings', 'savings', true, '2027-02-28', false],
      ['Cash', 'cash', true, '2027-02-28', false], ['Brokerage', 'investment', false, '2027-02-28', false],
      ['Mortgage', 'loan', false, '2027-02-28', false], ['Old Savings', 'savings', true, '2027-02-28', true]])
  })

  test('payees are merged by name and transfer payees dropped', () => {
    expect(m.payees.map((p) => p.name).sort()).toEqual(['Coffee Shop', 'Dunnes', 'Landlord', 'Manual Balance Adjustment', 'Market',
      'Reconciliation Balance Adjustment', 'Restaurant', 'Salary', 'Starting Balance', 'SuperValu', 'Unknown Merchant'])
  })

  test('rows: source ids, kinds, categories, cleared and approved; the deleted row is skipped', () => {
    expect(m.transactions).toHaveLength(20)
    expect(m.transactions.some((t) => t.source_id === `ynab:${Y.txn(21)}`)).toBe(false)
    expect(txn(1)).toMatchObject({ kind: 'starting_balance', category_id: INFLOW, amount: 200000, cleared: 'reconciled' })
    expect(txn(13)).toMatchObject({ kind: 'reconciliation_adjustment', category_id: INFLOW, amount: -400 })
    expect(txn(17)).toMatchObject({ kind: 'starting_balance', category_id: null, amount: 500000 })
    expect(txn(12)).toMatchObject({ category_id: null, approved: false, amount: -2500 })
    expect(txn(11)).toMatchObject({ category_id: id('category', Y.fun), cleared: 'uncleared', approved: false })
    expect(txn(5).source_ref).toEqual({ import_id: 'YNAB:2100000:2027-02-01:1' })
    expect(txn(4).source_ref).toEqual({ flag: 'red' })
    expect(txn(3).memo).toBe('Weekly shop')
  })

  test('transfers: one row per pair; on-budget pairs carry no category; to off-budget the on-budget side keeps it', () => {
    expect(m.transfers.map((t) => t.date).sort()).toEqual(['2027-02-01', '2027-02-03', '2027-02-05', '2027-02-09'])
    expect(txn(7).transfer_id).toBe(txn(15).transfer_id)
    expect([txn(7).category_id, txn(15).category_id, txn(7).payee_id]).toEqual([null, null, null])
    expect(txn(8)).toMatchObject({ transfer_id: txn(18).transfer_id, category_id: id('category', 'c0000000-0000-4000-8000-000000000007') })
    expect(txn(18).category_id).toBeNull()
    expect(txn(6).transfer_id).toBe(txn(20).transfer_id)
  })

  test('splits: the parent carries nothing; a transfer line pairs with the other account’s row', () => {
    expect(txn(9)).toMatchObject({ is_split: true, category_id: null, transfer_id: null })
    const lines = m.lines.filter((l) => l.transaction_id === txn(10).id)
    expect(lines.map((l) => [l.amount, l.category_id, l.transfer_id])).toEqual([
      [-3000, id('category', 'c0000000-0000-4000-8000-000000000005'), null], [-7000, null, txn(16).transfer_id]])
    expect(txn(16).transfer_id).not.toBeNull()
  })

  test('assignments are every non-zero budgeted; targets follow §13; Food Delivery (every 2 months) is a fix-up', () => {
    expect(m.assignments).toHaveLength(18)
    expect(m.assignments.filter((a) => a.category_id === id('category', Y.carInsurance))
      .map((a) => [a.month, a.amount]).sort(([x], [y]) => String(x).localeCompare(String(y)))).toEqual([
      ['2026-06-01', 20000], ['2026-07-01', 10000], ['2026-08-01', 10000], ['2026-09-01', 10000], ['2026-10-01', 10000],
      ['2026-11-01', 10000], ['2026-12-01', 10000], ['2027-01-01', 10000], ['2027-02-01', 12000]])
    expect(m.targets.map((t) => [t.type, t.amount, t.mode, t.due_month, t.repeat, t.created_month])).toEqual([
      ['spending_by_date', 150000, 'refill', '2027-06-01', 'yearly', '2026-07-01'],
      ['spending_monthly', 30000, 'set_aside', null, null, '2027-01-01'],
      ['balance', 300000, null, null, null, '2027-01-01']])
    expect(m.fixups).toEqual([{ category: 'Food Delivery', ynab_id: 'c0000000-0000-4000-8000-000000000010',
      reason: 'NEED every 2 months (goal_cadence 1, frequency 2) is not supported', migrated: false }])
  })

  test('the loan account gets one balance_adjustment for the interest YNAB applied (rules §16 check 6)', () => {
    expect(m.adjustments).toEqual([expect.objectContaining({
      account_id: id('account', Y.mortgage), date: '2027-02-28', amount: -15000, kind: 'balance_adjustment', category_id: null,
      source_id: `ynab:adjustment:${Y.mortgage}` })])
    expect(m.warnings).toEqual([])
  })

  test('aborts: credit accounts, a currency other than EUR, an amount that is not whole cents', () => {
    const card = fixture()
    card.plan.accounts.push({ ...card.plan.accounts[0]!, id: 'card', name: 'Visa', type: 'creditCard' })
    expect(() => mapPlan(card, BUDGET, INFLOW)).toThrow(/"Visa" is a creditCard; credit accounts are out of scope/)
    const usd = fixture()
    usd.plan.currency_format = { iso_code: 'USD' }
    expect(() => mapPlan(usd, BUDGET, INFLOW)).toThrow(/currency is USD/)
    const odd = fixture()
    odd.plan.subtransactions[0]!.amount = -45001 // the lines still sum to the parent
    odd.plan.subtransactions[1]!.amount = -14999
    expect(() => mapPlan(odd, BUDGET, INFLOW)).toThrow(/subtransaction .* is -45001 milliunits/)
  })

  test('a transfer with dates that differ takes the outflow’s date; the other side notes its own', () => {
    const e = fixture()
    e.plan.transactions.find((t) => t.id === Y.txn(15))!.date = '2027-02-04'
    const r = mapPlan(e, BUDGET, INFLOW)
    const savings = r.transactions.find((t) => t.source_id === `ynab:${Y.txn(15)}`)!
    expect(savings).toMatchObject({ date: '2027-02-03', memo: '(dated 2027-02-04)' })
  })

  test('a transfer from a split line, which YNAB exports with no partner id on either half, pairs by accounts, amount and date', () => {
    const e = fixture()
    e.plan.subtransactions.find((s) => s.transfer_account_id)!.transfer_transaction_id = null
    e.plan.transactions.find((t) => t.id === Y.txn(16))!.transfer_transaction_id = null
    const r = mapPlan(e, BUDGET, INFLOW)
    const t16 = r.transactions.find((t) => t.source_id === `ynab:${Y.txn(16)}`)!
    const t10 = r.transactions.find((t) => t.source_id === `ynab:${Y.txn(10)}`)!
    expect(t16.transfer_id).not.toBeNull()
    expect(r.lines.filter((l) => l.transaction_id === t10.id).map((l) => l.transfer_id)).toEqual([null, t16.transfer_id])
    expect(r.warnings).toEqual([])
    // on another date it is not the same transfer
    e.plan.transactions.find((t) => t.id === Y.txn(16))!.date = '2027-02-27'
    const other = mapPlan(e, BUDGET, INFLOW)
    expect(other.transactions.find((t) => t.source_id === `ynab:${Y.txn(16)}`)!.transfer_id).toBeNull()
    expect(other.warnings).toContainEqual(expect.stringMatching(/no matching other side/))
  })

  test('a transfer whose other side is missing is a plain row, with a warning', () => {
    const e = fixture()
    e.plan.transactions = e.plan.transactions.filter((t) => t.id !== Y.txn(15))
    const r = mapPlan(e, BUDGET, INFLOW)
    expect(r.transactions.find((t) => t.source_id === `ynab:${Y.txn(7)}`)!.transfer_id).toBeNull()
    expect(r.warnings).toContainEqual(expect.stringMatching(/no matching other side/))
  })
})

describe('compare (rules §16) on hand-made numbers', () => {
  const exp = fixture()
  const m = mapPlan(exp, BUDGET, INFLOW)
  const empty: OurNumbers = { months: [], categories: [], accounts: new Map(), categoryNames: new Map() }

  test('an empty budget differs from YNAB in every non-zero number, and the report says so without printing rows', () => {
    const p = compare(exp, m, empty)
    expect(p.diffs.length).toBeGreaterThan(20)
    expect(p.diffs).toContainEqual({ checks: [1], month: '2027-02-01', subject: null, field: 'to_be_budgeted', ours: 0, ynab: 1296000 })
    expect(p.diffs).toContainEqual({ checks: [6], month: null, subject: 'account "Mortgage"', field: 'balance', ours: 0, ynab: -149350000 })
    const text = formatReport(p, 'header')
    expect(text[1]).toMatch(/^check\s+month\s+category \/ account\s+field\s+ours\s+YNAB$/)
    expect(text.join('\n')).toMatch(/FAILED: \d+ differences \(checks 1, 2, 3, 5, 6, 7\)/)
    // diffs only: no payees, memos or dates of rows anywhere
    expect(text.join('\n')).not.toMatch(/SuperValu|Weekly shop|2027-01-05/)
  })
})
