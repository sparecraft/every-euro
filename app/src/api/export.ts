// What Export reads (app/src/export): a budget's transactions in a date range, the budget's
// category months one month at a time, and its categories and targets. Every read is filtered by
// budget_id. Transactions come in pages of 1,000 rows (PostgREST's max_rows) in one fixed order
// (date, created_at, id), so no row is skipped or read twice between pages, with named columns and
// never an unbounded select (CLAUDE.md: egress). The first page asks for the exact count, so the
// screen can say "2,000 of 3,214"; a client that sends none still pages to the end.
import { DbError, type DbErrorLike } from '../lib/errors'
import type { IsoDate, Month } from '../lib/dates'
import { fetchCategoryMonths } from './budget'
import type { Db } from './db'
import type { CategoryMonth, Cleared, SplitLineView } from './types'

export const EXPORT_PAGE = 1000
/** 100,000 rows: far past any budget's history; past it the export asks for fewer dates. */
export const EXPORT_MAX_PAGES = 100
/** Ten years of months, read one month at a time. */
export const EXPORT_MAX_MONTHS = 120

/** How far a read has come: rows (or months) done, and the total when known. */
export interface Progress {
  done: number
  total: number | null
}

export class TooManyRowsError extends Error {
  constructor(limit: number) {
    super(`More than ${limit.toLocaleString('en-IE')} rows: choose fewer dates or accounts.`)
    this.name = 'TooManyRowsError'
  }
}

type PageResult = { data: unknown; error: DbErrorLike | null; count?: number | null }

/**
 * Reads page after page until one comes back short. `read` gets the page's first and last row
 * (inclusive, as range() takes them) and whether it is the first page (the one that asks for the
 * count). More than `maxPages` full pages throws TooManyRowsError rather than stop short.
 */
export async function readAllPages<T>(
  read: (from: number, to: number, first: boolean) => PromiseLike<PageResult>,
  onProgress?: (p: Progress) => void,
  pageSize = EXPORT_PAGE,
  maxPages = EXPORT_MAX_PAGES,
): Promise<T[]> {
  const out: T[] = []
  let total: number | null = null
  for (let page = 0; ; page++) {
    if (page === maxPages) throw new TooManyRowsError(pageSize * maxPages)
    const res = await read(page * pageSize, (page + 1) * pageSize - 1, page === 0)
    if (res.error) throw new DbError(res.error)
    if (page === 0 && typeof res.count === 'number') total = res.count
    const rows = (res.data as T[] | null) ?? []
    out.push(...rows)
    onProgress?.({ done: out.length, total: total === null ? null : Math.max(total, out.length) })
    if (rows.length < pageSize) return out
  }
}

/** Which transactions an export takes. */
export interface TransactionFilter {
  /** inclusive; null: from the first */
  from: IsoDate | null
  /** inclusive; null: to the last */
  to: IsoDate | null
  /** null: every account of the budget, closed ones too */
  accountIds: string[] | null
  /** false: cleared and reconciled rows only */
  uncleared: boolean
}

/** A v_transactions row as an export needs it. */
export interface ExportRow {
  id: string
  date: IsoDate
  account_id: string
  account_name: string
  account_currency: string
  payee_name: string | null
  category_id: string | null
  category_name: string | null
  transfer_id: string | null
  transfer_account_name: string | null
  /** account currency, cents */
  amount: number
  /** budget currency, cents */
  amount_budget: number
  memo: string | null
  cleared: Cleared
  is_split: boolean
  lines: SplitLineView[] | null
}

const EXPORT_COLUMNS = 'id, date, account_id, account_name, account_currency, payee_name, category_id, category_name, ' +
  'transfer_id, transfer_account_name, amount, amount_budget, memo, cleared, is_split, lines'

export function fetchExportTransactions(db: Db, budgetId: string, f: TransactionFilter,
  onProgress?: (p: Progress) => void): Promise<ExportRow[]> {
  return readAllPages<ExportRow>((a, b, first) => {
    let q = db.from('v_transactions').select(EXPORT_COLUMNS, first ? { count: 'exact' } : undefined).eq('budget_id', budgetId)
    if (f.from) q = q.gte('date', f.from)
    if (f.to) q = q.lte('date', f.to)
    if (f.accountIds) q = q.in('account_id', f.accountIds)
    if (!f.uncleared) q = q.neq('cleared', 'uncleared')
    return q.order('date').order('created_at').order('id').range(a, b)
  }, onProgress)
}

/** One month of category_months(). */
export interface BudgetMonthRows {
  month: Month
  rows: CategoryMonth[]
}

/** category_months() for each month in turn (one small call each), oldest first. */
export async function fetchBudgetMonths(db: Db, budgetId: string, months: Month[],
  onProgress?: (p: Progress) => void): Promise<BudgetMonthRows[]> {
  if (months.length > EXPORT_MAX_MONTHS) throw new Error(`Choose at most ${EXPORT_MAX_MONTHS} months.`)
  const out: BudgetMonthRows[] = []
  for (const month of months) {
    out.push({ month, rows: await fetchCategoryMonths(db, budgetId, month) })
    onProgress?.({ done: out.length, total: months.length })
  }
  return out
}
