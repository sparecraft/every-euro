// The register search's pure core (searchModel.ts): dates and amounts as typed, suggestions and
// their order, each filter's match, how filters combine (one kind widens, kinds narrow), the
// suggestions' counts and the summary's money.
import { describe, expect, test } from 'vitest'
import type { AccountBalance, Category, CategoryGroup, RegisterRow } from '../api/types'
import {
  applyFilters, counter, filterKey, filterLabel, isFilter, parseAmountQuery, parseDates, rangeOf, suggest, summarise, type Filter,
  type SearchContext,
} from './searchModel'

const TODAY = '2026-10-26'
const groups: CategoryGroup[] = [
  { id: 'g-bills', name: 'Bills', sort_order: 0, hidden: false }, { id: 'g-everyday', name: 'Everyday', sort_order: 1, hidden: false },
]
const cat = (id: string, name: string, group_id: string, hidden = false): Category =>
  ({ id, name, group_id, is_inflow: false, hidden, sort_order: 0 })
const categories: Category[] = [
  cat('electricity', '⚡ Electricity', 'g-bills'), cat('groceries', '🥬 Groceries', 'g-everyday'), cat('drink', '🍺 Drink', 'g-everyday'),
  cat('security', '🔒 Security', 'g-bills'), cat('cafes', '☕ Cafés', 'g-everyday'), cat('rent', '🏠 Rent', 'g-bills'),
  { id: 'inflow', name: 'Inflow: Ready to Assign', group_id: null, is_inflow: true, hidden: false, sort_order: 0 },
]
const account = (id: string, name: string): AccountBalance => ({
  account_id: id, account_name: name, on_budget: true, currency: 'EUR', closed: false, balance_native: 0, balance_budget: 0,
  cleared_balance: 0, working_balance: 0,
})
const ctx: SearchContext = {
  today: TODAY, categories, groups, currency: 'EUR', accounts: [account('rev', 'Revolut'), account('ptsb', 'PTSB Current')],
  payees: [{ id: 'p-tesco', name: 'Tesco' }, { id: 'p-oct', name: 'October Café' }, { id: 'p-dad', name: 'Dad' }],
}
const row = (id: string, patch: Partial<RegisterRow>): RegisterRow => ({
  id, date: '2026-10-20', account_id: 'rev', account_name: 'Revolut', on_budget: true, account_currency: 'EUR', payee_id: null,
  payee_name: null, category_id: null, category_name: null, role: 'activity', transfer_id: null, transfer_account_id: null,
  transfer_account_name: null, amount: -1000, amount_budget: -1000, memo: null, cleared: 'cleared', approved: true, kind: 'normal',
  is_split: false, lines: null, version: 1, ...patch,
})
const shown = (text: string) => suggest(text, ctx).map((s) => `${s.prefix ? `${s.prefix} ` : ''}${s.value}`)

describe('dates as typed (Irish order; no year: the latest not after today)', () => {
  test.each([
    ['oct', [{ type: 'month', month: '2026-10' }]],
    ['November', [{ type: 'month', month: '2025-11' }]],
    ['october 2025', [{ type: 'month', month: '2025-10' }]],
    ['2025 Sept', [{ type: 'month', month: '2025-09' }]],
    ['10/2026', [{ type: 'month', month: '2026-10' }]],
    ['2026-03', [{ type: 'month', month: '2026-03' }]],
    ['26/10', [{ type: 'day', date: '2026-10-26' }]],
    ['27/10', [{ type: 'day', date: '2025-10-27' }]],
    ['3/2/26', [{ type: 'day', date: '2026-02-03' }]],
    ['26 Oct', [{ type: 'day', date: '2026-10-26' }]],
    ['oct 1st', [{ type: 'day', date: '2026-10-01' }]],
    ['26th October 2025', [{ type: 'day', date: '2025-10-26' }]],
    ['2026-10-01', [{ type: 'day', date: '2026-10-01' }]],
    ['2025', [{ type: 'year', year: 2025 }]],
    ['today', [{ type: 'relative', key: 'today' }]],
    ['las', [{ type: 'relative', key: 'last-month' }, { type: 'relative', key: 'last-7' }, { type: 'relative', key: 'last-30' },
      { type: 'relative', key: 'last-90' }, { type: 'relative', key: 'last-year' }]],
    ['before oct', [{ type: 'before', of: { type: 'month', month: '2026-10' } }]],
    ['since 1/10/2026', [{ type: 'since', of: { type: 'day', date: '2026-10-01' } }]],
  ])('%s', (text, want) => expect(parseDates(text, TODAY)).toEqual(want))

  test('a year chip puts a day or month typed without one in its year', () => {
    expect(parseDates('oct', TODAY, 2024)).toEqual([{ type: 'month', month: '2024-10' }])
    expect(parseDates('27/10', TODAY, 2024)).toEqual([{ type: 'day', date: '2024-10-27' }])
    expect(parseDates('5 nov', TODAY, 2027)).toEqual([{ type: 'day', date: '2027-11-05' }])
    expect(parseDates('october 2025', TODAY, 2024)).toEqual([{ type: 'month', month: '2025-10' }])
    expect(suggest('mar', { ...ctx, year: 2025 }).map((x) => x.value)).toContain('March 2025')
  })

  test('not dates: 31/2, 13/2026, two letters, a payee word, 1850, two loose numbers', () => {
    for (const t of ['31/2', '13/2026', 'oc', 'tesco', '1850', 'maybe', '1 2 oct']) expect(parseDates(t, TODAY)).toEqual([])
  })

  test('the year by its place: "25 oct 25" is 2025; 29 February looks back to the last one', () => {
    expect(parseDates('25 oct 25', TODAY)).toEqual([{ type: 'day', date: '2025-10-25' }])
    expect(parseDates('oct 26 25', TODAY)).toEqual([{ type: 'day', date: '2025-10-26' }])
    expect(parseDates('29/02', '2026-03-01')).toEqual([{ type: 'day', date: '2024-02-29' }])
    expect(parseDates('29 feb', '2026-03-01')).toEqual([{ type: 'day', date: '2024-02-29' }])
  })

  test('ranges: a month, a year, the last 30 days, bounds open at one end', () => {
    expect(rangeOf({ type: 'month', month: '2026-02' }, TODAY)).toEqual(['2026-02-01', '2026-02-28'])
    expect(rangeOf({ type: 'relative', key: 'last-month' }, TODAY)).toEqual(['2026-09-01', '2026-09-30'])
    expect(rangeOf({ type: 'relative', key: 'last-30' }, TODAY)).toEqual(['2026-09-27', '2026-10-26'])
    expect(rangeOf({ type: 'before', of: { type: 'month', month: '2026-10' } }, TODAY)).toEqual([null, '2026-09-30'])
    expect(rangeOf({ type: 'after', of: { type: 'day', date: '2026-10-01' } }, TODAY)).toEqual(['2026-10-02', null])
    expect(rangeOf({ type: 'relative', key: 'this-month' }, '2027-01-15')).toEqual(['2027-01-01', '2027-01-31'])
  })
})

describe('amounts as typed', () => {
  test.each([
    ['26', { op: null, sign: null, cents: 2600 }],
    ['€1,200.50', { op: null, sign: null, cents: 120050 }],
    ['12,5', { op: null, sign: null, cents: 1250 }],
    ['-26', { op: null, sign: -1, cents: 2600 }],
    ['+26', { op: null, sign: 1, cents: 2600 }],
    ['<26', { op: 'lte', sign: null, cents: 2599 }],
    ['>= 100', { op: 'gte', sign: null, cents: 10000 }],
    ['≤ 5', { op: 'lte', sign: null, cents: 500 }],
    ['20-50', { op: 'between', sign: null, cents: 2000, to: 5000 }],
    ['50 to 20', { op: 'between', sign: null, cents: 2000, to: 5000 }],
  ])('%s', (text, want) => expect(parseAmountQuery(text)).toEqual(want))

  test('not amounts: words, a month written 2026-10, dates', () => {
    for (const t of ['tesco', '2026-10', '26/10', '.']) expect(parseAmountQuery(t)).toBe(null)
  })
})

describe('suggestions', () => {
  test('empty: the quick filters', () => {
    expect(shown('').slice(0, 5)).toEqual(['This month', 'Last month', 'New', 'Uncategorised', 'Needs review'])
  })

  test('"Clear": Cleared first (named exactly), then anything, Uncleared, payee and memo', () => {
    expect(shown('Clear')).toEqual(['Cleared', 'Anything contains: Clear', 'Uncleared', 'Payee contains: Clear', 'Memo contains: Clear'])
  })

  test('"26": the day, then outflow and inflow is / at most / at least, either way', () => {
    expect(shown('26')).toEqual([
      'Anything contains: 26',
      'Outflow is: €26.00', 'Outflow at most: €26.00', 'Outflow at least: €26.00',
      'Inflow is: €26.00', 'Inflow at most: €26.00', 'Inflow at least: €26.00', 'Either way: €26.00',
      'Payee contains: 26', 'Memo contains: 26',
    ])
  })

  test('"Ri": categories whose names hold it, emoji aside, in the budget\'s order; no status, no inflow category', () => {
    expect(shown('Ri')).toEqual([
      'Anything contains: Ri', 'Category is: ⚡ Electricity', 'Category is: 🥬 Groceries', 'Category is: 🍺 Drink',
      'Category is: 🔒 Security', 'Payee contains: Ri', 'Memo contains: Ri',
    ])
  })

  test('a category and a payee named exactly come first, a month does not; accents fold', () => {
    expect(shown('groceries')[0]).toBe('Category is: 🥬 Groceries')
    expect(shown('october').slice(0, 2)).toEqual(['Anything contains: october', 'Month is: October 2026'])
    expect(shown('october')).toContain('Payee is: October Café')
    expect(shown('cafe')).toContain('Category is: ☕ Cafés')
    expect(shown('dad')[0]).toBe('Payee is: Dad')
  })

  test('a year is a year and an amount; "-26" only outflows; "20-50" a range; accounts where rows mix', () => {
    expect(shown('2025').slice(0, 3)).toEqual(['Anything contains: 2025', 'Year is: 2025', 'Outflow is: €2,025.00'])
    expect(shown('-26').filter((s) => /flow|way/.test(s))).toEqual(['Outflow is: €26.00', 'Outflow at most: €26.00', 'Outflow at least: €26.00'])
    expect(shown('20-50').filter((s) => /flow|way/.test(s))).toEqual([
      'Outflow between: €20.00–€50.00', 'Inflow between: €20.00–€50.00', 'Either way: €20.00–€50.00'])
    expect(shown('revolut')[0]).toBe('Account is: Revolut')
    expect(suggest('revolut', { ...ctx, accounts: [account('rev', 'Revolut')] }).map((s) => s.kind)).not.toContain('account')
  })

  test('synonyms: auto → Approved by a rule, unapproved → New, uncategorized → Uncategorised; held → Needs review', () => {
    expect(shown('auto')[0]).toBe('Approved by a rule')
    expect(shown('unapproved')[0]).toBe('New')
    expect(shown('uncategorized')[0]).toBe('Uncategorised')
    expect(shown('held')).toContain('Needs review')
  })

  test('names are matched as read: dots and apostrophes aside', () => {
    const payees = [{ id: 'p-a', name: 'Amazon.ie' }, { id: 'p-o', name: "O'Brien's" }]
    expect(suggest('amazon.ie', { ...ctx, payees })[0]!.value).toBe('Amazon.ie')
    expect(suggest('obrien', { ...ctx, payees }).map((x) => x.value)).toContain("O'Brien's")
  })

  test('payees: only those among the rows searched, the name\'s start first, then the most used', () => {
    const payees = [{ id: 'p-ds', name: 'Dunnes Stores' }, { id: 'p-d', name: 'Dunnes' }, { id: 'p-gone', name: 'Dunnes Old' },
      { id: 'p-ad', name: 'Saint Dunnes' }]
    const use = new Map([['p-ds', 4], ['p-d', 9], ['p-ad', 20]])
    expect(suggest('dunnes', { ...ctx, payees, payeeUse: use }).filter((x) => x.kind === 'payee').map((x) => x.value))
      .toEqual(['Dunnes', 'Dunnes Stores', 'Saint Dunnes'])
  })
})

describe('matching', () => {
  const rows = [
    row('a', { payee_name: 'Tesco', category_id: 'groceries', category_name: '🥬 Groceries', amount: -4210, cleared: 'cleared' }),
    row('b', { payee_name: 'Electric Ireland', category_id: 'electricity', amount: -8640, date: '2026-09-19', cleared: 'reconciled' }),
    row('c', { payee_name: 'Employer', role: 'income', category_id: 'inflow', amount: 285000, cleared: 'uncleared', approved: false }),
    row('d', { payee_name: 'Dunnes', is_split: true, amount: -7220, memo: 'big shop', lines: [
      { id: 'l1', amount: -5420, amount_budget: -5420, category_id: 'groceries', category_name: '🥬 Groceries', transfer_id: null,
        transfer_account_name: null, memo: 'food' },
      { id: 'l2', amount: -1800, amount_budget: -1800, category_id: null, category_name: null, transfer_id: null, transfer_account_name: null,
        memo: null }] }),
    row('e', { transfer_id: 'x1', transfer_account_id: 'ptsb', transfer_account_name: 'PTSB Current', amount: -20000, bank_status: 'pending',
      cleared: 'uncleared' }),
    row('f', { payee_name: 'Café Nero', amount: -420, account_id: 'ptsb', account_name: 'PTSB Current', bank_status: 'booked',
      bank_payee_raw: 'CAFFE NERO 123', date: '2025-10-03', role: 'uncategorised' }),
  ]
  rows[0]!.auto_approved = true
  rows[2]!.needs_review = 'possible_transfer'
  const ids = (filters: Filter[], today = TODAY) => applyFilters(rows, filters, today, categories).map((r) => r.id)

  test('text: every word, accents aside; anything reads the bank text, split lines, the transfer and the amount', () => {
    expect(ids([{ kind: 'text', field: 'any', text: 'cafe' }])).toEqual(['f'])
    expect(ids([{ kind: 'text', field: 'any', text: 'caffe 123' }])).toEqual(['f'])
    expect(ids([{ kind: 'text', field: 'any', text: 'food' }])).toEqual(['d'])
    expect(ids([{ kind: 'text', field: 'any', text: 'transfer to ptsb' }])).toEqual(['e'])
    expect(ids([{ kind: 'text', field: 'any', text: '86.40' }])).toEqual(['b'])
    expect(ids([{ kind: 'text', field: 'any', text: '2,850' }])).toEqual(['c'])
    // a number is an amount, the row's or a line's, not a part of one: 42 is not €42.10
    expect(ids([{ kind: 'text', field: 'any', text: '42' }])).toEqual([])
    expect(ids([{ kind: 'text', field: 'any', text: '42.10' }])).toEqual(['a'])
    expect(ids([{ kind: 'text', field: 'any', text: '18' }])).toEqual(['d'])
    expect(ids([{ kind: 'text', field: 'any', text: 'ready to assign' }])).toEqual(['c'])
    // a number standing alone in a text is found; inside a longer one it is not
    expect(ids([{ kind: 'text', field: 'any', text: '123' }])).toEqual(['f'])
    expect(ids([{ kind: 'text', field: 'any', text: '12' }])).toEqual([])
    // not inside a decimal, a thousand, a date or a dated note
    const texts = ['paid 26.50', 'ref 26,000', 'CARD 26/10', 'refund (dated 2026-10-21)'].map((memo, i) => row(`m${i}`, { memo, amount: -1 }))
    expect(applyFilters(texts, [{ kind: 'text', field: 'any', text: '26' }], TODAY, categories)).toEqual([])
    expect(applyFilters(texts, [{ kind: 'text', field: 'any', text: '21' }], TODAY, categories)).toEqual([])
    // typed with a sign or a euro sign, a number is still an amount
    expect(ids([{ kind: 'text', field: 'any', text: '-86.40' }])).toEqual(['b'])
    expect(ids([{ kind: 'text', field: 'any', text: '€42.10' }])).toEqual(['a'])
    expect(ids([{ kind: 'text', field: 'memo', text: 'food' }])).toEqual(['d'])
    expect(ids([{ kind: 'text', field: 'payee', text: 'tesco' }])).toEqual(['a'])
  })

  test('statuses', () => {
    const st = (status: Extract<Filter, { kind: 'status' }>['status']) => ids([{ kind: 'status', status }])
    expect(st('cleared')).toEqual(['a', 'd', 'f'])
    expect(st('reconciled')).toEqual(['b'])
    expect(st('unreconciled')).toEqual(['a', 'c', 'd', 'e', 'f'])
    expect(st('new')).toEqual(['c'])
    expect(st('pending')).toEqual(['e'])
    expect(st('auto')).toEqual(['a'])
    expect(st('review')).toEqual(['c'])
    expect(st('transfer')).toEqual(['e'])
    expect(st('split')).toEqual(['d'])
    // the engine's word for a row (a transfer with a tracking account needs a category too); a split
    // while one of its lines waits
    expect(st('uncategorised')).toEqual(['d', 'f'])
    const tracking = row('t', { transfer_id: 'x2', transfer_account_name: 'Pension', role: 'uncategorised', amount: -5000 })
    expect(applyFilters([tracking], [{ kind: 'status', status: 'uncategorised' }], TODAY, categories)).toHaveLength(1)
  })

  test('amounts: direction, is, at most, at least, between', () => {
    expect(ids([{ kind: 'amount', dir: 'out', op: 'eq', cents: 4210 }])).toEqual(['a'])
    expect(ids([{ kind: 'amount', dir: 'in', op: 'gte', cents: 100 }])).toEqual(['c'])
    expect(ids([{ kind: 'amount', dir: 'any', op: 'between', cents: 4000, to: 9000 }])).toEqual(['a', 'b', 'd'])
  })

  test('dates, categories (split lines count), groups, accounts', () => {
    expect(ids([{ kind: 'date', spec: { type: 'relative', key: 'this-month' } }])).toEqual(['a', 'c', 'd', 'e'])
    expect(ids([{ kind: 'date', spec: { type: 'before', of: { type: 'month', month: '2026-10' } } }])).toEqual(['b', 'f'])
    expect(ids([{ kind: 'category', id: 'groceries', name: '🥬 Groceries' }])).toEqual(['a', 'd'])
    expect(ids([{ kind: 'group', id: 'g-bills', name: 'Bills' }])).toEqual(['b'])
    expect(ids([{ kind: 'account', id: 'ptsb', name: 'PTSB Current' }])).toEqual(['f'])
  })

  test('one kind widens, kinds narrow; at least and at most make a range', () => {
    expect(ids([{ kind: 'status', status: 'cleared' }, { kind: 'status', status: 'reconciled' }])).toEqual(['a', 'b', 'd', 'f'])
    expect(ids([{ kind: 'date', spec: { type: 'month', month: '2026-09' } }, { kind: 'date', spec: { type: 'month', month: '2025-10' } }]))
      .toEqual(['b', 'f'])
    expect(ids([{ kind: 'category', id: 'groceries', name: 'G' }, { kind: 'status', status: 'split' }])).toEqual(['d'])
    expect(ids([{ kind: 'amount', dir: 'out', op: 'gte', cents: 5000 }, { kind: 'amount', dir: 'out', op: 'lte', cents: 9000 }]))
      .toEqual(['b', 'd'])
    // words narrow, as chips or typed: Enter on the typed text keeps what it found
    expect(ids([{ kind: 'text', field: 'any', text: 'dunnes' }, { kind: 'text', field: 'any', text: 'shop', typed: true }])).toEqual(['d'])
    expect(ids([{ kind: 'text', field: 'any', text: 'dunnes' }, { kind: 'text', field: 'any', text: 'shop' }])).toEqual(['d'])
    expect(ids([{ kind: 'text', field: 'any', text: 'tesco' }, { kind: 'text', field: 'any', text: 'dunnes' }])).toEqual([])
    expect(ids([{ kind: 'text', field: 'payee', text: 'tesco' }, { kind: 'text', field: 'memo', text: 'shop' }])).toEqual([])
    // at least 50 and at most 20 cannot be a range: either end
    expect(ids([{ kind: 'amount', dir: 'out', op: 'gte', cents: 8000 }, { kind: 'amount', dir: 'out', op: 'lte', cents: 1000 }]))
      .toEqual(['b', 'e', 'f'])
    // Uncategorised is a category: Groceries or none
    expect(ids([{ kind: 'category', id: 'groceries', name: 'G' }, { kind: 'status', status: 'uncategorised' }])).toEqual(['a', 'd', 'f'])
    // an amount of its own widens beside a range
    expect(ids([{ kind: 'amount', dir: 'out', op: 'gte', cents: 5000 }, { kind: 'amount', dir: 'out', op: 'lte', cents: 9000 },
      { kind: 'amount', dir: 'out', op: 'eq', cents: 420 }])).toEqual(['b', 'd', 'f'])
  })

  test('counts: a new facet narrows what the chips found, one they have widens it', () => {
    const count = counter(rows, [{ kind: 'status', status: 'cleared' }], TODAY, categories)
    expect(count({ kind: 'status', status: 'reconciled' })).toBe(4)
    expect(count({ kind: 'category', id: 'groceries', name: 'G' })).toBe(2)
    expect(count({ kind: 'status', status: 'pending' })).toBe(0)
    expect(counter(rows, [], TODAY, categories)({ kind: 'status', status: 'split' })).toBe(1)
    const ranged = counter(rows, [{ kind: 'amount', dir: 'out', op: 'gte', cents: 5000 }], TODAY, categories)
    expect(ranged({ kind: 'amount', dir: 'out', op: 'lte', cents: 9000 })).toBe(2)
  })

  test('where currencies mix, amounts are the budget currency\'s, as the chips show them', () => {
    const usd = row('u', { amount: -1000, amount_budget: -920, account_currency: 'USD' })
    const f: Filter[] = [{ kind: 'amount', dir: 'out', op: 'eq', cents: 920 }]
    expect(applyFilters([usd], f, TODAY, categories)).toHaveLength(0)
    expect(applyFilters([usd], f, TODAY, categories, { budgetAmounts: true })).toHaveLength(1)
    // a number in "Anything" too
    const any: Filter[] = [{ kind: 'text', field: 'any', text: '9.20' }]
    expect(applyFilters([usd], any, TODAY, categories)).toHaveLength(0)
    expect(applyFilters([usd], any, TODAY, categories, { budgetAmounts: true })).toHaveLength(1)
  })

  test('apostrophes aside in texts too: "obrien" finds O\'Brien\'s', () => {
    const r = row('o', { payee_name: "O'Brien's", memo: "Mary's party" })
    expect(applyFilters([r], [{ kind: 'text', field: 'payee', text: 'obrien' }], TODAY, categories)).toHaveLength(1)
    expect(applyFilters([r], [{ kind: 'text', field: 'memo', text: "mary's" }], TODAY, categories)).toHaveLength(1)
  })

  test('a relative date follows today', () => {
    expect(ids([{ kind: 'date', spec: { type: 'relative', key: 'this-month' } }], '2026-09-30')).toEqual(['b'])
  })

  test('the summary: count, out and in; a split counts the lines a category found; waiting rows count no money', () => {
    expect(summarise(rows.slice(0, 3), [], categories, false)).toEqual({ count: 3, out: 12850, in: 285000 })
    const groceries: Filter[] = [{ kind: 'category', id: 'groceries', name: 'G' }]
    expect(summarise(applyFilters(rows, groceries, TODAY, categories), groceries, categories, false))
      .toEqual({ count: 2, out: 4210 + 5420, in: 0 })
    const none: Filter[] = [{ kind: 'status', status: 'uncategorised' }]
    expect(summarise(applyFilters(rows, none, TODAY, categories), none, categories, false)).toEqual({ count: 2, out: 1800 + 420, in: 0 })
    expect(summarise([rows[0]!, { ...rows[1]!, id: 'queued:x', queued: { id: 'x' } }], [], categories, false))
      .toEqual({ count: 2, out: 4210, in: 0 })
    expect(summarise([{ ...rows[0]!, amount_budget: -5000 }], [], categories, true)).toEqual({ count: 1, out: 5000, in: 0 })
  })

  test('stored filters are checked before use', () => {
    expect(isFilter({ kind: 'status', status: 'new' })).toBe(true)
    expect(isFilter({ kind: 'date', spec: { type: 'before', of: { type: 'relative', key: 'this-month' } } })).toBe(true)
    expect(isFilter({ kind: 'status', status: 'imported' })).toBe(false)
    expect(isFilter({ kind: 'date', spec: { type: 'relative', key: 'next-month' } })).toBe(false)
    expect(isFilter({ kind: 'amount', dir: 'out', op: 'between', cents: 100 })).toBe(false)
    expect(isFilter('cleared')).toBe(false)
  })

  test('labels and keys', () => {
    expect(filterLabel({ kind: 'amount', dir: 'out', op: 'lte', cents: 2600 }, 'EUR')).toBe('Outflow at most €26.00')
    expect(filterLabel({ kind: 'date', spec: { type: 'before', of: { type: 'relative', key: 'this-month' } } }, 'EUR')).toBe('Before this month')
    expect(filterLabel({ kind: 'text', field: 'memo', text: 'gift' }, 'EUR')).toBe('Memo contains “gift”')
    expect(filterKey({ kind: 'date', spec: { type: 'month', month: '2026-10' } }))
      .toBe(filterKey({ spec: { month: '2026-10', type: 'month' }, kind: 'date' } as Filter))
    expect(filterKey({ kind: 'date', spec: { type: 'month', month: '2026-10' } }))
      .not.toBe(filterKey({ kind: 'date', spec: { type: 'month', month: '2026-09' } }))
  })
})
