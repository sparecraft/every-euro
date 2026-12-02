// What Reports reads (data-model.md §5 "Report views"): spending per category and month from
// v_category_trends, income per payee from v_budget_lines (role income), and each account's
// month-end balance from v_net_worth_monthly. Every read is filtered by budget and a month range
// and read in pages of 1,000 rows (PostgREST's max_rows), at most 20 pages. v_net_worth_monthly
// arrives with migration 20261023010000; until the live database has it, its read answers null
// and the Net worth report says it needs the next database update.
import { check, DbError, isMissingTable } from '../lib/errors'
import { monthStart, type IsoDate, type Month } from '../lib/dates'
import type { Db } from './db'
import type { AccountKind } from './types'

export const reportKeys = {
  trends: (budgetId: string, from: Month, to: Month) => ['budget', budgetId, 'reports', 'trends', from, to] as const,
  income: (budgetId: string, from: Month, to: Month) => ['budget', budgetId, 'reports', 'income', from, to] as const,
  netWorth: (budgetId: string, from: Month, to: Month) => ['budget', budgetId, 'reports', 'net-worth', from, to] as const,
}

/** A category's activity in one month (budget currency, cents; spending is negative). */
export interface TrendRow {
  category_id: string
  category_name: string
  group_name: string | null
  hidden: boolean
  /** YYYY-MM-01 */
  month: IsoDate
  activity: number
}

/** One income row or split line (Inflow: Ready to Assign in an on-budget account). */
export interface IncomeRow {
  month: IsoDate
  payee_id: string | null
  payee_name: string | null
  /** normal, starting_balance, reconciliation_adjustment, balance_adjustment, fx_adjustment */
  kind: string
  amount_budget: number
}

/** An account's balance at the end of a month. */
export interface NetWorthMonthRow {
  month: IsoDate
  account_id: string
  account_name: string
  kind: AccountKind
  on_budget: boolean
  currency: string
  closed: boolean
  balance_budget: number
}

export const PAGE_ROWS = 1000
const MAX_PAGES = 20

type Page = { data: unknown; error: { code?: string; message: string } | null }

/** Reads page after page until one comes back short. */
async function pages<T>(read: (from: number, to: number) => PromiseLike<Page>): Promise<T[]> {
  const out: T[] = []
  for (let p = 0; p < MAX_PAGES; p++) {
    const rows = (check(await read(p * PAGE_ROWS, (p + 1) * PAGE_ROWS - 1)) as T[] | null) ?? []
    out.push(...rows)
    if (rows.length < PAGE_ROWS) break
  }
  return out
}

/** Categories' activity per month, months with activity only (assigned-only rows say nothing here). */
export async function fetchTrendRows(db: Db, budgetId: string, from: Month, to: Month): Promise<TrendRow[]> {
  return pages<TrendRow>((a, b) => db.from('v_category_trends')
    .select('category_id, category_name, group_name, hidden, month, activity')
    .eq('budget_id', budgetId).gte('month', monthStart(from)).lte('month', monthStart(to)).neq('activity', 0)
    .order('month').order('category_id').range(a, b))
}

export async function fetchIncomeRows(db: Db, budgetId: string, from: Month, to: Month): Promise<IncomeRow[]> {
  return pages<IncomeRow>((a, b) => db.from('v_budget_lines')
    .select('month, payee_id, payee_name, kind, amount_budget')
    .eq('budget_id', budgetId).eq('role', 'income').gte('month', monthStart(from)).lte('month', monthStart(to))
    .order('date').order('transaction_id').order('line_id').range(a, b))
}

/** Month-end balances, or null while the live database does not have v_net_worth_monthly yet. */
export async function fetchNetWorthMonths(db: Db, budgetId: string, from: Month, to: Month): Promise<NetWorthMonthRow[] | null> {
  try {
    return await pages<NetWorthMonthRow>((a, b) => db.from('v_net_worth_monthly')
      .select('month, account_id, account_name, kind, on_budget, currency, closed, balance_budget')
      .eq('budget_id', budgetId).gte('month', monthStart(from)).lte('month', monthStart(to))
      .order('month').order('account_id').range(a, b))
  } catch (e) {
    if (e instanceof DbError && isMissingTable(e)) return null
    throw e
  }
}
