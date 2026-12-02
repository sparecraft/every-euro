// The shape of Reports, computed from what the server sends (data-model.md §5 "Report views"):
// month ranges, spending per group and category, monthly trends with an Other series, net worth
// per month, and the Income v Expense table. No budget number is made here; the views' cents are
// only filtered, summed and divided for averages and percentages.
//
// Spending is a category's activity turned positive: a category's refunds net off inside it, per
// month in Trends and over the whole range in Breakdown, and a category with more coming back than
// going out is counted as refunds, never as negative spending. Colours follow the thing, not its
// rank on screen: the seven biggest spenders of the months read (the last twelve, unless a custom
// range reaches further) take the seven chart colours in order, so a group keeps its colour across
// presets and between Breakdown and Trends; the rest share Other's grey. With only some categories
// counted (the Categories filter, categorySelection.ts) the colours go to the biggest of those.
import type { IncomeRow, NetWorthMonthRow, TrendRow } from '../api/reports'
import type { Category, CategoryGroup } from '../api/types'
import { addMonths, monthOf, monthsBetween, type Month } from '../lib/dates'
import type { Preset, ReportKey } from './search'

export { isPreset, isReportKey, type Preset, type ReportKey } from './search'

// Reports and ranges ---------------------------------------------------------------------------

/** short: the tabs' words on a tablet (without their icons), where the full ones do not fit in a row */
export const REPORTS: { key: ReportKey; title: string; short: string }[] = [
  { key: 'breakdown', title: 'Spending breakdown', short: 'Breakdown' },
  { key: 'trends', title: 'Spending trends', short: 'Trends' },
  { key: 'net-worth', title: 'Net worth', short: 'Net worth' },
  { key: 'income-expense', title: 'Income v expense', short: 'Income v expense' },
]

/** label: the menu's words; chip: the phone's shorter ones */
export const PRESETS: { value: Exclude<Preset, 'custom'>; label: string; chip: string }[] = [
  { value: 'this-month', label: 'This month', chip: 'This month' },
  { value: 'last-month', label: 'Last month', chip: 'Last month' },
  { value: 'last-3', label: 'Last 3 months', chip: '3 months' },
  { value: 'last-6', label: 'Last 6 months', chip: '6 months' },
  { value: 'ytd', label: 'Year to date', chip: 'This year' },
  { value: 'last-12', label: 'Last 12 months', chip: '12 months' },
]

/** Each report's first range. */
export const DEFAULT_PRESET: Record<ReportKey, Exclude<Preset, 'custom'>> = {
  breakdown: 'this-month', trends: 'last-6', 'net-worth': 'last-12', 'income-expense': 'last-6',
}

export interface MonthRange {
  from: Month
  to: Month
}

/** A preset's months, the current month included (a range ends with it unless it says "last month"). */
export function presetRange(preset: Exclude<Preset, 'custom'>, current: Month): MonthRange {
  switch (preset) {
    case 'this-month': return { from: current, to: current }
    case 'last-month': return { from: addMonths(current, -1), to: addMonths(current, -1) }
    case 'last-3': return { from: addMonths(current, -2), to: current }
    case 'last-6': return { from: addMonths(current, -5), to: current }
    case 'ytd': return { from: `${current.slice(0, 4)}-01`, to: current }
    case 'last-12': return { from: addMonths(current, -11), to: current }
  }
}

/**
 * A custom range in order, inside the last five years (the months the pickers offer, so an old
 * address never shows a range the pickers cannot name): never after the current month, never
 * before the month 59 months back.
 */
export function clampRange(r: MonthRange, current: Month): MonthRange {
  const earliest = addMonths(current, -59)
  let from = r.from <= r.to ? r.from : r.to
  let to = r.from <= r.to ? r.to : r.from
  if (to > current) to = current
  if (to < earliest) to = earliest
  if (from < earliest) from = earliest
  if (from > to) from = to
  return { from, to }
}

export function monthsIn(r: MonthRange): Month[] {
  const n = monthsBetween(r.from, r.to)
  return Array.from({ length: n + 1 }, (_, i) => addMonths(r.from, i))
}

const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November',
  'December']

/** "Oct" */
export function monthShort(m: Month): string {
  return SHORT[Number(m.slice(5, 7)) - 1]!
}

/** "October 2026" */
export function monthLong(m: Month): string {
  return `${LONG[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`
}

/** "Oct 2026" */
export function monthShortYear(m: Month): string {
  return `${monthShort(m)} ${m.slice(0, 4)}`
}

/** "October 2026", "Aug – Oct 2026", "Nov 2025 – Oct 2026" */
export function rangeLabel(r: MonthRange): string {
  if (r.from === r.to) return monthLong(r.from)
  if (r.from.slice(0, 4) === r.to.slice(0, 4)) return `${monthShort(r.from)} – ${monthShortYear(r.to)}`
  return `${monthShortYear(r.from)} – ${monthShortYear(r.to)}`
}

/**
 * The months a report reads for a range: the last twelve (thirteen for net worth, whose change
 * starts from the month before the range) when the range fits in them, so switching presets reads
 * nothing new; otherwise the range itself (and its month before).
 */
export function fetchWindow(r: MonthRange, current: Month, before = 0): MonthRange {
  const window = { from: addMonths(current, -11 - before), to: current }
  const from = addMonths(r.from, -before)
  return from >= window.from && r.to <= window.to ? window : { from, to: r.to }
}

// Arithmetic ------------------------------------------------------------------------------------

/** a ÷ n to the cent, half away from zero (budget-rules.md §1). */
export function divide(a: number, n: number): number {
  if (n === 0) return 0
  return Math.sign(a) * Math.sign(n) * Math.round(Math.abs(a) / Math.abs(n))
}

/** part as a percentage of whole (0 when whole is 0); not rounded. */
export function percentOf(part: number, whole: number): number {
  return whole === 0 ? 0 : (part / whole) * 100
}

/**
 * Whole percentages of the amounts that add up to exactly 100, so a list of shares never says
 * 99% or 101% (the largest remainder method): each share is rounded down, and the points still
 * missing go one each to the largest remainders, a tie to the larger amount, then to the earlier
 * one. All 0 when the amounts add up to nothing. Integer arithmetic on cents, so exact.
 */
export function wholeShares(amounts: number[]): number[] {
  const total = amounts.reduce((s, a) => s + a, 0)
  if (total <= 0) return amounts.map(() => 0)
  const parts = amounts.map((a, i) => {
    let floor = Math.floor((a * 100) / total)
    let rest = a * 100 - floor * total
    if (rest < 0) { floor -= 1; rest += total }
    if (rest >= total) { floor += 1; rest -= total }
    return { i, a, floor, rest }
  })
  let missing = 100 - parts.reduce((s, p) => s + p.floor, 0)
  const shares = parts.map((p) => p.floor)
  for (const p of [...parts].sort((x, y) => y.rest - x.rest || y.a - x.a || x.i - y.i)) {
    if (missing <= 0) break
    shares[p.i]! += 1
    missing -= 1
  }
  return shares
}

/** A whole share as said: "26%", "<1%" for a sliver that rounds to nothing, "0%" for nothing. */
export function formatShare(share: number, amount: number): string {
  return share === 0 && amount > 0 ? '<1%' : `${share}%`
}

/** The slices with their whole shares (wholeShares), in the order given. */
function withShares<T extends { amount: number }>(items: T[]): (T & { share: number })[] {
  const shares = wholeShares(items.map((x) => x.amount))
  return items.map((x, i) => ({ ...x, share: shares[i]! }))
}

const monthKey = (iso: string): Month => monthOf(iso)
const inRange = (m: Month, r: MonthRange) => m >= r.from && m <= r.to

// Colours ---------------------------------------------------------------------------------------

export const SLOTS = 7
/** 1–7 for a chart colour, 0 for Other's grey */
export type Slot = number

/** Slots 1–7 for the biggest amounts, in order (ties by name); everything else gets 0. */
export function colourSlots(amounts: Map<string, number>, names: Map<string, string> = new Map()): Map<string, Slot> {
  const ranked = [...amounts.entries()].filter(([, a]) => a > 0)
    .sort((x, y) => y[1] - x[1] || (names.get(x[0]) ?? x[0]).localeCompare(names.get(y[0]) ?? y[0]))
  return new Map(ranked.map(([k], i) => [k, i < SLOTS ? i + 1 : 0]))
}

// Spending --------------------------------------------------------------------------------------

export type Dimension = 'group' | 'category'

export const NO_GROUP = 'No group'

export interface SpendFilter {
  /** count hidden categories too */
  hidden: boolean
  /** the categories counted (the Categories filter); null or absent: every category */
  categories?: ReadonlySet<string> | null
}

/** Whether a row counts under the filter: hidden only when asked, and among the categories chosen. */
export function counts(row: TrendRow, filter: SpendFilter): boolean {
  return (!row.hidden || filter.hidden) && (!filter.categories || filter.categories.has(row.category_id))
}

/**
 * The rows with a category of a hidden group marked hidden too, as the budget screen counts it
 * (v_category_trends carries only the category's own flag, and hiding a group leaves its
 * categories' flags as they were).
 */
export function withHiddenGroups(rows: TrendRow[], categories: Category[], groups: CategoryGroup[]): TrendRow[] {
  const hiddenGroups = new Set(groups.filter((g) => g.hidden).map((g) => g.id))
  const inHidden = new Set(categories.filter((c) => c.group_id !== null && hiddenGroups.has(c.group_id)).map((c) => c.id))
  if (inHidden.size === 0) return rows
  return rows.map((r) => (!r.hidden && inHidden.has(r.category_id) ? { ...r, hidden: true } : r))
}

/** What a row is grouped under. */
export function keyOf(row: TrendRow, by: Dimension): string {
  return by === 'group' ? `g:${row.group_name ?? NO_GROUP}` : `c:${row.category_id}`
}

export function nameOf(row: TrendRow, by: Dimension): string {
  return by === 'group' ? row.group_name ?? NO_GROUP : row.category_name
}

/**
 * Each group's (or category's) spending over all the months read, hidden categories included,
 * per category and month: the basis of the colours, so they do not move with the range or the
 * hidden toggle. Only the categories chosen count, so a few chosen ones get colours of their own.
 */
export function colourBasis(rows: TrendRow[], by: Dimension, categories: ReadonlySet<string> | null = null): Map<string, Slot> {
  const amounts = new Map<string, number>()
  const names = new Map<string, string>()
  for (const { row: r, amount } of netted(rows, () => true, { hidden: true, categories })) {
    if (amount >= 0) continue
    const k = keyOf(r, by)
    amounts.set(k, (amounts.get(k) ?? 0) - amount)
    names.set(k, nameOf(r, by))
  }
  return colourSlots(amounts, names)
}

export interface Slice {
  key: string
  name: string
  /** cents spent, above 0 */
  amount: number
  /** of the total spent, unrounded (a bar's length) */
  percent: number
  /** the same as a whole number, the slices' shares adding up to exactly 100 (what is shown) */
  share: number
  slot: Slot
  /** the categories under a group slice */
  categories?: Slice[]
}

export interface Breakdown {
  total: number
  slices: Slice[]
  /** money that came back in categories with more refunds than spending */
  refunds: number
  refundCategories: number
}

/**
 * Spending in a range by group (each with its categories) or by category, biggest first. A
 * category's activity nets over the whole range; one that comes out positive is refunds.
 */
export function spendingBreakdown(rows: TrendRow[], range: MonthRange, by: Dimension, filter: SpendFilter,
  slots: Map<string, Slot>): Breakdown {
  const net = new Map<string, { row: TrendRow; amount: number }>()
  for (const r of rows) {
    if (!inRange(monthKey(r.month), range) || !counts(r, filter)) continue
    const e = net.get(r.category_id)
    if (e) e.amount += r.activity
    else net.set(r.category_id, { row: r, amount: r.activity })
  }
  let refunds = 0
  let refundCategories = 0
  const categories: { row: TrendRow; spent: number }[] = []
  for (const { row, amount } of net.values()) {
    if (amount < 0) categories.push({ row, spent: -amount })
    else if (amount > 0) { refunds += amount; refundCategories += 1 }
  }
  const total = categories.reduce((s, c) => s + c.spent, 0)
  const byName = (a: Slice, b: Slice) => b.amount - a.amount || a.name.localeCompare(b.name)
  const slice = (key: string, name: string, amount: number, slot: Slot): Slice =>
    ({ key, name, amount, percent: percentOf(amount, total), share: 0, slot })
  if (by === 'category') {
    const slices = categories.map((c) => slice(keyOf(c.row, 'category'), c.row.category_name, c.spent, slots.get(keyOf(c.row, 'category')) ?? 0))
    return { total, slices: withShares(slices.sort(byName)), refunds, refundCategories }
  }
  const groups = new Map<string, Slice>()
  for (const c of categories) {
    const k = keyOf(c.row, 'group')
    let g = groups.get(k)
    if (!g) {
      g = { ...slice(k, nameOf(c.row, 'group'), 0, slots.get(k) ?? 0), categories: [] }
      groups.set(k, g)
    }
    g.amount += c.spent
    g.categories!.push(slice(keyOf(c.row, 'category'), c.row.category_name, c.spent, 0))
  }
  // a group's categories carry their shares of the group, as its drill-down shows them
  const slices = [...groups.values()].map((g) => ({ ...g, percent: percentOf(g.amount, total), categories: withShares(g.categories!.sort(byName)) }))
  return { total, slices: withShares(slices.sort(byName)), refunds, refundCategories }
}

/**
 * A group's categories as their own breakdown (the drill-down): percentages of the group, colours
 * by the categories' own order inside it.
 */
export function drillDown(group: Slice): Breakdown {
  const ranked = colourSlots(new Map((group.categories ?? []).map((c) => [c.key, c.amount])),
    new Map((group.categories ?? []).map((c) => [c.key, c.name])))
  const slices = (group.categories ?? []).map((c) => ({ ...c, percent: percentOf(c.amount, group.amount), slot: ranked.get(c.key) ?? 0 }))
  return { total: group.amount, slices: withShares(slices), refunds: 0, refundCategories: 0 }
}

/**
 * A donut segment's share as the list beside it adds up: a slice's own, and for Other the sum
 * of the grey slices' shares, so the middle of the ring never disagrees with the list.
 */
export function segmentShare(slices: Slice[], key: string): { share: number; amount: number } {
  if (key === 'other') {
    const grey = slices.filter((s) => s.slot === 0)
    return { share: grey.reduce((n, s) => n + s.share, 0), amount: grey.reduce((n, s) => n + s.amount, 0) }
  }
  const s = slices.find((x) => x.key === key)
  return { share: s?.share ?? 0, amount: s?.amount ?? 0 }
}

export interface Segment {
  key: string
  name: string
  amount: number
  slot: Slot
}

/**
 * The donut's (or the bar's) segments: each coloured slice biggest first, the order of the list
 * beside it, then one Other for the grey ones.
 */
export function segments(slices: Slice[]): Segment[] {
  const coloured = slices.filter((s) => s.slot > 0).sort((a, b) => b.amount - a.amount || a.slot - b.slot)
  const rest = slices.filter((s) => s.slot === 0).reduce((n, s) => n + s.amount, 0)
  const out: Segment[] = coloured.map((s) => ({ key: s.key, name: s.name, amount: s.amount, slot: s.slot }))
  if (rest > 0) out.push({ key: 'other', name: 'Other', amount: rest, slot: 0 })
  return out
}

export interface Series {
  key: string
  name: string
  slot: Slot
  /** spending per month, 0 or more */
  values: number[]
  total: number
}

/** Each category's activity per month, netted (the view sends one row per category and month already). */
function netted(rows: TrendRow[], keep: (m: Month) => boolean, filter: SpendFilter): { row: TrendRow; amount: number }[] {
  const out = new Map<string, { row: TrendRow; amount: number }>()
  for (const r of rows) {
    if (!keep(monthKey(r.month)) || !counts(r, filter)) continue
    const k = `${r.category_id}:${r.month}`
    const e = out.get(k)
    if (e) e.amount += r.activity
    else out.set(k, { row: r, amount: r.activity })
  }
  return [...out.values()]
}

export interface Trends {
  months: Month[]
  /** bottom to top: the coloured series in colour order, then Other */
  series: Series[]
  totals: number[]
  total: number
  /** per month over the range's months, to the cent */
  average: number
}

/**
 * Spending per month by group or category. A category's activity nets inside each month; a month
 * where more came back than went out counts as nothing spent.
 */
export function spendingTrends(rows: TrendRow[], range: MonthRange, by: Dimension, filter: SpendFilter,
  slots: Map<string, Slot>): Trends {
  const months = monthsIn(range)
  const index = new Map(months.map((m, i) => [m, i]))
  const series = new Map<string, Series>()
  const other: Series = { key: 'other', name: 'Other', slot: 0, values: months.map(() => 0), total: 0 }
  for (const { row: r, amount } of netted(rows, (m) => index.has(m), filter)) {
    if (amount >= 0) continue
    const i = index.get(monthKey(r.month))!
    const k = keyOf(r, by)
    const slot = slots.get(k) ?? 0
    let s = slot > 0 ? series.get(k) : other
    if (!s) {
      s = { key: k, name: nameOf(r, by), slot, values: months.map(() => 0), total: 0 }
      series.set(k, s)
    }
    s.values[i]! += -amount
    s.total += -amount
  }
  const list = [...series.values()].sort((a, b) => a.slot - b.slot)
  if (other.total > 0) list.push(other)
  const totals = months.map((_, i) => list.reduce((n, s) => n + s.values[i]!, 0))
  const total = totals.reduce((n, t) => n + t, 0)
  return { months, series: list, totals, total, average: divide(total, months.length) }
}

// Net worth -------------------------------------------------------------------------------------

export interface NetWorthPoint {
  month: Month
  /** positive balances */
  assets: number
  /** negative balances, 0 or less */
  debts: number
  net: number
}

export interface NetWorthHistory {
  points: NetWorthPoint[]
  /** the month before the range, the start of the change; null when nothing was read for it */
  before: NetWorthPoint | null
  last: NetWorthPoint
  change: number
  /** of the starting net worth's size; null when it started at nothing */
  changePercent: number | null
}

/** Accounts a person can leave out of the history (closed ones last). */
export function netWorthAccounts(rows: NetWorthMonthRow[]): { id: string; name: string; closed: boolean; onBudget: boolean }[] {
  const seen = new Map<string, { id: string; name: string; closed: boolean; onBudget: boolean }>()
  for (const r of rows) seen.set(r.account_id, { id: r.account_id, name: r.account_name, closed: r.closed, onBudget: r.on_budget })
  return [...seen.values()].sort((a, b) => Number(a.closed) - Number(b.closed) || Number(b.onBudget) - Number(a.onBudget)
    || a.name.localeCompare(b.name))
}

export function netWorthHistory(rows: NetWorthMonthRow[], range: MonthRange, excluded: ReadonlySet<string> = new Set()): NetWorthHistory {
  const sum = (month: Month): NetWorthPoint => {
    let assets = 0
    let debts = 0
    for (const r of rows) {
      if (monthKey(r.month) !== month || excluded.has(r.account_id)) continue
      if (r.balance_budget > 0) assets += r.balance_budget
      else debts += r.balance_budget
    }
    return { month, assets, debts, net: assets + debts }
  }
  const points = monthsIn(range).map(sum)
  const prior = addMonths(range.from, -1)
  const before = rows.some((r) => monthKey(r.month) === prior) ? sum(prior) : null
  const last = points[points.length - 1]!
  const start = before ?? points[0]!
  const change = last.net - start.net
  return { points, before, last, change, changePercent: start.net === 0 ? null : (change / Math.abs(start.net)) * 100 }
}

// Income v expense ------------------------------------------------------------------------------

export interface Line {
  key: string
  name: string
  values: number[]
  total: number
  average: number
}

export interface ExpenseGroup {
  key: string
  name: string
  categories: Line[]
  subtotal: Line
}

export interface IncomeExpense {
  months: Month[]
  income: Line[]
  incomeTotal: Line
  groups: ExpenseGroup[]
  expenseTotal: Line
  net: Line
}

const KIND_NAMES: Record<string, string> = {
  starting_balance: 'Starting balances',
  reconciliation_adjustment: 'Reconciliation adjustments',
  balance_adjustment: 'Balance adjustments',
  fx_adjustment: 'Currency adjustments',
}

/** Where an income row comes from: its payee, else what kind of row it is. */
function source(r: IncomeRow): { key: string; name: string } {
  if (r.kind !== 'normal' && KIND_NAMES[r.kind]) return { key: `k:${r.kind}`, name: KIND_NAMES[r.kind]! }
  if (r.payee_id) return { key: `p:${r.payee_id}`, name: r.payee_name ?? 'Unnamed payee' }
  return { key: 'p:none', name: 'No payee' }
}

/** The budget's own order of groups and categories (sort orders), else by name. */
export interface Order {
  group: (name: string) => number
  category: (id: string) => number
}

function line(key: string, name: string, values: number[]): Line {
  const total = values.reduce((n, v) => n + v, 0)
  return { key, name, values, total, average: divide(total, values.length) }
}

const add = (a: number[], b: number[]) => a.map((v, i) => v + b[i]!)

/**
 * Income by source and spending by group and category per month, as activity (spending negative,
 * refunds positive), with each group's subtotal, the totals and net income. Sources and categories
 * with nothing in the range are left out. The filter narrows the spending only: income is by
 * payee, not by category.
 */
export function incomeExpense(income: IncomeRow[], trends: TrendRow[], range: MonthRange, filter: SpendFilter,
  order?: Order): IncomeExpense {
  const months = monthsIn(range)
  const index = new Map(months.map((m, i) => [m, i]))
  const zeros = () => months.map(() => 0)

  const sources = new Map<string, { name: string; values: number[] }>()
  for (const r of income) {
    const i = index.get(monthKey(r.month))
    if (i === undefined || r.amount_budget === 0) continue
    const s = source(r)
    let e = sources.get(s.key)
    if (!e) { e = { name: s.name, values: zeros() }; sources.set(s.key, e) }
    e.values[i]! += r.amount_budget
  }
  const incomeLines = [...sources.entries()].map(([k, e]) => line(k, e.name, e.values))
    .filter((l) => l.values.some((v) => v !== 0))
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))

  const groups = new Map<string, { name: string; categories: Map<string, { name: string; values: number[] }> }>()
  for (const r of trends) {
    const i = index.get(monthKey(r.month))
    if (i === undefined || !counts(r, filter) || r.activity === 0) continue
    const gk = keyOf(r, 'group')
    let g = groups.get(gk)
    if (!g) { g = { name: nameOf(r, 'group'), categories: new Map() }; groups.set(gk, g) }
    let c = g.categories.get(r.category_id)
    if (!c) { c = { name: r.category_name, values: zeros() }; g.categories.set(r.category_id, c) }
    c.values[i]! += r.activity
  }
  const expenseGroups: ExpenseGroup[] = [...groups.entries()].map(([gk, g]) => {
    const categories = [...g.categories.entries()].map(([id, c]) => line(`c:${id}`, c.name, c.values))
      .sort((a, b) => (order ? order.category(a.key.slice(2)) - order.category(b.key.slice(2)) : 0) || a.name.localeCompare(b.name))
    const subtotal = line(gk, g.name, categories.reduce((v, c) => add(v, c.values), zeros()))
    return { key: gk, name: g.name, categories, subtotal }
  }).sort((a, b) => (order ? order.group(a.name) - order.group(b.name) : 0) || a.name.localeCompare(b.name))

  const incomeTotal = line('income', 'Total income', incomeLines.reduce((v, l) => add(v, l.values), zeros()))
  const expenseTotal = line('expenses', 'Total expenses', expenseGroups.reduce((v, g) => add(v, g.subtotal.values), zeros()))
  const net = line('net', 'Net income', add(incomeTotal.values, expenseTotal.values))
  return { months, income: incomeLines, incomeTotal, groups: expenseGroups, expenseTotal, net }
}

// Axes ------------------------------------------------------------------------------------------

export interface Scale {
  min: number
  max: number
  ticks: number[]
}

/**
 * Round numbers for an axis over [lo, hi] (cents), about `count` intervals, always through 0: steps
 * of 1, 1.5, 2, 2.5, 3, 4, 5, 6 or 8 times a power of ten, so the top tick sits close above the data.
 */
export function niceScale(lo: number, hi: number, count = 4): Scale {
  const min = Math.min(0, lo)
  const max = Math.max(0, hi)
  if (min === max) return { min: 0, max: 10000, ticks: [0, 2500, 5000, 7500, 10000] }
  const raw = (max - min) / count
  const power = 10 ** Math.floor(Math.log10(raw))
  // never under a cent, so a sliver of a range cannot round two ticks onto one
  const step = Math.max(1, [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].map((f) => f * power).find((s) => s >= raw) ?? 10 * power)
  const from = Math.floor(min / step) * step
  const to = Math.ceil(max / step) * step
  const ticks: number[] = []
  for (let v = from; v <= to + step / 2; v += step) ticks.push(Math.round(v))
  return { min: from, max: to, ticks }
}

const compact = new Map<string, Intl.NumberFormat>()

/** "€1.5K", "€250", "-€2K": an axis label in the budget currency. */
export function compactMoney(cents: number, currency = 'EUR'): string {
  let f = compact.get(currency)
  if (!f) {
    f = new Intl.NumberFormat('en-IE', { style: 'currency', currency, notation: 'compact', maximumFractionDigits: 1 })
    compact.set(currency, f)
  }
  return f.format(cents / 100)
}
