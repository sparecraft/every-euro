// The register search's history (fetchSearchPool): pages by keyset on (date, id) so rows of one
// day are neither skipped nor read twice, the stamp read first, a delta that merges what changed
// (soft deletes leave) and the splits (their lines change unstamped), skipping rows already held
// at their stamp, a full read again once the pool is old or the delta is a page long, and row
// states read 200 ids at a time.
import { describe, expect, test } from 'vitest'
import { mockDb } from '../test/mockDb'
import type { RegisterRow } from './types'
import { fetchRowStates, fetchSearchPool, SEARCH_POOL_FRESH_MS, type SearchPool } from './register'

const B = 'budget-1'
const row = (id: string, date: string, patch: Partial<RegisterRow> = {}) => ({ id, date, payee_name: id, amount: -100, ...patch }) as RegisterRow

describe('fetchSearchPool', () => {
  test('a full read pages by (date, id) after the last row of each page, and stops at a short page', async () => {
    // 1,000 rows on one day, then three older
    const first = Array.from({ length: 1000 }, (_, i) => row(`z${String(999 - i).padStart(4, '0')}`, '2026-10-20'))
    const second = [row('z0000', '2026-10-20'), row('b', '2026-10-01'), row('a', '2026-09-30')]
    const m = mockDb({}, {
      transactions: { data: [{ updated_at: '2026-10-26T00:10:00.000000+00:00' }] },
      v_transactions: (args) => ({ data: args.or ? second : first }),
    })
    const pool = await fetchSearchPool(m.db, B, undefined, 1_000)
    const reads = m.callsTo('v_transactions')
    expect(reads.map((c) => c.args.or ?? null)).toEqual([null, 'date.lt.2026-10-20,and(date.eq.2026-10-20,id.lt.z0000)'])
    expect(reads.every((c) => c.args.budget_id === B && c.args.limit === 1000)).toBe(true)
    // the row the second page repeats is kept once; newest first
    expect(pool.rows).toHaveLength(1002)
    expect(pool.rows.slice(-2).map((r) => r.id)).toEqual(['b', 'a'])
    expect(pool).toMatchObject({ syncedAt: '2026-10-26T00:10:00.000000+00:00', loadedAt: 1_000, capped: false })
    // the stamp is read before the rows, so a change made meanwhile comes with the next delta
    expect(m.calls.findIndex((c) => c.name === 'transactions')).toBeLessThan(m.calls.findIndex((c) => c.name === 'v_transactions'))
  })

  const previous: SearchPool = {
    rows: [row('c', '2026-10-25'), row('b', '2026-10-20'), row('a', '2026-10-01')],
    syncedAt: '2026-10-26T00:10:00.000Z', loadedAt: 1_000, capped: false,
  }

  test('a delta reads what changed since two minutes before the stamp, merges it and lets deleted rows go', async () => {
    const m = mockDb({}, {
      transactions: { data: [
        { id: 'b', deleted_at: '2026-10-26T00:11:00Z', updated_at: '2026-10-26T00:11:00.000Z' },
        { id: 'a', deleted_at: null, updated_at: '2026-10-26T00:12:00.000Z' },
        { id: 'd', deleted_at: null, updated_at: '2026-10-26T00:12:30.000Z' },
      ] },
      v_transactions: (args) => ({ data: args.is_split ? [] : [row('a', '2026-10-01', { payee_name: 'renamed' }), row('d', '2026-10-26')] }),
    })
    const pool = await fetchSearchPool(m.db, B, previous, 2_000)
    expect(m.callsTo('transactions')[0]!.args).toMatchObject({ budget_id: B, 'updated_at.gt': '2026-10-26T00:08:00.000Z', limit: 1000 })
    expect(m.callsTo('v_transactions').map((c) => c.args)).toEqual([
      { budget_id: B, is_split: true, limit: 1000 }, { budget_id: B, id: ['a', 'd'], limit: 2 }])
    expect(pool.rows.map((r) => `${r.id}:${r.payee_name}`)).toEqual(['d:d', 'c:c', 'a:renamed'])
    expect(pool).toMatchObject({ syncedAt: '2026-10-26T00:12:30.000Z', loadedAt: 1_000 })
  })

  test('nothing changed: the same pool, two short reads', async () => {
    const m = mockDb({}, { transactions: { data: [] }, v_transactions: { data: [] } })
    expect(await fetchSearchPool(m.db, B, previous, 2_000)).toBe(previous)
    expect(m.calls).toHaveLength(2)
  })

  test('the overlap\'s rows held at their stamp are not read again; a split whose line changed is', async () => {
    const split = (category: string) => row('s', '2026-10-24', { is_split: true, updated_at: '2026-10-26T00:05:00.000Z',
      lines: [{ id: 'l1', amount: -100, amount_budget: -100, category_id: category, category_name: category, transfer_id: null,
        transfer_account_name: null, memo: null }] })
    const held: SearchPool = { ...previous, rows: [row('c', '2026-10-25', { updated_at: '2026-10-26T00:09:00.000Z' }), split('none')] }
    const unchanged = mockDb({}, {
      transactions: { data: [{ id: 'c', deleted_at: null, updated_at: '2026-10-26T00:09:00.000Z' }] },
      v_transactions: { data: [split('none')] },
    })
    expect(await fetchSearchPool(unchanged.db, B, held, 2_000)).toBe(held)
    const categorised = mockDb({}, {
      transactions: { data: [{ id: 'c', deleted_at: null, updated_at: '2026-10-26T00:09:00.000Z' }] },
      v_transactions: { data: [split('groceries')] },
    })
    const pool = await fetchSearchPool(categorised.db, B, held, 2_000)
    expect(pool.rows.find((r) => r.id === 's')!.lines![0]!.category_id).toBe('groceries')
    expect(pool.rows.find((r) => r.id === 'c')).toBe(held.rows[0])
    // only the splits' lines were read: c is held at its stamp
    expect(categorised.callsTo('v_transactions')).toHaveLength(1)
  })

  test('the splits\' lines are paged by id; a split not held yet is read whole', async () => {
    const page = Array.from({ length: 1000 }, (_, i) => ({ id: `s${String(i).padStart(4, '0')}`, lines: [] }))
    const m = mockDb({}, {
      transactions: { data: [] },
      v_transactions: (args) => ({ data: args.id ? [row('s0999', '2026-10-01', { is_split: true })]
        : args['id.gt'] ? [{ id: 'zz', lines: [] }] : page }),
    })
    const held: SearchPool = { ...previous, rows: page.slice(0, 999).map((x) => row(x.id, '2026-10-01', { is_split: true, lines: [] })) }
    const pool = await fetchSearchPool(m.db, B, held, 2_000)
    const reads = m.callsTo('v_transactions').map((c) => c.args)
    expect(reads[0]).toEqual({ budget_id: B, is_split: true, limit: 1000 })
    expect(reads[1]).toEqual({ budget_id: B, is_split: true, 'id.gt': 's0999', limit: 1000 })
    // s0999 and zz were not held: read whole (zz is gone from the history by then)
    expect(reads[2]).toMatchObject({ id: ['s0999', 'zz'] })
    expect(pool.rows).toHaveLength(1000)
  })

  test('an old pool, a page of changes, or an empty budget is read in full again', async () => {
    const full = () => mockDb({}, {
      transactions: (args) => ({ data: args.limit === 1 ? [{ updated_at: '2026-10-26T01:00:00Z' }]
        : Array.from({ length: 1000 }, (_, i) => ({ id: `x${i}`, deleted_at: null, updated_at: '2026-10-26T00:30:00Z' })) }),
      v_transactions: { data: [row('a', '2026-10-01')] },
    })
    const cases: [SearchPool, number][] = [[previous, 1_000 + SEARCH_POOL_FRESH_MS], [previous, 2_000],
      [{ ...previous, rows: [], syncedAt: null }, 2_000]]
    for (const [prev, now] of cases) {
      const m = full()
      const pool = await fetchSearchPool(m.db, B, prev, now)
      expect(pool).toMatchObject({ rows: [{ id: 'a' }], syncedAt: '2026-10-26T01:00:00Z', loadedAt: now })
      expect(m.callsTo('v_transactions').every((c) => c.args.id === undefined)).toBe(true)
    }
  })
})

test('row states are read 200 ids at a time', async () => {
  const m = mockDb({}, { v_transactions: (args) => ({ data: (args.id as string[]).map((id) => ({ id, version: 1, needs_review: null })) }) })
  const ids = Array.from({ length: 450 }, (_, i) => `t${i}`)
  const states = await fetchRowStates(m.db, B, ids)
  expect(m.callsTo('v_transactions').map((c) => c.args.limit)).toEqual([200, 200, 50])
  expect(states.size).toBe(450)
})
