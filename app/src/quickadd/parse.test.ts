// The quick-add link (parse.ts): what the search asks for, then what it means in the budget.
import { describe, expect, test } from 'vitest'
import type { AccountBalance, Category } from '../api/types'
import { categories } from '../test/fixtureA'
import { parseQuickAdd, resolveQuickAdd } from './parse'

const TODAY = '2026-10-23'
const acct = (account_id: string, account_name: string, on_budget = true, closed = false) => ({
  account_id, account_name, on_budget, closed, currency: 'EUR',
} as AccountBalance)
const accounts = [acct('pension', 'Pension', false), acct('ptsb', 'PTSB Current'), acct('revolut', 'Revolut'),
  acct('old', 'Old Current', true, true)]
const emoji: Category[] = [...categories, { id: 'coffee', group_id: 'g-everyday', name: '☕️ Café', is_inflow: false, hidden: true, sort_order: 9 }]
const budget = { accounts, categories: emoji, currency: 'EUR', last: null as string | null }

describe('reading the link', () => {
  test('everything given', () => {
    expect(parseQuickAdd({ amount: '12.40', payee: ' Tesco ', category: 'groceries', account: 'revolut', memo: 'Lunch', date: '2026-10-20' }, TODAY))
      .toEqual({ amount: 1240, inflow: false, payee: 'Tesco', category: 'groceries', account: 'revolut', memo: 'Lunch', date: '2026-10-20', issues: [] })
  })

  test('nothing given: an empty form for today', () => {
    expect(parseQuickAdd({}, TODAY)).toEqual({
      amount: null, inflow: false, payee: null, category: null, account: null, memo: null, date: null, issues: [],
    })
  })

  test('amounts as typed or as the router parsed them; a sign or inflow=1 sets the direction', () => {
    expect(parseQuickAdd({ amount: 12.4 }, TODAY).amount).toBe(1240)
    expect(parseQuickAdd({ amount: '12,40' }, TODAY).amount).toBe(1240)
    expect(parseQuickAdd({ amount: '€1,234.56' }, TODAY).amount).toBe(123456)
    expect(parseQuickAdd({ amount: -4.5 }, TODAY)).toMatchObject({ amount: 450, inflow: false })
    expect(parseQuickAdd({ amount: '20', inflow: 1 }, TODAY)).toMatchObject({ amount: 2000, inflow: true })
    expect(parseQuickAdd({ amount: '20', inflow: 'yes' }, TODAY).inflow).toBe(true)
    expect(parseQuickAdd({ amount: '20', inflow: 0 }, TODAY).inflow).toBe(false)
    expect(parseQuickAdd({ amount: '0' }, TODAY).amount).toBe(null)
    expect(parseQuickAdd({ amount: ['5', '6'] }, TODAY).amount).toBe(500)
  })

  test('what cannot be used is said, and left out', () => {
    expect(parseQuickAdd({ amount: 'lots' }, TODAY)).toMatchObject({ amount: null, issues: ['“lots” is not an amount, so the amount is empty.'] })
    expect(parseQuickAdd({ date: '2026-02-30' }, TODAY)).toMatchObject({ date: null, issues: ['“2026-02-30” is not a date (YYYY-MM-DD), so it is today.'] })
    expect(parseQuickAdd({ date: '23/10/2026' }, TODAY).date).toBe(null)
    expect(parseQuickAdd({ date: '2026-10-24' }, TODAY)).toMatchObject({ date: null, issues: ['A date after today cannot be added yet, so it is today.'] })
    expect(parseQuickAdd({ date: '2026-10-23' }, TODAY).date).toBe('2026-10-23')
  })

  test('numbers and booleans the router parsed are text again; long text is cut', () => {
    expect(parseQuickAdd({ payee: 123, memo: true }, TODAY)).toMatchObject({ payee: '123', memo: 'true' })
    expect(parseQuickAdd({ payee: 'x'.repeat(500) }, TODAY).payee).toHaveLength(200)
    expect(parseQuickAdd({ payee: '   ' }, TODAY).payee).toBe(null)
  })
})

describe('in the budget', () => {
  const start = (search: Record<string, unknown>, b: Partial<typeof budget> = {}) => resolveQuickAdd(parseQuickAdd(search, TODAY), { ...budget, ...b })

  test("the form's first values: an outflow is negative, an inflow positive", () => {
    expect(start({ amount: '12.40', payee: 'Tesco', category: 'Groceries', memo: 'Lunch', date: '2026-10-20' })).toEqual({
      account: accounts[1], issues: [],
      prefill: { amount: -1240, payee: 'Tesco', categoryId: 'groceries', memo: 'Lunch', date: '2026-10-20' },
    })
    expect(start({ amount: '2500', inflow: '1' }).prefill).toEqual({ amount: 250000 })
    expect(start({}).prefill).toEqual({})
  })

  test('a category by name in any case, without its emoji, without accents, or by a unique start', () => {
    expect(start({ category: 'EATING OUT' }).prefill.categoryId).toBe('eating-out')
    expect(start({ category: 'cafe' }).prefill.categoryId).toBe('coffee')
    expect(start({ category: '☕️ Café' }).prefill.categoryId).toBe('coffee')
    expect(start({ category: 'gro' }).prefill.categoryId).toBe('groceries')
    expect(start({ category: 'ready to assign' }).prefill.categoryId).toBe('inflow')
    expect(start({ category: 'Income' }).prefill.categoryId).toBe('inflow')
  })

  test('no such category: Uncategorised, and said; a start shared by two is no match', () => {
    const s = start({ category: 'Groceriez' })
    expect(s.prefill.categoryId).toBeUndefined()
    expect(s.issues).toEqual(['No category is called “Groceriez”, so it is Uncategorised.'])
    const eatingIn: Category = { id: 'eating-in', group_id: 'g-everyday', name: 'Eating In', is_inflow: false, hidden: false, sort_order: 10 }
    expect(start({ category: 'eat' }, { categories: [...emoji, eatingIn] }).prefill.categoryId).toBeUndefined()
    expect(start({ category: 'eat' }).prefill.categoryId).toBe('eating-out')
  })

  test('an open account by name; else the last one used here, else the first cash account', () => {
    expect(start({ account: 'REVOLUT' }).account?.account_id).toBe('revolut')
    expect(start({ account: 'ptsb' }).account?.account_id).toBe('ptsb')
    expect(start({}).account?.account_id).toBe('ptsb')
    expect(start({}, { last: 'revolut' }).account?.account_id).toBe('revolut')
    const closed = start({ account: 'Old Current' })
    expect(closed.account?.account_id).toBe('ptsb')
    expect(closed.issues).toEqual(['No open account is called “Old Current”, so it goes to PTSB Current.'])
    expect(start({}, { accounts: [] }).account).toBeUndefined()
  })
})
