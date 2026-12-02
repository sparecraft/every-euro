// The export files, as pure functions of the rows read (api/export.ts). CSV as spreadsheets and
// tools that read YNAB's exports expect it: every field quoted, quotes doubled, lines ending CRLF
// (RFC 4180), and a byte-order mark in front of the file (save.ts) so Excel and Numbers read it as
// UTF-8 (names with é or an emoji). Amounts are the budget currency's, written as YNAB writes them:
// "€1,234.56", outflow and inflow both positive, "€0.00" in the other column; dates DD/MM/YYYY, as
// an en-IE YNAB export has them.
//   transactions  YNAB's register export, column for column: Account, Flag (always empty), Date,
//                 Payee, Category Group/Category, Category Group, Category, Memo, Outflow, Inflow,
//                 Cleared. A transfer's payee is "Transfer : <the other account>". A split is one
//                 row per line, each with the parent's payee (a transfer line's own "Transfer : …")
//                 and memo, the line's memo after it when it has one. When the export takes a
//                 foreign-currency account, a last column Currency has its rows' own amount
//                 ("USD -12.40", negative out); the budget-currency rows leave it empty.
//   budget        YNAB's plan export: Month ("Oct 2026"), Category Group/Category, Category Group,
//                 Category, Assigned, Activity, Available (signed: "-€12.40"), each month's
//                 categories in the budget's order; Uncategorised last, only when it has money.
//   categories    Category Group/Category, Category Group, Category, Hidden (Yes/No), Target (in
//                 words, as the budget screen says it).
// A text field that a spreadsheet would run as a formula (=, +, @, a tab or a return first) gets
// an apostrophe in front, the usual guard against CSV injection; amounts and dates never need it.
import type { ExportRow } from '../api/export'
import type { Target } from '../api/targets'
import type { Category, CategoryGroup, CategoryMonth } from '../api/types'
import { describeTarget } from '../budget/targets'
import type { IsoDate, Month } from '../lib/dates'
import { centsToDecimal, formatCents } from '../lib/money'

export const BOM = '\uFEFF'

export const TRANSACTION_COLUMNS = ['Account', 'Flag', 'Date', 'Payee', 'Category Group/Category', 'Category Group', 'Category',
  'Memo', 'Outflow', 'Inflow', 'Cleared'] as const
export const BUDGET_COLUMNS = ['Month', 'Category Group/Category', 'Category Group', 'Category', 'Assigned', 'Activity',
  'Available'] as const
export const CATEGORY_COLUMNS = ['Category Group/Category', 'Category Group', 'Category', 'Hidden', 'Target'] as const

/** A built file: its text (without the BOM), how many rows it has under the header, and its first rows to show. */
export interface Csv {
  text: string
  rows: number
  header: string[]
  /** the first PREVIEW_ROWS rows, as the file has them */
  preview: string[][]
}

export const PREVIEW_ROWS = 5

function built(header: readonly string[], rows: string[][]): Csv {
  return { text: toCsv(header, rows), rows: rows.length, header: [...header], preview: rows.slice(0, PREVIEW_ROWS) }
}

export function csvField(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

/** Text a spreadsheet would take for a formula, defused with a leading apostrophe. */
export function safeText(value: string | null | undefined): string {
  const s = value ?? ''
  return /^[=+@\t\r]/.test(s) ? `'${s}` : s
}

export function toCsv(header: readonly string[], rows: string[][]): string {
  return [header, ...rows].map((r) => r.map(csvField).join(',')).join('\r\n') + '\r\n'
}

/** 2026-10-04 → 04/10/2026 */
export function ynabDate(date: IsoDate): string {
  const [y, m, d] = date.split('-')
  return `${d}/${m}/${y}`
}

const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** 2026-10 → "Oct 2026", spelled the same in every browser (YNAB's plan export). */
export function ynabMonth(month: Month): string {
  return `${SHORT[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`
}

/** The Outflow and Inflow cells of a signed amount: €12.40 and €0.00, or the other way round. */
export function flowCells(cents: number, currency: string): [outflow: string, inflow: string] {
  const zero = formatCents(0, currency)
  if (cents < 0) return [formatCents(-cents, currency), zero]
  return [zero, formatCents(cents, currency)]
}

/** A foreign-currency amount as its own column has it: "USD -12.40". */
export function nativeCell(cents: number, currency: string): string {
  return `${currency} ${centsToDecimal(cents)}`
}

const CLEARED = { uncleared: 'Uncleared', cleared: 'Cleared', reconciled: 'Reconciled' } as const

interface Names {
  /** "Group: Category", or the category alone without a group */
  full: string
  group: string
  name: string
}

/**
 * Each category's names for the three category columns. The inflow category is YNAB's own
 * "Inflow: Ready to Assign" (group Inflow, category Ready to Assign), whatever it is called here.
 */
export function categoryNames(categories: Category[], groups: CategoryGroup[]): Map<string, Names> {
  const groupName = new Map(groups.map((g) => [g.id, g.name]))
  const out = new Map<string, Names>()
  for (const c of categories) {
    const group = c.is_inflow ? 'Inflow' : (c.group_id ? groupName.get(c.group_id) ?? '' : '')
    const name = c.is_inflow ? 'Ready to Assign' : c.name
    out.set(c.id, { full: group ? `${group}: ${name}` : name, group, name })
  }
  return out
}

function categoryCells(names: Map<string, Names>, id: string | null, fallback: string | null): [string, string, string] {
  if (id === null) return ['', '', '']
  const n = names.get(id) ?? { full: fallback ?? '', group: '', name: fallback ?? '' }
  return [safeText(n.full), safeText(n.group), safeText(n.name)]
}

const transferPayee = (account: string | null) => `Transfer : ${account ?? ''}`

export interface TransactionsContext {
  /** the budget's currency: Outflow and Inflow are in it */
  currency: string
  categories: Category[]
  groups: CategoryGroup[]
}

/** YNAB's register export of the rows read, in their order (oldest first). */
export function transactionsCsv(rows: ExportRow[], ctx: TransactionsContext): Csv {
  const names = categoryNames(ctx.categories, ctx.groups)
  const foreign = rows.some((r) => r.account_currency !== ctx.currency)
  const header = foreign ? [...TRANSACTION_COLUMNS, 'Currency'] : [...TRANSACTION_COLUMNS]
  const out: string[][] = []
  const line = (r: ExportRow, payee: string, category: [string, string, string], memo: string, budget: number, native: number) => {
    const cells = [safeText(r.account_name), '', ynabDate(r.date), safeText(payee), ...category, safeText(memo),
      ...flowCells(budget, ctx.currency), CLEARED[r.cleared]]
    if (foreign) cells.push(r.account_currency === ctx.currency ? '' : nativeCell(native, r.account_currency))
    out.push(cells)
  }
  for (const r of rows) {
    if (r.is_split && r.lines && r.lines.length > 0) {
      for (const l of r.lines) {
        const payee = l.transfer_id ? transferPayee(l.transfer_account_name) : r.payee_name ?? ''
        const memo = [r.memo, l.memo].filter((m) => m && m.trim() !== '').join(' / ')
        line(r, payee, categoryCells(names, l.category_id, l.category_name), memo, l.amount_budget, l.amount)
      }
    } else {
      const payee = r.transfer_id ? transferPayee(r.transfer_account_name ?? r.payee_name) : r.payee_name ?? ''
      line(r, payee, categoryCells(names, r.category_id, r.category_name), r.memo ?? '', r.amount_budget, r.amount)
    }
  }
  return built(header, out)
}

/**
 * The budget's categories in its own order: groups by their order, then each group's categories
 * by theirs; categories whose group is unknown after the groups; the inflow category left out.
 */
export function orderedCategories(categories: Category[], groups: CategoryGroup[]): Category[] {
  const groupRank = new Map([...groups].sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name))
    .map((g, i) => [g.id, i]))
  const rank = (c: Category) => (c.group_id !== null ? groupRank.get(c.group_id) : undefined) ?? groups.length
  return categories.filter((c) => !c.is_inflow)
    .sort((a, b) => rank(a) - rank(b) || a.sort_order - b.sort_order || a.name.localeCompare(b.name))
}

export interface BudgetContext {
  currency: string
  categories: Category[]
  groups: CategoryGroup[]
}

/** YNAB's plan export: each month's categories, months oldest first. */
export function budgetCsv(months: { month: Month; rows: CategoryMonth[] }[], ctx: BudgetContext): Csv {
  const names = categoryNames(ctx.categories, ctx.groups)
  const order = orderedCategories(ctx.categories, ctx.groups)
  const money = (c: number) => formatCents(c, ctx.currency)
  const out: string[][] = []
  for (const { month, rows } of months) {
    const label = ynabMonth(month.slice(0, 7))
    const byId = new Map(rows.map((r) => [r.category_id, r]))
    for (const c of order) {
      const r = byId.get(c.id)
      if (!r) continue
      const [full, group, name] = categoryCells(names, c.id, c.name)
      out.push([label, full, group, name, money(r.assigned), money(r.activity), money(r.available)])
    }
    const none = byId.get(null)
    if (none && (none.assigned !== 0 || none.activity !== 0 || none.available !== 0)) {
      out.push([label, 'Uncategorised', '', 'Uncategorised', money(none.assigned), money(none.activity), money(none.available)])
    }
  }
  return built(BUDGET_COLUMNS, out)
}

/** Every category with its group, whether it is hidden (itself or its group), and its target in words. */
export function categoriesCsv(categories: Category[], groups: CategoryGroup[], targets: Target[]): Csv {
  const names = categoryNames(categories, groups)
  const hiddenGroups = new Set(groups.filter((g) => g.hidden).map((g) => g.id))
  const targetOf = new Map(targets.map((t) => [t.category_id, t]))
  const out = orderedCategories(categories, groups).map((c) => {
    const [full, group, name] = categoryCells(names, c.id, c.name)
    const hidden = c.hidden || (c.group_id !== null && hiddenGroups.has(c.group_id))
    const target = targetOf.get(c.id)
    return [full, group, name, hidden ? 'Yes' : 'No', target ? describeTarget(target) : '']
  })
  return built(CATEGORY_COLUMNS, out)
}

// File names ------------------------------------------------------------------------------------

/** "Alice" → "alice", "Café & Co" → "cafe-co"; nothing left → "budget". */
export function slug(name: string): string {
  const s = name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return s || 'budget'
}

export type FileSpan =
  | { kind: 'transactions'; from: IsoDate | null; to: IsoDate | null; today: IsoDate }
  | { kind: 'budget'; from: Month; to: Month }
  | { kind: 'categories'; today: IsoDate }

/**
 * every-euro-alice-transactions-2026-10-01-to-2026-10-31.csv, …-transactions-all-2026-10-23.csv
 * (every date, as of today), …-budget-2026-01-to-2026-10.csv (…-budget-2026-10.csv for one month),
 * …-categories-2026-10-23.csv.
 */
export function exportFileName(budgetName: string, span: FileSpan): string {
  const base = `every-euro-${slug(budgetName)}-${span.kind}`
  switch (span.kind) {
    case 'transactions':
      if (span.from === null && span.to === null) return `${base}-all-${span.today}.csv`
      return `${base}-${span.from ?? 'start'}-to-${span.to ?? span.today}.csv`
    case 'budget':
      return span.from === span.to ? `${base}-${span.from}.csv` : `${base}-${span.from}-to-${span.to}.csv`
    case 'categories':
      return `${base}-${span.today}.csv`
  }
}

/** "640 bytes", "86 KB", "1.2 MB": the file's size with its byte-order mark. */
export function fileSize(text: string): string {
  const bytes = new TextEncoder().encode(BOM + text).length
  if (bytes < 1000) return `${bytes} bytes`
  if (bytes < 1_000_000) return `${Math.round(bytes / 1000)} KB`
  return `${(bytes / 1_000_000).toFixed(1)} MB`
}
