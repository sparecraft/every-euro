// Export's reads (api/export.ts): transactions page by page in a fixed order until a short page,
// always filtered by budget, with the count of the first page as the total; the budget one month
// at a time.
import { describe, expect, test } from 'vitest'
import { mockDb } from '../test/mockDb'
import { fetchBudgetMonths, fetchExportTransactions, readAllPages, TooManyRowsError, type Progress } from './export'

const rows = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ id: `t${from + i}` }))

describe('reading page by page', () => {
  test('pages of 1,000 until one comes back short, each asking for the next range', async () => {
    const all = rows(2345)
    const m = mockDb({}, {
      v_transactions: (args) => {
        const [a, b] = args.range as [number, number]
        return { data: all.slice(a, b + 1) }
      },
    })
    const seen: Progress[] = []
    const out = await fetchExportTransactions(m.db, 'bW', { from: '2026-01-01', to: '2026-10-31', accountIds: null, uncleared: true },
      (p) => seen.push(p))
    expect(out).toHaveLength(2345)
    expect(out.at(-1)).toEqual({ id: 't2344' })
    const calls = m.callsTo('v_transactions')
    expect(calls.map((c) => c.args.range)).toEqual([[0, 999], [1000, 1999], [2000, 2999]])
    for (const c of calls) {
      expect(c.args).toMatchObject({ budget_id: 'bW', 'date.gte': '2026-01-01', 'date.lte': '2026-10-31', limit: 1000 })
      expect(c.args).not.toHaveProperty('account_id')
      expect(c.args).not.toHaveProperty('cleared.neq')
    }
    expect(seen.map((p) => p.done)).toEqual([1000, 2000, 2345])
  })

  test('an exact multiple of the page ends on the empty page after it', async () => {
    const all = rows(2000)
    const m = mockDb({}, { v_transactions: (args) => {
      const [a, b] = args.range as [number, number]
      return { data: all.slice(a, b + 1) }
    } })
    expect(await fetchExportTransactions(m.db, 'bW', { from: null, to: null, accountIds: null, uncleared: true })).toHaveLength(2000)
    expect(m.callsTo('v_transactions')).toHaveLength(3)
  })

  test('chosen accounts, no uncleared rows and no dates: the filters the read carries', async () => {
    const m = mockDb({}, { v_transactions: { data: rows(3) } })
    await fetchExportTransactions(m.db, 'bH', { from: null, to: null, accountIds: ['a1', 'a2'], uncleared: false })
    const [call] = m.callsTo('v_transactions')
    expect(call!.args).toMatchObject({ budget_id: 'bH', account_id: ['a1', 'a2'], 'cleared.neq': 'uncleared', range: [0, 999] })
    expect(call!.args).not.toHaveProperty('date.gte')
    expect(call!.args).not.toHaveProperty('date.lte')
  })

  test("the first page's count is the total the progress reports", async () => {
    const pages = [rows(3, 0), rows(3, 3), rows(1, 6)]
    let n = 0
    const seen: Progress[] = []
    const out = await readAllPages<{ id: string }>(async (_a, _b, first) => ({ data: pages[n++], error: null, count: first ? 7 : null }),
      (p) => seen.push(p), 3)
    expect(out).toHaveLength(7)
    expect(seen).toEqual([{ done: 3, total: 7 }, { done: 6, total: 7 }, { done: 7, total: 7 }])
  })

  test('an error stops the read; past the most pages it refuses rather than stop short', async () => {
    await expect(readAllPages(async () => ({ data: null, error: { message: 'boom', code: '57014' } }))).rejects.toThrow('boom')
    await expect(readAllPages(async () => ({ data: rows(2), error: null }), undefined, 2, 3)).rejects.toBeInstanceOf(TooManyRowsError)
  })
})

describe('the budget months', () => {
  test('category_months() one month at a time, oldest first, counting months', async () => {
    const m = mockDb({ category_months: (args) => ({ data: [{ category_id: 'rent', month: args.p_from }] }) })
    const seen: Progress[] = []
    const out = await fetchBudgetMonths(m.db, 'bW', ['2026-08', '2026-09', '2026-10'], (p) => seen.push(p))
    expect(out.map((o) => o.month)).toEqual(['2026-08', '2026-09', '2026-10'])
    expect(m.callsTo('category_months').map((c) => c.args)).toEqual([
      { p_budget: 'bW', p_from: '2026-08-01', p_to: '2026-08-01' },
      { p_budget: 'bW', p_from: '2026-09-01', p_to: '2026-09-01' },
      { p_budget: 'bW', p_from: '2026-10-01', p_to: '2026-10-01' },
    ])
    expect(seen).toEqual([{ done: 1, total: 3 }, { done: 2, total: 3 }, { done: 3, total: 3 }])
  })
})
