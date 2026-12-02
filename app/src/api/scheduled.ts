// Scheduled transactions (data-model.md §4 "Scheduled transactions", §5 v_scheduled): the schedules
// of a budget, read from v_scheduled (names included) by next date, filtered and limited, and the
// four writers. An occurrence is a row only once entered (the nightly run, Enter now); upcoming ones
// are computed in the app (scheduled/occurrences.ts) and change no budget number.
//
// Until migration 20261023120000 reaches the live project the view is missing (the draft runs
// against it before the morning's db push): fetchScheduled() then answers null, and the screens
// leave scheduling out instead of failing.
import { check, DbError, isMissingTable } from '../lib/errors'
import type { IsoDate } from '../lib/dates'
import type { Db } from './db'

export type Frequency =
  | 'once' | 'weekly' | 'every_2_weeks' | 'every_4_weeks' | 'monthly' | 'every_2_months' | 'every_3_months' | 'every_6_months'
  | 'yearly'

export const FREQUENCIES: Frequency[] = [
  'once', 'weekly', 'every_2_weeks', 'every_4_weeks', 'monthly', 'every_2_months', 'every_3_months', 'every_6_months', 'yearly',
]

/** The frequencies that aim for a day of the month (the 31st falls on a shorter month's last day). */
export const MONTHLY: ReadonlySet<Frequency> = new Set(['monthly', 'every_2_months', 'every_3_months', 'every_6_months', 'yearly'])

/** v_scheduled: one schedule with its names. */
export interface Scheduled {
  id: string
  budget_id: string
  account_id: string
  account_name: string
  account_currency: string
  on_budget: boolean
  account_closed: boolean
  payee_id: string | null
  payee_name: string | null
  transfer_account_id: string | null
  transfer_account_name: string | null
  transfer_account_currency: string | null
  transfer_on_budget: boolean | null
  category_id: string | null
  category_name: string | null
  /** signed, the account's currency; a transfer leaves the account when negative */
  amount: number
  /** what moves in the other account of a transfer when the currencies differ (positive) */
  transfer_amount: number | null
  memo: string | null
  frequency: Frequency
  /** the next occurrence */
  next_date: IsoDate
  /** monthly-type frequencies: the day of the month aimed for */
  day_of_month: number | null
  paused: boolean
  version: number
}

export const scheduledKeys = {
  /** under the budget's key, so the budget's Realtime (a row the nightly run entered) reloads it too */
  list: (budgetId: string) => ['budget', budgetId, 'scheduled'] as const,
}

const COLUMNS = 'id, budget_id, account_id, account_name, account_currency, on_budget, account_closed, payee_id, payee_name, ' +
  'transfer_account_id, transfer_account_name, transfer_account_currency, transfer_on_budget, category_id, category_name, ' +
  'amount, transfer_amount, memo, frequency, next_date, day_of_month, paused, version'

/** The most schedules a budget's list reads (a person has a few dozen at most). */
export const SCHEDULED_LIMIT = 500

/** The budget's schedules by next date; null when this database has no scheduled transactions yet. */
export async function fetchScheduled(db: Db, budgetId: string): Promise<Scheduled[] | null> {
  const { data, error } = await db.from('v_scheduled').select(COLUMNS).eq('budget_id', budgetId)
    .order('next_date').order('created_at').limit(SCHEDULED_LIMIT)
  if (error && isMissingTable(error)) return null
  if (error) throw new DbError(error)
  return (data as unknown as Scheduled[] | null) ?? []
}

/** A schedule's whole state, as save_scheduled takes it. */
export interface ScheduleInput {
  budgetId: string
  /** null: a new schedule */
  id: string | null
  /** the version read (an edit) */
  version: number | null
  accountId: string
  nextDate: IsoDate
  frequency: Frequency
  /** signed, the account's currency */
  amount: number
  payee: string | null
  categoryId: string | null
  memo: string | null
  transferAccountId: string | null
  /** what moves in the other account when the currencies differ */
  transferAmount: number | null
  paused: boolean
  /** the day a monthly-type schedule aims for; null: the next date's own day */
  dayOfMonth: number | null
}

export async function saveScheduled(db: Db, s: ScheduleInput): Promise<Scheduled> {
  return check(await db.rpc('save_scheduled', {
    p_budget: s.budgetId, p_id: s.id, p_version: s.version, p_account: s.accountId, p_next_date: s.nextDate,
    p_frequency: s.frequency, p_amount: s.amount, p_payee: s.transferAccountId ? null : s.payee, p_category: s.categoryId,
    p_memo: s.memo, p_transfer_account: s.transferAccountId, p_transfer_amount: s.transferAmount, p_paused: s.paused,
    p_day_of_month: s.dayOfMonth,
  })) as Scheduled
}

/** A stored schedule's state, as saveScheduled takes it. */
export function scheduleInputOf(s: Scheduled): ScheduleInput {
  return {
    budgetId: s.budget_id, id: s.id, version: s.version, accountId: s.account_id, nextDate: s.next_date, frequency: s.frequency,
    amount: s.amount, payee: s.payee_name, categoryId: s.category_id, memo: s.memo, transferAccountId: s.transfer_account_id,
    transferAmount: s.transfer_amount, paused: s.paused, dayOfMonth: s.day_of_month,
  }
}

export async function deleteScheduled(db: Db, id: string): Promise<boolean> {
  return check(await db.rpc('delete_scheduled', { p_id: id })) as boolean
}

export interface Entered {
  transaction_id: string
  transfer_id: string | null
  date: IsoDate
  occurrence: IsoDate
  next_date: IsoDate | null
  ended: boolean
}

/** Enter now: the occurrence read becomes a row dated today; EE409 when the other phone moved it on. */
export async function enterScheduledNow(db: Db, id: string, occurrence: IsoDate): Promise<Entered> {
  return check(await db.rpc('enter_scheduled_now', { p_id: id, p_next_date: occurrence })) as Entered
}

export interface Skipped {
  skipped: IsoDate
  next_date: IsoDate | null
  ended: boolean
}

/** Skip this one: past the occurrence read without a row; EE409 when the other phone moved it on. */
export async function skipScheduledOnce(db: Db, id: string, occurrence: IsoDate): Promise<Skipped> {
  return check(await db.rpc('skip_scheduled_once', { p_id: id, p_next_date: occurrence })) as Skipped
}
