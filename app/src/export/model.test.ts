// Export's choices (model.ts): the dates of each preset, the months of each, the accounts ticked.
import { describe, expect, test } from 'vitest'
import type { AccountBalance } from '../api/types'
import {
  accountFilter, accountList, accountsLabel, dateRange, dateRangeLabel, isChosen, monthEnd, monthRange, monthsCount, toggleAccount,
} from './model'

const none = { from: null, to: null }

describe('dates', () => {
  test('whole months and whole years around today', () => {
    expect(dateRange('this-month', '2026-10-23', none)).toEqual({ from: '2026-10-01', to: '2026-10-31' })
    expect(dateRange('last-month', '2026-03-05', none)).toEqual({ from: '2026-02-01', to: '2026-02-28' })
    expect(dateRange('last-month', '2026-01-15', none)).toEqual({ from: '2025-12-01', to: '2025-12-31' })
    expect(dateRange('this-year', '2026-10-23', none)).toEqual({ from: '2026-01-01', to: '2026-12-31' })
    expect(dateRange('last-year', '2026-10-23', none)).toEqual({ from: '2025-01-01', to: '2025-12-31' })
    expect(dateRange('all', '2026-10-23', none)).toEqual(none)
    expect(monthEnd('2028-02')).toBe('2028-02-29')
  })

  test('a custom range in order; a cleared field is no bound', () => {
    expect(dateRange('custom', '2026-10-23', { from: '2026-10-20', to: '2026-09-01' })).toEqual({ from: '2026-09-01', to: '2026-10-20' })
    expect(dateRange('custom', '2026-10-23', { from: '', to: '2026-09-01' })).toEqual({ from: null, to: '2026-09-01' })
  })

  test('in words', () => {
    expect(dateRangeLabel({ from: '2026-10-01', to: '2026-10-31' })).toBe('1 Oct – 31 Oct 2026')
    expect(dateRangeLabel({ from: '2025-12-01', to: '2026-01-31' })).toBe('1 Dec 2025 – 31 Jan 2026')
    expect(dateRangeLabel(none)).toBe('All dates')
    expect(dateRangeLabel({ from: '2026-10-01', to: null })).toBe('From 1 Oct 2026')
  })
})

describe('months', () => {
  const custom = { from: '2026-12', to: '2026-03' }
  test('presets never pass the current month; a custom range is put in order', () => {
    expect(monthRange('this-year', '2026-10', custom)).toEqual({ from: '2026-01', to: '2026-10' })
    expect(monthRange('last-year', '2026-10', custom)).toEqual({ from: '2025-01', to: '2025-12' })
    expect(monthRange('last-12', '2026-10', custom)).toEqual({ from: '2025-11', to: '2026-10' })
    expect(monthRange('custom', '2026-10', custom)).toEqual({ from: '2026-03', to: '2026-10' })
    expect(monthsCount({ from: '2026-01', to: '2026-10' })).toBe('10 months')
    expect(monthsCount({ from: '2026-10', to: '2026-10' })).toBe('1 month')
  })
})

describe('accounts', () => {
  const a = (account_id: string, closed = false) => ({ account_id, closed } as AccountBalance)
  const ids = ['a', 'b', 'c']

  test('open accounts first, closed ones after', () => {
    expect(accountList([a('x', true), a('a'), a('b')]).map((x) => x.account_id)).toEqual(['a', 'b', 'x'])
  })

  test('unticking one of all leaves the others; ticking the last one back is all again', () => {
    const two = toggleAccount('all', 'b', ids)
    expect(two).toEqual(['a', 'c'])
    expect(isChosen(two, 'b')).toBe(false)
    expect(accountFilter(two)).toEqual(['a', 'c'])
    expect(accountsLabel(two, 3)).toBe('2 of 3 accounts')
    expect(toggleAccount(two, 'b', ids)).toBe('all')
    expect(accountFilter('all')).toBe(null)
    expect(accountsLabel('all', 3)).toBe('All accounts')
    expect(accountsLabel([], 3)).toBe('No accounts')
  })
})
