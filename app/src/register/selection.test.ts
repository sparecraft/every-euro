// The selection's pure parts: ticking with Shift (selection.ts toggled), the category the ticked
// rows share (the bulk picker's tick), which rows a categorise changes (api/register.ts
// planCategorise), and what the notices say (bulk.ts).
import { describe, expect, test } from 'vitest'
import { BulkWriteError, planCategorise } from '../api/register'
import type { RegisterRow } from '../api/types'
import { CONFLICT } from '../lib/errors'
import { approvedWords, bulkErrorWords, categorisedWords, leftOutWords } from './bulk'
import { commonCategory, toggled } from './selection'

const row = (id: string, patch: Partial<RegisterRow> = {}): RegisterRow => ({
  id, date: '2027-02-14', account_id: 'current', account_name: 'Current', on_budget: true, account_currency: 'EUR',
  payee_id: null, payee_name: 'Shop', category_id: 'groceries', category_name: 'Groceries', role: 'activity',
  transfer_id: null, transfer_account_id: null, transfer_account_name: null, amount: -100, amount_budget: -100,
  memo: null, cleared: 'cleared', approved: true, kind: 'normal', is_split: false, lines: null, version: 1, ...patch,
})
const order = ['a', 'b', 'c', 'd', 'e']
const ids = (s: Set<string>) => [...s].sort()

describe('ticking', () => {
  test('a click ticks or unticks one row; Shift gives every row from the last one clicked the same tick', () => {
    expect(ids(toggled(new Set(), order, 'b', null, false))).toEqual(['b'])
    expect(ids(toggled(new Set(['b']), order, 'b', 'b', false))).toEqual([])
    expect(ids(toggled(new Set(['b']), order, 'd', 'b', true))).toEqual(['b', 'c', 'd'])
    // upwards too, and unticking a range
    expect(ids(toggled(new Set(['d']), order, 'a', 'd', true))).toEqual(['a', 'b', 'c', 'd'])
    expect(ids(toggled(new Set(order), order, 'b', 'd', true))).toEqual(['a', 'e'])
    // Shift with nothing clicked before, or the last row no longer shown: one row
    expect(ids(toggled(new Set(), order, 'c', null, true))).toEqual(['c'])
    expect(ids(toggled(new Set(), order, 'c', 'gone', true))).toEqual(['c'])
  })

  test('the shared category: the one every plain row has, else none ticked in the picker', () => {
    expect(commonCategory([row('a'), row('b')])).toBe('groceries')
    expect(commonCategory([row('a', { category_id: null }), row('b', { category_id: null })])).toBe(null)
    expect(commonCategory([row('a'), row('b', { category_id: 'fun' })])).toBe(undefined)
    // splits, transfers and tracking rows don't count
    expect(commonCategory([row('a'), row('b', { is_split: true, category_id: null }), row('c', { transfer_id: 't', category_id: null }),
      row('d', { on_budget: false, category_id: null })])).toBe('groceries')
    expect(commonCategory([row('a', { is_split: true })])).toBe(undefined)
  })
})

describe('a categorise', () => {
  test('changes the plain rows in another category; leaves out splits, transfers and tracking rows, and counts them', () => {
    const plan = planCategorise([
      row('a'), row('b', { category_id: 'fun' }), row('c', { is_split: true }), row('d', { transfer_id: 't' }),
      row('e', { on_budget: false, is_split: true }),
    ], 'fun')
    expect(plan.change.map((r) => r.id)).toEqual(['a'])
    expect(plan.same.map((r) => r.id)).toEqual(['b'])
    expect([plan.splits, plan.transfers, plan.offBudget]).toEqual([1, 1, 1])
  })

  test('what the notices say', () => {
    expect(categorisedWords(1, '🎉 Fun')).toEqual({ text: 'Categorised 1 row as Fun.', undo: '1 row to Fun' })
    expect(categorisedWords(3, null)).toEqual({ text: 'Marked 3 rows Uncategorised.', undo: '3 rows to Uncategorised' })
    expect(leftOutWords({ splits: 0, transfers: 0, offBudget: 0 })).toBe(null)
    expect(leftOutWords({ splits: 2, transfers: 0, offBudget: 0 })).toBe('Left out 2 splits: splits are categorised line by line in the split.')
    expect(leftOutWords({ splits: 1, transfers: 2, offBudget: 1 }))
      .toBe('Left out 1 split, 2 transfers and 1 tracking-account row, which can\'t be categorised together.')
  })
})

describe('an approve and a refusal', () => {
  test('what an approve says', () => {
    expect(approvedWords({ approved: 3, flagged: 0, already: 1 })).toBe('Approved 3 rows.')
    expect(approvedWords({ approved: 1, flagged: 2, already: 0 })).toBe('Approved 1 row. 2 flagged rows wait in Review for a look.')
    expect(approvedWords({ approved: 0, flagged: 1, already: 0 })).toBe('Nothing was approved: 1 flagged row waits in Review for a look.')
    expect(approvedWords({ approved: 0, flagged: 0, already: 2 })).toBe('Those rows are approved already.')
  })

  test('a refusal says nothing changed; a row that could not be put back is named', () => {
    expect(bulkErrorWords(new BulkWriteError('changed', CONFLICT)))
      .toBe('Some of these rows changed a moment ago, so none of them was changed. The register is reloaded; try again.')
    expect(bulkErrorWords(new BulkWriteError('The network is down', undefined))).toBe('The network is down. None of the rows was changed.')
    expect(bulkErrorWords(new BulkWriteError('The network is down', undefined, 1)))
      .toBe('The network is down. 1 row could not be put back; check it.')
  })
})
