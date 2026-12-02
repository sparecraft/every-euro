// Reports' data shaping (data-model.md §5 "Report views"): presets to month ranges, the months a
// report reads, spending by group and category with refunds netted inside a category, colours
// that follow the thing (top seven, then Other), trends per month with an average, net worth's
// assets, debts and change from the month before, the Income v Expense table, and axis steps.
// Every figure is invented.
import { describe, expect, test } from 'vitest'
import type { IncomeRow, NetWorthMonthRow, TrendRow } from '../api/reports'
import { resolveRange } from './filters'
import {
  withHiddenGroups, clampRange, colourBasis, colourSlots, compactMoney, divide, drillDown, fetchWindow, formatShare, incomeExpense, monthsIn,
  netWorthAccounts, netWorthHistory, niceScale, presetRange, rangeLabel, segmentShare, segments, spendingBreakdown, spendingTrends, wholeShares,
} from './model'
import { rangeSearch } from './search'

const t = (category_id: string, group_name: string | null, month: string, activity: number, hidden = false): TrendRow =>
  ({ category_id, category_name: category_id[0]!.toUpperCase() + category_id.slice(1), group_name, hidden, month: `${month}-01`, activity })

describe('months', () => {
  test('presets end with the current month, except last month; the year to date starts in January', () => {
    expect(presetRange('this-month', '2026-10')).toEqual({ from: '2026-10', to: '2026-10' })
    expect(presetRange('last-month', '2026-01')).toEqual({ from: '2025-12', to: '2025-12' })
    expect(presetRange('last-3', '2026-02')).toEqual({ from: '2025-12', to: '2026-02' })
    expect(presetRange('last-6', '2026-10')).toEqual({ from: '2026-05', to: '2026-10' })
    expect(presetRange('ytd', '2026-10')).toEqual({ from: '2026-01', to: '2026-10' })
    expect(presetRange('last-12', '2026-10')).toEqual({ from: '2025-11', to: '2026-10' })
  })

  test('a custom range comes in order, never past the current month, at most five years', () => {
    expect(clampRange({ from: '2026-06', to: '2026-01' }, '2026-10')).toEqual({ from: '2026-01', to: '2026-06' })
    expect(clampRange({ from: '2026-08', to: '2027-03' }, '2026-10')).toEqual({ from: '2026-08', to: '2026-10' })
    expect(clampRange({ from: '2015-01', to: '2026-10' }, '2026-10')).toEqual({ from: '2021-11', to: '2026-10' })
    // an old address: inside the months the pickers offer, never a range they cannot show
    expect(clampRange({ from: '2019-01', to: '2019-12' }, '2026-10')).toEqual({ from: '2021-11', to: '2021-11' })
    expect(clampRange({ from: '2020-06', to: '2022-03' }, '2026-10')).toEqual({ from: '2021-11', to: '2022-03' })
  })

  test('the months of a range, and how a range is written', () => {
    expect(monthsIn({ from: '2025-11', to: '2026-02' })).toEqual(['2025-11', '2025-12', '2026-01', '2026-02'])
    expect(rangeLabel({ from: '2026-10', to: '2026-10' })).toBe('October 2026')
    expect(rangeLabel({ from: '2026-08', to: '2026-10' })).toBe('Aug – Oct 2026')
    expect(rangeLabel({ from: '2025-11', to: '2026-10' })).toBe('Nov 2025 – Oct 2026')
  })

  test('a range inside the last twelve months reads all twelve (one read for every preset); one outside reads itself', () => {
    expect(fetchWindow({ from: '2026-08', to: '2026-10' }, '2026-10')).toEqual({ from: '2025-11', to: '2026-10' })
    expect(fetchWindow({ from: '2025-11', to: '2026-10' }, '2026-10')).toEqual({ from: '2025-11', to: '2026-10' })
    expect(fetchWindow({ from: '2024-01', to: '2024-06' }, '2026-10')).toEqual({ from: '2024-01', to: '2024-06' })
    // net worth starts its change at the end of the month before the range: thirteen months
    expect(fetchWindow({ from: '2025-11', to: '2026-10' }, '2026-10', 1)).toEqual({ from: '2025-10', to: '2026-10' })
  })

  test('the address: presets and complete custom ranges pass, anything else is dropped', () => {
    expect(rangeSearch({ range: 'last-3' })).toEqual({ range: 'last-3' })
    expect(rangeSearch({ range: 'custom', from: '2026-01', to: '2026-06' })).toEqual({ range: 'custom', from: '2026-01', to: '2026-06' })
    expect(rangeSearch({ range: 'custom', from: '2026-01' })).toEqual({})
    expect(rangeSearch({ range: 'forever', from: '2026-13', to: 'x' })).toEqual({})
    expect(resolveRange({}, 'last-6', '2026-10')).toEqual({ preset: 'last-6', range: { from: '2026-05', to: '2026-10' } })
    expect(resolveRange({ range: 'custom', from: '2026-09', to: '2027-02' }, 'last-6', '2026-10'))
      .toEqual({ preset: 'custom', range: { from: '2026-09', to: '2026-10' } })
  })
})

describe('arithmetic', () => {
  test('averages round half away from zero to the cent; a share says <1% for a sliver that rounds to nothing', () => {
    expect(divide(1000, 3)).toBe(333)
    expect(divide(1001, 2)).toBe(501)
    expect(divide(-1001, 2)).toBe(-501)
    expect(divide(5, 0)).toBe(0)
    expect(formatShare(26, 2550)).toBe('26%')
    expect(formatShare(0, 40)).toBe('<1%')
    expect(formatShare(0, 0)).toBe('0%')
  })

  test('whole shares add up to exactly 100: the largest remainders get the missing points, a tie the larger amount', () => {
    // rounded one by one these say 33% three times (99%) …
    expect(wholeShares([100, 100, 100])).toEqual([34, 33, 33])
    // … and 1%, 2%, 98% here (101%): 0.5% and 1.5% leave the same remainder, and the larger amount takes the point
    expect(wholeShares([1, 3, 196])).toEqual([0, 2, 98])
    expect(wholeShares([1, 1, 1, 1, 1, 1])).toEqual([17, 17, 17, 17, 16, 16])
    expect(wholeShares([118640, 37500, 1000])).toEqual([75, 24, 1])
    expect(wholeShares([5000])).toEqual([100])
    expect(wholeShares([0, 0])).toEqual([0, 0])
    expect(wholeShares([])).toEqual([])
    // many slivers: still 100 in all, never more
    const slivers = [9_000_000, ...Array.from({ length: 30 }, (_, i) => 1001 + i * 37)]
    expect(wholeShares(slivers).reduce((n, x) => n + x, 0)).toBe(100)
    expect(wholeShares(slivers).every((x) => x >= 0)).toBe(true)
  })

  test('axis steps are round, run through zero and sit close above the data', () => {
    expect(niceScale(0, 434188)).toEqual({ min: 0, max: 450000, ticks: [0, 150000, 300000, 450000] })
    expect(niceScale(0, 95000)).toEqual({ min: 0, max: 100000, ticks: [0, 25000, 50000, 75000, 100000] })
    const nw = niceScale(-1100000, 5400000)
    expect(nw.ticks).toContain(0)
    expect(nw.min).toBeLessThanOrEqual(-1100000)
    expect(nw.max).toBeGreaterThanOrEqual(5400000)
    expect(niceScale(0, 0)).toEqual({ min: 0, max: 10000, ticks: [0, 2500, 5000, 7500, 10000] })
    // a range of a few cents: whole cents, no tick twice (the charts' keys)
    for (const hi of [1, 3, 7]) {
      const { ticks } = niceScale(0, hi)
      expect(new Set(ticks).size).toBe(ticks.length)
      expect(ticks.every(Number.isInteger)).toBe(true)
    }
    // only debts: the axis ends at zero, no empty step above it
    expect(niceScale(-1500000, 0).max).toBe(0)
    expect(compactMoney(150000)).toBe('€1.5K')
    expect(compactMoney(-200000)).toBe('-€2K')
    expect(compactMoney(25000)).toBe('€250')
  })
})

describe('colours follow the thing, not its rank', () => {
  test('the seven biggest take colours 1–7 in order, ties by name; the rest share Other (0)', () => {
    const amounts = new Map(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'].map((k, i) => [k, 900 - i * 100]))
    amounts.set('tie', 400)
    const slots = colourSlots(amounts)
    // 'f' and 'tie' both have 400: by name, 'f' first; 'g' (300) is the eighth
    expect(['a', 'b', 'c', 'd', 'e', 'f', 'tie', 'g', 'h'].map((k) => slots.get(k))).toEqual([1, 2, 3, 4, 5, 6, 7, 0, 0])
  })

  test('the basis counts every month read, hidden categories too, so a filter never repaints', () => {
    const rows = [t('rent', 'Bills', '2026-09', -110000), t('food', 'Everyday', '2026-10', -50000), t('golf', 'Fun', '2026-10', -90000, true)]
    expect(colourBasis(rows, 'group')).toEqual(new Map([['g:Bills', 1], ['g:Fun', 2], ['g:Everyday', 3]]))
  })
})

describe('hidden', () => {
  test('a category of a hidden group is hidden; its own flag and the other groups\' categories are kept', () => {
    const rows = [t('pony', 'Old', '2026-10', -7000), t('golf', 'Fun', '2026-10', -5000, true), t('rent', 'Bills', '2026-10', -100000)]
    const categories = [
      { id: 'pony', group_id: 'old', name: 'Pony', is_inflow: false, hidden: false, sort_order: 1 },
      { id: 'golf', group_id: 'fun', name: 'Golf', is_inflow: false, hidden: true, sort_order: 2 },
      { id: 'rent', group_id: 'bills', name: 'Rent', is_inflow: false, hidden: false, sort_order: 3 },
    ]
    const groups = [{ id: 'old', name: 'Old', sort_order: 1, hidden: true }, { id: 'fun', name: 'Fun', sort_order: 2, hidden: false },
      { id: 'bills', name: 'Bills', sort_order: 3, hidden: false }]
    expect(withHiddenGroups(rows, categories, groups).map((r) => [r.category_id, r.hidden])).toEqual([['pony', true], ['golf', true], ['rent', false]])
    // nothing hidden by a group: the same rows
    expect(withHiddenGroups(rows, categories, groups.map((g) => ({ ...g, hidden: false })))).toBe(rows)
  })
})

describe('spending breakdown', () => {
  const rows: TrendRow[] = [
    t('rent', 'Bills', '2026-10', -110000),
    t('power', 'Bills', '2026-10', -8640),
    t('food', 'Everyday', '2026-09', -30000),
    t('food', 'Everyday', '2026-10', -40000),
    t('food', 'Everyday', '2026-10', 2500), // a refund in the same category nets off
    t('shoes', 'Everyday', '2026-10', 9000), // more came back than went out: refunds, not spending
    t('shoes', 'Everyday', '2026-09', -4000),
    t('golf', 'Fun', '2026-10', -5000, true),
    t('loose', null, '2026-10', -1000),
  ]
  const slots = colourBasis(rows, 'group')

  test('groups biggest first with their categories, percentages of the total; hidden left out', () => {
    const b = spendingBreakdown(rows, { from: '2026-10', to: '2026-10' }, 'group', { hidden: false }, slots)
    expect(b.total).toBe(110000 + 8640 + 37500 + 1000)
    expect(b.slices.map((s) => [s.name, s.amount])).toEqual([['Bills', 118640], ['Everyday', 37500], ['No group', 1000]])
    expect(b.slices[0]!.categories!.map((c) => c.name)).toEqual(['Rent', 'Power'])
    expect(Math.round(b.slices[0]!.percent)).toBe(75)
    expect({ refunds: b.refunds, count: b.refundCategories }).toEqual({ refunds: 9000, count: 1 })
    expect(b.slices.reduce((n, s) => n + s.percent, 0)).toBeCloseTo(100, 6)
    expect(b.slices.map((s) => s.share)).toEqual([75, 24, 1])
    // a group's categories carry their shares of the group
    expect(b.slices[0]!.categories!.map((c) => c.share)).toEqual([93, 7])
  })

  test('the shown shares add up to 100 where rounding each would not, in the list, a drill-down and the ring\'s Other', () => {
    // three groups of a third each: 33% + 33% + 33% rounded one by one
    const thirds = ['a', 'b', 'c'].map((g) => t(g, g.toUpperCase(), '2026-10', -10000))
    const b = spendingBreakdown(thirds, { from: '2026-10', to: '2026-10' }, 'group', { hidden: false }, colourBasis(thirds, 'group'))
    expect(b.slices.map((s) => s.share)).toEqual([34, 33, 33])
    // a group of three categories, each a third of it
    const inOne = ['x', 'y', 'z'].map((c) => t(c, 'Home', '2026-10', -2000))
    const home = spendingBreakdown(inOne, { from: '2026-10', to: '2026-10' }, 'group', { hidden: false }, colourBasis(inOne, 'group'))
    expect(drillDown(home.slices[0]!).slices.map((s) => s.share)).toEqual([34, 33, 33])
    // ten categories: the three grey ones (slot 0) make Other, whose share is theirs added up
    const ten = Array.from({ length: 10 }, (_, i) => t(`c${i}`, null, '2026-10', -(1000 + i)))
    const cats = spendingBreakdown(ten, { from: '2026-10', to: '2026-10' }, 'category', { hidden: false }, colourBasis(ten, 'category'))
    expect(cats.slices.reduce((n, s) => n + s.share, 0)).toBe(100)
    const grey = cats.slices.filter((s) => s.slot === 0)
    expect(grey).toHaveLength(3)
    expect(segmentShare(cats.slices, 'other')).toEqual({ share: grey.reduce((n, s) => n + s.share, 0), amount: grey.reduce((n, s) => n + s.amount, 0) })
    expect(segmentShare(cats.slices, cats.slices[0]!.key).share).toBe(cats.slices[0]!.share)
  })

  test('over a range a category nets every month: the shoe refund cancels September\'s purchase', () => {
    const b = spendingBreakdown(rows, { from: '2026-09', to: '2026-10' }, 'category', { hidden: true }, colourBasis(rows, 'category'))
    expect(b.slices.map((s) => [s.name, s.amount])).toEqual([['Rent', 110000], ['Food', 67500], ['Power', 8640], ['Golf', 5000], ['Loose', 1000]])
    expect(b.refunds).toBe(5000)
  })

  test('a group opens into its categories with shares of the group; Other gathers the grey slices', () => {
    const b = spendingBreakdown(rows, { from: '2026-10', to: '2026-10' }, 'group', { hidden: false }, slots)
    const bills = drillDown(b.slices[0]!)
    expect(bills.total).toBe(118640)
    expect(bills.slices.map((s) => [s.name, s.slot, Math.round(s.percent)])).toEqual([['Rent', 1, 93], ['Power', 2, 7]])
    const segs = segments([
      { key: 'a', name: 'A', amount: 5, percent: 0, share: 0, slot: 2 }, { key: 'b', name: 'B', amount: 9, percent: 0, share: 0, slot: 1 },
      { key: 'c', name: 'C', amount: 3, percent: 0, share: 0, slot: 0 }, { key: 'd', name: 'D', amount: 1, percent: 0, share: 0, slot: 0 },
    ])
    expect(segs.map((s) => [s.key, s.amount])).toEqual([['b', 9], ['a', 5], ['other', 4]])
    // biggest first whatever the colour, so the ring reads in the list's order
    expect(segments([
      { key: 'a', name: 'A', amount: 5, percent: 0, share: 0, slot: 1 }, { key: 'b', name: 'B', amount: 9, percent: 0, share: 0, slot: 4 },
    ]).map((s) => s.key)).toEqual(['b', 'a'])
  })
})

describe('spending trends', () => {
  test('per month by group in colour order with Other, totals and the average to the cent', () => {
    const rows = [
      ...['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((g, i) => t(`c${g}`, g.toUpperCase(), '2026-09', -(10000 - i * 1000))),
      t('ca', 'A', '2026-10', -5000),
      t('ca', 'A', '2026-10', 7000), // net +20.00 in October: nothing spent in A that month
      t('cb', 'B', '2026-10', -333),
    ]
    const tr = spendingTrends(rows, { from: '2026-08', to: '2026-10' }, 'group', { hidden: false }, colourBasis(rows, 'group'))
    expect(tr.months).toEqual(['2026-08', '2026-09', '2026-10'])
    expect(tr.series.map((s) => s.name)).toEqual(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'Other'])
    expect(tr.series.at(-1)!.values).toEqual([0, 3000, 0]) // H, the eighth, is Other
    expect(tr.totals).toEqual([0, 10000 + 9000 + 8000 + 7000 + 6000 + 5000 + 4000 + 3000, 333])
    expect(tr.series[0]!.values).toEqual([0, 10000, 0])
    expect(tr.average).toBe(divide(52000 + 333, 3))
    expect(tr.average).toBe(17444)
  })

  test('by category, and hidden categories only when asked', () => {
    const rows = [t('food', 'Everyday', '2026-10', -4000), t('golf', 'Fun', '2026-10', -6000, true)]
    const slots = colourBasis(rows, 'category')
    expect(spendingTrends(rows, { from: '2026-10', to: '2026-10' }, 'category', { hidden: false }, slots).series.map((s) => s.name)).toEqual(['Food'])
    expect(spendingTrends(rows, { from: '2026-10', to: '2026-10' }, 'category', { hidden: true }, slots).series.map((s) => s.name)).toEqual(['Golf', 'Food'])
  })
})

describe('net worth', () => {
  const nw = (month: string, account_id: string, balance_budget: number, closed = false): NetWorthMonthRow => ({
    month: `${month}-01`, account_id, account_name: account_id, kind: 'checking', on_budget: true, currency: 'EUR', closed, balance_budget,
  })
  const rows = [
    nw('2026-07', 'current', 200000), nw('2026-07', 'loan', -1500000), nw('2026-07', 'old', 50000, true),
    nw('2026-08', 'current', 250000), nw('2026-08', 'loan', -1470000), nw('2026-08', 'old', 0, true),
    nw('2026-09', 'current', 300000), nw('2026-09', 'loan', -1440000), nw('2026-09', 'old', 0, true), nw('2026-09', 'pension', 2000000),
  ]

  test('assets are the positive balances, debts the negative ones; the change runs from the month before', () => {
    const h = netWorthHistory(rows, { from: '2026-08', to: '2026-09' })
    expect(h.points).toEqual([
      { month: '2026-08', assets: 250000, debts: -1470000, net: -1220000 },
      { month: '2026-09', assets: 2300000, debts: -1440000, net: 860000 },
    ])
    expect(h.before).toEqual({ month: '2026-07', assets: 250000, debts: -1500000, net: -1250000 })
    expect(h.change).toBe(860000 + 1250000)
    expect(h.changePercent).toBeCloseTo((2110000 / 1250000) * 100, 6)
  })

  test('without the month before, the change starts at the range\'s first month; from nothing it has no percentage', () => {
    const h = netWorthHistory(rows, { from: '2026-07', to: '2026-08' })
    expect(h.before).toBe(null)
    expect(h.change).toBe(-1220000 - -1250000)
    const fresh = netWorthHistory([nw('2026-09', 'current', 1000)], { from: '2026-08', to: '2026-09' })
    expect(fresh.points[0]).toEqual({ month: '2026-08', assets: 0, debts: 0, net: 0 })
    expect(fresh.changePercent).toBe(null)
  })

  test('an account left out leaves every month; the list puts closed accounts last', () => {
    const h = netWorthHistory(rows, { from: '2026-09', to: '2026-09' }, new Set(['loan']))
    expect(h.last).toEqual({ month: '2026-09', assets: 2300000, debts: 0, net: 2300000 })
    expect(netWorthAccounts(rows).map((a) => a.id)).toEqual(['current', 'loan', 'pension', 'old'])
  })
})

describe('income v expense', () => {
  const income: IncomeRow[] = [
    { month: '2026-09-01', payee_id: 'emp', payee_name: 'Employer', kind: 'normal', amount_budget: 285000 },
    { month: '2026-10-01', payee_id: 'emp', payee_name: 'Employer', kind: 'normal', amount_budget: 285000 },
    { month: '2026-10-01', payee_id: 'emp', payee_name: 'Employer', kind: 'normal', amount_budget: 1000 },
    { month: '2026-10-01', payee_id: null, payee_name: null, kind: 'starting_balance', amount_budget: 50000 },
    { month: '2026-10-01', payee_id: 'bank', payee_name: 'Interest', kind: 'normal', amount_budget: 42 },
    { month: '2026-06-01', payee_id: 'old', payee_name: 'Outside the range', kind: 'normal', amount_budget: 99 },
  ]
  const trends = [
    t('rent', 'Bills', '2026-09', -110000), t('rent', 'Bills', '2026-10', -110000),
    t('food', 'Everyday', '2026-10', -40000), t('food', 'Everyday', '2026-09', 2500),
    t('golf', 'Fun', '2026-10', -5000, true),
  ]
  const order = {
    group: (name: string) => ({ Everyday: 0, Bills: 1, Fun: 2 } as Record<string, number>)[name] ?? 99,
    category: (id: string) => ({ food: 0, rent: 1, golf: 2 } as Record<string, number>)[id] ?? 99,
  }

  test('income by source, biggest first, kinds named; expenses by group in the budget\'s order; net income', () => {
    const x = incomeExpense(income, trends, { from: '2026-09', to: '2026-10' }, { hidden: false }, order)
    expect(x.months).toEqual(['2026-09', '2026-10'])
    expect(x.income.map((l) => [l.name, l.values])).toEqual([
      ['Employer', [285000, 286000]], ['Starting balances', [0, 50000]], ['Interest', [0, 42]],
    ])
    expect(x.incomeTotal.values).toEqual([285000, 336042])
    expect(x.groups.map((g) => [g.name, g.subtotal.values])).toEqual([['Everyday', [2500, -40000]], ['Bills', [-110000, -110000]]])
    expect(x.expenseTotal.values).toEqual([-107500, -150000])
    expect(x.net.values).toEqual([177500, 186042])
    expect(x.net.total).toBe(363542)
    expect(x.net.average).toBe(181771)
    expect(x.incomeTotal.average).toBe(divide(621042, 2))
  })

  test('hidden categories only when asked', () => {
    const x = incomeExpense(income, trends, { from: '2026-10', to: '2026-10' }, { hidden: true }, order)
    expect(x.groups.map((g) => g.name)).toEqual(['Everyday', 'Bills', 'Fun'])
    expect(x.expenseTotal.total).toBe(-155000)
  })
})

describe('only the categories chosen (the Categories filter)', () => {
  const rows = [
    t('rent', 'Bills', '2026-09', -110000), t('rent', 'Bills', '2026-10', -110000),
    t('power', 'Bills', '2026-10', -8000),
    t('food', 'Everyday', '2026-09', -30000), t('food', 'Everyday', '2026-10', -40000),
    t('golf', 'Fun', '2026-10', -5000, true),
  ]
  const chosen = new Set(['food', 'power', 'golf'])
  const october = { from: '2026-10', to: '2026-10' }

  test('the breakdown counts only them, and its colours go to the biggest of them', () => {
    const slots = colourBasis(rows, 'group', chosen)
    expect(slots).toEqual(new Map([['g:Everyday', 1], ['g:Bills', 2], ['g:Fun', 3]]))
    const b = spendingBreakdown(rows, october, 'group', { hidden: false, categories: chosen }, slots)
    expect(b.total).toBe(48000)
    expect(b.slices.map((s) => [s.name, s.amount, s.slot])).toEqual([['Everyday', 40000, 1], ['Bills', 8000, 2]])
    expect(b.slices[1]!.categories!.map((c) => c.name)).toEqual(['Power'])
    // a hidden one chosen still waits for the hidden toggle
    expect(spendingBreakdown(rows, october, 'group', { hidden: true, categories: chosen }, slots).total).toBe(53000)
    // none chosen: nothing
    expect(spendingBreakdown(rows, october, 'group', { hidden: true, categories: new Set() }, slots).total).toBe(0)
  })

  test('trends: the bars, totals and the average follow them', () => {
    const tr = spendingTrends(rows, { from: '2026-09', to: '2026-10' }, 'category', { hidden: false, categories: chosen },
      colourBasis(rows, 'category', chosen))
    expect(tr.series.map((s) => s.name)).toEqual(['Food', 'Power'])
    expect(tr.totals).toEqual([30000, 48000])
    expect(tr.average).toBe(39000)
  })

  test('income v expense: the expenses and net income follow them, income stays whole', () => {
    const income: IncomeRow[] = [{ month: '2026-10-01', payee_id: 'emp', payee_name: 'Employer', kind: 'normal', amount_budget: 300000 }]
    const x = incomeExpense(income, rows, october, { hidden: false, categories: chosen })
    expect(x.incomeTotal.total).toBe(300000)
    expect(x.groups.map((g) => [g.name, g.categories.map((c) => c.name)])).toEqual([['Bills', ['Power']], ['Everyday', ['Food']]])
    expect(x.expenseTotal.total).toBe(-48000)
    expect(x.net.total).toBe(252000)
    // no filter: every category, as before
    expect(incomeExpense(income, rows, october, { hidden: false, categories: null }).expenseTotal.total).toBe(-158000)
  })
})
