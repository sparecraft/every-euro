// Rows as the database returns them (data-model.md §2, §5). Money is integer cents: amount in
// the account currency, amount_budget and every engine number in the budget currency.
import type { IsoDate } from '../lib/dates'

export interface Budget {
  id: string
  name: string
  currency: string
  /** a YNAB migration test load (M2) */
  is_staging: boolean
}

/** budget_months(): one month (budget-rules.md §2). */
export interface MonthSummary {
  month: IsoDate
  income: number
  assigned_total: number
  activity_total: number
  overspent: number
  l: number
  a: number
  f: number
  rta: number
  over_assigned_months: IsoDate[]
}

/** category_months(): one category (null = Uncategorised) in one month (rules §3, §13). */
export interface CategoryMonth {
  category_id: string | null
  month: IsoDate
  carry_in: number
  assigned: number
  activity: number
  available: number
  needed: number | null
  underfunded: number | null
  progress: number | null
  state: TargetState | null
  /** T, or T_m for a weekly target (rules §13); null without a target */
  target_amount?: number | null
  /** what counts toward the target before this month's assignment */
  funded?: number | null
  /** the effective due month of a by-date target */
  due_month?: IsoDate | null
  months_left?: number | null
}

/** category_months().state (rules §13); snoozed: the person snoozed the target for the month, which then asks for nothing. */
export type TargetState = 'funded' | 'underfunded' | 'overdue' | 'complete' | 'on_track' | 'snoozed'

export interface Category {
  id: string
  group_id: string | null
  name: string
  is_inflow: boolean
  hidden: boolean
  sort_order: number
}

export interface CategoryGroup {
  id: string
  name: string
  sort_order: number
  hidden: boolean
}

export interface Assignment {
  category_id: string
  amount: number
  version: number
}

export type AccountKind = 'checking' | 'savings' | 'cash' | 'investment' | 'loan' | 'other_asset' | 'other_liability'
export type Cleared = 'uncleared' | 'cleared' | 'reconciled'

/** account_balances() */
export interface AccountBalance {
  account_id: string
  account_name: string
  on_budget: boolean
  currency: string
  closed: boolean
  balance_native: number
  balance_budget: number
  cleared_balance: number
  working_balance: number
}

export interface SplitLineView {
  id: string
  amount: number
  amount_budget: number
  category_id: string | null
  category_name: string | null
  transfer_id: string | null
  transfer_account_name: string | null
  memo: string | null
}

/** v_transactions: the register. */
export interface RegisterRow {
  id: string
  date: IsoDate
  account_id: string
  account_name: string
  on_budget: boolean
  account_currency: string
  payee_id: string | null
  payee_name: string | null
  category_id: string | null
  category_name: string | null
  role: 'income' | 'activity' | 'uncategorised' | 'transfer' | 'off_budget' | null
  transfer_id: string | null
  transfer_account_id: string | null
  transfer_account_name: string | null
  amount: number
  amount_budget: number
  /** the rate used, units of the account currency per 1 unit of the budget's, × 10⁶ (rules §12) */
  fx_rate_micro?: number | null
  memo: string | null
  cleared: Cleared
  approved: boolean
  kind: string
  is_split: boolean
  lines: SplitLineView[] | null
  version: number
  /** the bank's payee text of an imported row */
  bank_payee_raw?: string | null
  /** an imported row's state at the bank: pending until the bank books it */
  bank_status?: 'pending' | 'booked' | null
  /** why the import asks for a look (a possible transfer, a reverted payment…) */
  needs_review?: string | null
  /** a payee rule approved it */
  auto_approved?: boolean
  /** the row as the person entered it, before the bank's payment joined it (source_ref.matched) */
  matched?: BankMatch | null
  /** the row's last change (transactions.updated_at): read for the search's history only */
  updated_at?: string
}

/** source_ref.matched: a typed or scheduled row the bank's payment joined (bank-sync.md §4). */
export interface BankMatch {
  amount: number
  date: IsoDate
  cleared: Cleared
  bank_amount: number
  source: 'enable_banking' | 'csv'
  how: 'pending' | 'booked' | 'amount_update' | 'same_payment'
  at: string
}

export interface Payee {
  id: string
  name: string
}
