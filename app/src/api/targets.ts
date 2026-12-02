// Targets (budget-rules.md §13; data-model.md §4): the stored parameters of each category's
// target, written only through set_target() and delete_target(), and the months it is snoozed,
// written only through snooze_target() (2026-10-23). What a target asks for in a month (needed,
// underfunded, progress, state, 'snoozed' included) is the engine's, from category_months().
// Snoozing arrives with migration 20261023000000; until the live database has it, the app finds
// target_snoozes missing and offers no snooze.
import { check, DbError, isMissingTable } from '../lib/errors'
import { monthStart, type IsoDate, type Month } from '../lib/dates'
import type { Db } from './db'

export type TargetType = 'spending_monthly' | 'spending_weekly' | 'spending_by_date' | 'balance' | 'balance_by_date'
export type TargetMode = 'set_aside' | 'refill'
export type TargetRepeat = 'yearly' | 'once'

export interface Target {
  category_id: string
  type: TargetType
  amount: number
  mode: TargetMode | null
  /** ISO weekday: 1 = Monday … 7 = Sunday */
  weekday: number | null
  /** the anchor month, YYYY-MM-01 */
  due_month: IsoDate | null
  repeat: TargetRepeat | null
  created_month: IsoDate
  linked_account_id: string | null
}

export const targetKeys = {
  list: (budgetId: string) => ['budget', budgetId, 'targets'] as const,
  /** outside the budget's key, so a budget reload does not ask again */
  snoozeSupport: (budgetId: string) => ['snooze-support', budgetId] as const,
}

export async function fetchTargets(db: Db, budgetId: string): Promise<Target[]> {
  const rows = check(await db.from('targets')
    .select('category_id, type, amount, mode, weekday, due_month, repeat, created_month, linked_account_id')
    .eq('budget_id', budgetId)) as Target[] | null
  return rows ?? []
}

export interface TargetInput {
  categoryId: string
  type: TargetType
  /** cents above zero */
  amount: number
  mode: TargetMode
  weekday: number
  dueMonth: Month | null
  repeat: TargetRepeat
  linkedAccountId: string | null
}

/** set_target()'s arguments: exactly the parameters the type takes (rules §13), the rest null. */
export function targetArgs(t: TargetInput): Record<string, unknown> {
  const spending = t.type === 'spending_monthly' || t.type === 'spending_weekly' || t.type === 'spending_by_date'
  const dated = t.type === 'spending_by_date' || t.type === 'balance_by_date'
  return {
    p_category: t.categoryId, p_type: t.type, p_amount: t.amount,
    p_mode: spending ? t.mode : null,
    p_weekday: t.type === 'spending_weekly' ? t.weekday : null,
    p_due_month: dated && t.dueMonth ? monthStart(t.dueMonth) : null,
    p_repeat: t.type === 'spending_by_date' ? t.repeat : null,
    p_linked_account: t.type === 'spending_monthly' ? t.linkedAccountId : null,
  }
}

export async function setTarget(db: Db, t: TargetInput): Promise<Target> {
  return check(await db.rpc('set_target', targetArgs(t))) as Target
}

export async function deleteTarget(db: Db, categoryId: string): Promise<boolean> {
  return check(await db.rpc('delete_target', { p_category: categoryId })) as boolean
}

/**
 * Whether the database can snooze targets yet: true once target_snoozes exists (one row read at
 * most), false while it is missing (42P01, or PostgREST's PGRST205). Any other error is thrown.
 */
export async function fetchSnoozeSupport(db: Db, budgetId: string): Promise<boolean> {
  const { error } = await db.from('target_snoozes').select('category_id').eq('budget_id', budgetId).limit(1)
  if (error && isMissingTable(error)) return false
  if (error) throw new DbError(error)
  return true
}

/** snooze_target(): snooze (true) or un-snooze (false) a category's target for one month; whether anything changed. */
export async function snoozeTarget(db: Db, categoryId: string, month: Month, snoozed: boolean): Promise<boolean> {
  return check(await db.rpc('snooze_target', { p_category: categoryId, p_month: monthStart(month), p_snoozed: snoozed })) as boolean
}
