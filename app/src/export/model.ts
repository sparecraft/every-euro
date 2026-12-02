// The Export screen's choices as pure functions: which dates a transactions preset covers, which
// months a budget preset covers, which accounts are chosen, and how each reads in words.
import type { AccountBalance } from '../api/types'
import { addMonths, dayLabel, monthOf, monthStart, type IsoDate, type Month } from '../lib/dates'
import { clampRange, monthsIn, rangeLabel, type MonthRange } from '../reports/model'

export type ExportKind = 'transactions' | 'budget' | 'categories'

// Transactions: dates ---------------------------------------------------------------------------

export type DatePreset = 'this-month' | 'last-month' | 'this-year' | 'last-year' | 'all' | 'custom'

export const DATE_PRESETS: { value: DatePreset; label: string }[] = [
  { value: 'this-month', label: 'This month' },
  { value: 'last-month', label: 'Last month' },
  { value: 'this-year', label: 'This year' },
  { value: 'last-year', label: 'Last year' },
  { value: 'all', label: 'All dates' },
  { value: 'custom', label: 'Custom' },
]

/** Inclusive; null: no bound (All dates). */
export interface DateRange {
  from: IsoDate | null
  to: IsoDate | null
}

/** The last day of a month: 2026-02 → 2026-02-28. */
export function monthEnd(month: Month): IsoDate {
  const [y, m] = addMonths(month, 1).split('-').map(Number) as [number, number]
  const last = new Date(Date.UTC(y, m - 1, 0)).getUTCDate()
  return `${month}-${String(last).padStart(2, '0')}`
}

const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s)

/** A preset's dates around today: whole months and whole years; a custom range in order. */
export function dateRange(preset: DatePreset, today: IsoDate, custom: DateRange): DateRange {
  const month = monthOf(today)
  const year = Number(today.slice(0, 4))
  switch (preset) {
    case 'this-month': return { from: monthStart(month), to: monthEnd(month) }
    case 'last-month': return { from: monthStart(addMonths(month, -1)), to: monthEnd(addMonths(month, -1)) }
    case 'this-year': return { from: `${year}-01-01`, to: `${year}-12-31` }
    case 'last-year': return { from: `${year - 1}-01-01`, to: `${year - 1}-12-31` }
    case 'all': return { from: null, to: null }
    case 'custom': {
      const from = custom.from && isDate(custom.from) ? custom.from : null
      const to = custom.to && isDate(custom.to) ? custom.to : null
      return from && to && from > to ? { from: to, to: from } : { from, to }
    }
  }
}

/** "1 Oct – 31 Oct 2026", "1 Dec 2025 – 31 Jan 2026", "All dates", "From 1 Oct 2026", "Up to 31 Oct 2026". */
export function dateRangeLabel(r: DateRange): string {
  const withYear = (d: IsoDate) => `${dayLabel(d)} ${d.slice(0, 4)}`
  if (r.from && r.to) {
    return r.from.slice(0, 4) === r.to.slice(0, 4) ? `${dayLabel(r.from)} – ${withYear(r.to)}` : `${withYear(r.from)} – ${withYear(r.to)}`
  }
  if (r.from) return `From ${withYear(r.from)}`
  if (r.to) return `Up to ${withYear(r.to)}`
  return 'All dates'
}

// Transactions: accounts ------------------------------------------------------------------------

/** Every account (closed ones too, and any opened later), or the ones ticked. */
export type AccountChoice = 'all' | string[]

/** The accounts as the list shows them: open ones first, closed ones after, each in the budget's order. */
export function accountList(accounts: AccountBalance[]): AccountBalance[] {
  return [...accounts.filter((a) => !a.closed), ...accounts.filter((a) => a.closed)]
}

/** Ticking or unticking one account; ticking the last one left out is All again. */
export function toggleAccount(choice: AccountChoice, id: string, all: string[]): AccountChoice {
  const chosen = new Set(choice === 'all' ? all : choice)
  if (chosen.has(id)) chosen.delete(id)
  else chosen.add(id)
  if (all.every((a) => chosen.has(a))) return 'all'
  return all.filter((a) => chosen.has(a))
}

export function isChosen(choice: AccountChoice, id: string): boolean {
  return choice === 'all' || choice.includes(id)
}

/** What the read filters by: null for all. */
export function accountFilter(choice: AccountChoice): string[] | null {
  return choice === 'all' ? null : choice
}

/** "All accounts", "2 of 6 accounts", "No accounts" (nothing to export). */
export function accountsLabel(choice: AccountChoice, count: number): string {
  if (choice === 'all') return 'All accounts'
  if (choice.length === 0) return 'No accounts'
  if (choice.length === 1) return `1 of ${count} accounts`
  return `${choice.length} of ${count} accounts`
}

// Budget: months ---------------------------------------------------------------------------------

export type MonthPreset = 'this-month' | 'last-month' | 'this-year' | 'last-year' | 'last-12' | 'custom'

export const MONTH_PRESETS: { value: MonthPreset; label: string }[] = [
  { value: 'this-month', label: 'This month' },
  { value: 'last-month', label: 'Last month' },
  { value: 'this-year', label: 'This year' },
  { value: 'last-year', label: 'Last year' },
  { value: 'last-12', label: '12 months' },
  { value: 'custom', label: 'Custom' },
]

/** A preset's months, never after the current one (the budget has no later months yet). */
export function monthRange(preset: MonthPreset, current: Month, custom: MonthRange): MonthRange {
  const year = current.slice(0, 4)
  switch (preset) {
    case 'this-month': return { from: current, to: current }
    case 'last-month': return { from: addMonths(current, -1), to: addMonths(current, -1) }
    case 'this-year': return { from: `${year}-01`, to: current }
    case 'last-year': return { from: `${Number(year) - 1}-01`, to: `${Number(year) - 1}-12` }
    case 'last-12': return { from: addMonths(current, -11), to: current }
    case 'custom': return clampRange(custom, current)
  }
}

export { monthsIn, rangeLabel }

/** "1 month", "10 months" */
export function monthsCount(r: MonthRange): string {
  const n = monthsIn(r).length
  return n === 1 ? '1 month' : `${n} months`
}
