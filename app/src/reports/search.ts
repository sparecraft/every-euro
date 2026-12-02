// What a report's address may carry, kept apart from the reports themselves so the router (in the
// first bundle) reads it without loading Reports: which report, its months as a preset or a custom
// range (?range=last-3; ?range=custom&from=2026-01&to=2026-06), and the categories the spending
// reports count (?cats=…, reports/categorySelection.ts; none for all of them).
import type { Month } from '../lib/dates'

export const REPORT_KEYS = ['breakdown', 'trends', 'net-worth', 'income-expense'] as const
export type ReportKey = (typeof REPORT_KEYS)[number]

export const PRESET_KEYS = ['this-month', 'last-month', 'last-3', 'last-6', 'ytd', 'last-12'] as const
export type Preset = (typeof PRESET_KEYS)[number] | 'custom'

export function isReportKey(value: unknown): value is ReportKey {
  return (REPORT_KEYS as readonly unknown[]).includes(value)
}

export function isPreset(value: unknown): value is Preset {
  return value === 'custom' || (PRESET_KEYS as readonly unknown[]).includes(value)
}

export interface RangeSearch {
  range?: Preset
  from?: Month
  to?: Month
}

export interface ReportSearch extends RangeSearch {
  /**
   * The categories counted, shared by Spending breakdown, Spending trends and Income v expense:
   * `none`, the ids counted joined by dots (`a.b.c`), or all but some (`-a.b`), whichever is
   * shorter; absent (or `all`) for every category.
   */
  cats?: string
}

const isMonthText = (v: unknown): v is Month => typeof v === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v)

/** The router's validateSearch for Reports: anything unknown is dropped; a custom range needs both ends. */
export function rangeSearch(search: Record<string, unknown>): RangeSearch {
  if (search.range === 'custom') {
    return isMonthText(search.from) && isMonthText(search.to) ? { range: 'custom', from: search.from, to: search.to } : {}
  }
  return isPreset(search.range) ? { range: search.range } : {}
}

// a category id (a uuid; plain words in tests), never a dot, a comma or a leading minus
const ID = '[A-Za-z0-9_][A-Za-z0-9_-]*'
const CATS = new RegExp(`^(all|none|-?${ID}(?:[.,]${ID})*)$`)

/** The categories part of an address, as written; anything malformed is dropped. */
export function catsSearch(value: unknown): string | undefined {
  // a lone numeric id comes back from the address as a number
  const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : value
  return typeof text === 'string' && text.length <= 8000 && CATS.test(text) ? text : undefined
}

/** The router's validateSearch for Reports: the range and the categories. */
export function reportSearch(search: Record<string, unknown>): ReportSearch {
  const cats = catsSearch(search.cats)
  return cats === undefined ? rangeSearch(search) : { ...rangeSearch(search), cats }
}

// The categories chosen last in this tab, per budget: an address without them (the tab bar's
// Reports, a link from Accounts) opens with the same choice, as it does within Reports. Session
// storage, so a new tab or a new day starts with every category; unavailable storage only means
// the choice is not remembered.
const KEY = (budgetId: string) => `every-euro:report-cats:${budgetId}`

export function recallCats(budgetId: string): string | undefined {
  try {
    return catsSearch(sessionStorage.getItem(KEY(budgetId)))
  } catch {
    return undefined
  }
}

export function rememberCats(budgetId: string, cats: string | undefined): void {
  try {
    if (cats === undefined || cats === 'all') sessionStorage.removeItem(KEY(budgetId))
    else sessionStorage.setItem(KEY(budgetId), cats)
  } catch {
    /* not available */
  }
}
