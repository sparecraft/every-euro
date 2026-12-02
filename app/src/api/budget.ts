// Reads and writes for the budget screen. Engine numbers come from the server (CLAUDE.md
// decision 3); assignments are written only through assign(), with the version read
// (data-model.md decision 10).
import { check, DbError, isMissingFunction } from '../lib/errors'
import { addMonths, monthStart, type IsoDate, type Month } from '../lib/dates'
import type { Db } from './db'
import type { Assignment, Budget, Category, CategoryGroup, CategoryMonth, MonthSummary } from './types'

export const budgetKeys = {
  all: ['budgets'] as const,
  budget: (budgetId: string) => ['budget', budgetId] as const,
  month: (budgetId: string, month: Month) => ['budget', budgetId, 'month', month] as const,
  categoryMonths: (budgetId: string, month: Month) => ['budget', budgetId, 'category-months', month] as const,
  assignments: (budgetId: string, month: Month) => ['budget', budgetId, 'assignments', month] as const,
  categories: (budgetId: string) => ['budget', budgetId, 'categories'] as const,
  groups: (budgetId: string) => ['budget', budgetId, 'groups'] as const,
  activity: (budgetId: string, categoryId: string, month: Month) => ['budget', budgetId, 'category-activity', categoryId, month] as const,
}

export async function fetchBudgets(db: Db): Promise<Budget[]> {
  return check(await db.from('budgets').select('id, name, currency, is_staging').order('is_staging').order('name')) as Budget[]
}

/** budget_months() for one month; null before the budget's first month. Today is the server's, in Dublin. */
export async function fetchMonth(db: Db, budgetId: string, month: Month): Promise<MonthSummary | null> {
  const day = monthStart(month)
  const rows = check(await db.rpc('budget_months', { p_budget: budgetId, p_from: day, p_to: day })) as MonthSummary[]
  return rows[0] ?? null
}

export async function fetchCategoryMonths(db: Db, budgetId: string, month: Month): Promise<CategoryMonth[]> {
  const day = monthStart(month)
  return check(await db.rpc('category_months', { p_budget: budgetId, p_from: day, p_to: day })) as CategoryMonth[]
}

export async function fetchAssignments(db: Db, budgetId: string, month: Month): Promise<Assignment[]> {
  return check(await db.from('assignments').select('category_id, amount, version')
    .eq('budget_id', budgetId).eq('month', monthStart(month))) as Assignment[]
}

export async function fetchCategories(db: Db, budgetId: string): Promise<Category[]> {
  return check(await db.from('categories').select('id, group_id, name, is_inflow, hidden, sort_order')
    .eq('budget_id', budgetId).is('deleted_at', null).order('sort_order').order('name')) as Category[]
}

export async function fetchGroups(db: Db, budgetId: string): Promise<CategoryGroup[]> {
  return check(await db.from('category_groups').select('id, name, sort_order, hidden')
    .eq('budget_id', budgetId).is('deleted_at', null).order('sort_order').order('name')) as CategoryGroup[]
}

export interface AssignInput {
  categoryId: string
  month: Month
  amount: number
  /** the version read; null when the category had no assignment row in that month */
  version: number | null
}

/** Returns the new version; a stale version throws a DbError with code EE409. */
export async function assign(db: Db, input: AssignInput): Promise<number> {
  return check(await db.rpc('assign', {
    p_category: input.categoryId, p_month: monthStart(input.month), p_amount: input.amount, p_version: input.version,
  })) as number
}

type MoveSide = { categoryId: string; assigned: number; version: number | null }

export interface MoveInput {
  month: Month
  amount: number
  /** null: Ready to Assign (the move assigns money) */
  from: MoveSide | null
  /** null: Ready to Assign (the move gives money back) */
  to: MoveSide | null
}

/** The versions a move left on its two assignment rows (null for Ready to Assign), for an Undo. */
export interface MoveVersions {
  from: number | null
  to: number | null
}

/**
 * A move left half done: its second assign() was refused, and so was putting the first back
 * (the other phone changed both categories at once). The money is out of `from` and not in `to`.
 */
export class HalfMoveError extends Error {
  /** why the second half was refused */
  readonly refused: unknown
  /** why putting the first half back was refused */
  readonly putBack: unknown
  constructor(refused: unknown, putBack: unknown) {
    super('The move was half done: the second category refused it, and the first could not be put back.')
    this.name = 'HalfMoveError'
    this.refused = refused
    this.putBack = putBack
  }
}

/**
 * Move money between two categories as two assign() calls (rules Example 10). If the second
 * is refused, the first is put back with the version it returned, so a failed move changes
 * nothing, and the second's error is rethrown; if putting it back is refused too, the move is
 * half done and a HalfMoveError says so. With Ready to Assign at one end it is one call.
 * Returns the new versions, so the move can be undone by moving the amount back.
 */
export async function moveMoney(db: Db, input: MoveInput): Promise<MoveVersions> {
  const { month, amount, from, to } = input
  const fromVersion = from
    ? await assign(db, { categoryId: from.categoryId, month, amount: from.assigned - amount, version: from.version })
    : null
  if (!to) return { from: fromVersion, to: null }
  try {
    const toVersion = await assign(db, { categoryId: to.categoryId, month, amount: to.assigned + amount, version: to.version })
    return { from: fromVersion, to: toVersion }
  } catch (e) {
    if (from) {
      try {
        await assign(db, { categoryId: from.categoryId, month, amount: from.assigned, version: fromVersion })
      } catch (putBack) {
        throw new HalfMoveError(e, putBack)
      }
    }
    throw e
  }
}

/** The move that undoes `input`, given the versions it left: the same amount, back the other way. */
export function reverseMove(input: MoveInput, versions: MoveVersions): MoveInput {
  const { month, amount, from, to } = input
  return {
    month, amount,
    from: to ? { categoryId: to.categoryId, assigned: to.assigned + amount, version: versions.to } : null,
    to: from ? { categoryId: from.categoryId, assigned: from.assigned - amount, version: versions.from } : null,
  }
}

// Quick assign (budget-rules.md §17; migrations 20261023130000 and 20261027100000) ------------------

/** The quick-assign modes, in the order the sheet lists them; reduce_overfunding reads targets (2026-10-27). */
export const QUICK_ASSIGN_MODES = [
  'assigned_last_month', 'spent_last_month', 'average_assigned', 'average_spent', 'reduce_overfunding', 'reset',
] as const
export type QuickAssignMode = (typeof QUICK_ASSIGN_MODES)[number]
/** The four amounts from history a category's chips offer (reset is the whole month's only). */
export type QuickAmountKey = Exclude<QuickAssignMode, 'reset' | 'reduce_overfunding'>

/** One category in quick_assign_preview(): what it has in the month and what each mode would leave it (cents). */
export interface QuickAmounts {
  category_id: string
  /** the whole-month mode touches it: not hidden, not in a hidden group */
  in_whole_month: boolean
  assigned: number
  version: number | null
  assigned_last_month: number
  spent_last_month: number
  average_assigned: number
  average_spent: number
  /** what Reduce overfunding would leave it: below `assigned` only when it holds more than its target; absent
   *  from a database without migration 20261027100000 */
  reduce_overfunding?: number
}

/** One mode for the whole month, before anything is written. */
export interface QuickModePreview {
  mode: QuickAssignMode
  /** categories whose assigned amount would change */
  changed: number
  /** categories that would end with a non-zero amount */
  nonzero: number
  total_before: number
  total_after: number
  /** the month's Ready to Assign afterwards; null before the budget starts */
  rta_after: number | null
}

export interface QuickAssignPreview {
  month: IsoDate
  rta: number | null
  categories: QuickAmounts[]
  /** the modes from history and reset */
  modes: QuickModePreview[]
  /** the modes that read targets: Reduce overfunding; absent from a database without migration 20261027100000 */
  target_modes?: QuickModePreview[]
}

export interface QuickAssignChange {
  category_id: string
  before: number
  after: number
  /** the version assign() left, for the Undo */
  version: number
}

export interface QuickAssignResult {
  changed: QuickAssignChange[]
  total_before: number
  total_after: number
}

/** The preview's query key: under the budget's, so every write that reloads the month reloads it. */
export const quickAssignKey = (budgetId: string, month: Month) => [...budgetKeys.budget(budgetId), 'quick-assign', month] as const

/** quick_assign_preview(); null when the database does not have quick assign yet (the draft before its db push). */
export async function fetchQuickAssignPreview(db: Db, budgetId: string, month: Month): Promise<QuickAssignPreview | null> {
  const { data, error } = await db.rpc('quick_assign_preview', { p_budget: budgetId, p_month: monthStart(month) })
  if (error && isMissingFunction(error)) return null
  if (error) throw new DbError(error)
  return (data as QuickAssignPreview | null) ?? null
}

/** quick_assign(): one category (`categoryId`) or, without it, the whole month. */
export async function quickAssign(db: Db, budgetId: string, month: Month, mode: QuickAssignMode,
                                  categoryId: string | null = null): Promise<QuickAssignResult> {
  return check(await db.rpc('quick_assign', {
    p_budget: budgetId, p_month: monthStart(month), p_mode: mode, p_category: categoryId,
  })) as QuickAssignResult
}

/**
 * The Undo of a quick assign: every changed category back to its `before`, newest first, with
 * the versions the quick assign returned. All or nothing, as Assign all's: if the other phone
 * changed one of them since (EE409), the ones already put back get their `after` again, and the
 * refusal is rethrown.
 */
export function undoQuickAssign(month: Month, changed: QuickAssignChange[]) {
  return async (db: Db): Promise<void> => {
    const undone: { c: QuickAssignChange; version: number }[] = []
    try {
      for (const c of [...changed].reverse()) {
        undone.push({ c, version: await assign(db, { categoryId: c.category_id, month, amount: c.before, version: c.version }) })
      }
    } catch (e) {
      for (const u of undone.reverse()) {
        await assign(db, { categoryId: u.c.category_id, month, amount: u.c.after, version: u.version }).catch(() => undefined)
      }
      throw e
    }
  }
}

export async function addGroup(db: Db, budgetId: string, name: string, sortOrder: number): Promise<void> {
  check(await db.from('category_groups').insert({ budget_id: budgetId, name, sort_order: sortOrder }))
}

export async function addCategory(db: Db, budgetId: string, groupId: string | null, name: string, sortOrder: number) {
  check(await db.from('categories').insert({ budget_id: budgetId, group_id: groupId, name, sort_order: sortOrder }))
}

// Category management (migration 20261022110000; budget-rules.md §10) ---------------------------------

export interface GroupPatch {
  name?: string
  sortOrder?: number
  hidden?: boolean
}

/** update_category_group(): a field left out is kept. */
export async function updateGroup(db: Db, groupId: string, patch: GroupPatch): Promise<void> {
  check(await db.rpc('update_category_group', {
    p_group: groupId, p_name: patch.name ?? null, p_sort_order: patch.sortOrder ?? null, p_hidden: patch.hidden ?? null,
  }))
}

/** delete_category_group(): refused while it has categories, unless they move to `moveTo` first. */
export async function deleteGroup(db: Db, groupId: string, moveTo: string | null): Promise<{ categories_moved: number }> {
  return check(await db.rpc('delete_category_group', { p_group: groupId, p_move_to: moveTo })) as { categories_moved: number }
}

export interface CategoryPatch {
  name?: string
  groupId?: string
  sortOrder?: number
  hidden?: boolean
}

/** update_category(): a field left out is kept. */
export async function updateCategory(db: Db, categoryId: string, patch: CategoryPatch): Promise<void> {
  check(await db.rpc('update_category', {
    p_category: categoryId, p_name: patch.name ?? null, p_group: patch.groupId ?? null, p_sort_order: patch.sortOrder ?? null,
    p_hidden: patch.hidden ?? null,
  }))
}

export interface CategoryDeleted {
  moved_to: string | null
  transactions: number
  lines: number
  assignment_months: number
}

/** delete_category(): an empty category goes as it is; otherwise everything moves to `moveTo` first. */
export async function deleteCategory(db: Db, categoryId: string, moveTo: string | null): Promise<CategoryDeleted> {
  return check(await db.rpc('delete_category', { p_category: categoryId, p_move_to: moveTo })) as CategoryDeleted
}

/** Hiding or showing a category (update_category). */
export async function setCategoryHidden(db: Db, categoryId: string, hidden: boolean): Promise<void> {
  await updateCategory(db, categoryId, { hidden })
}

/** The new order of a list after moving one item one place up (-1) or down (+1). */
export function moved<T>(list: T[], index: number, by: -1 | 1): T[] {
  const to = index + by
  if (to < 0 || to >= list.length) return list
  const next = [...list]
  ;[next[index], next[to]] = [next[to]!, next[index]!]
  return next
}

export interface ActivityRow {
  id: string
  date: IsoDate
  payee_name: string | null
  account_name: string
  amount_budget: number
  memo: string | null
  transfer_account_name: string | null
}

/** A category's rows in one month, newest first (the detail panel); split lines are not among them. */
export async function fetchCategoryActivity(db: Db, budgetId: string, categoryId: string, month: Month): Promise<ActivityRow[]> {
  const rows = check(await db.from('v_transactions')
    .select('id, date, payee_name, account_name, amount_budget, memo, transfer_account_name')
    .eq('budget_id', budgetId).eq('category_id', categoryId)
    .gte('date', monthStart(month)).lt('date', monthStart(addMonths(month, 1)))
    .order('date', { ascending: false }).limit(50)) as ActivityRow[] | null
  return rows ?? []
}
