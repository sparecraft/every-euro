// The budget screen's queries and its writes: assign(), with the EE409 reload (data-model.md §6:
// "Bob changed this a moment ago" and the month reloads), a move as two assign() calls, and a
// target's snooze (budget-rules.md §13). Each write leaves a notice with an Undo for a few seconds
// that puts the previous values back through the same calls, with the versions the write
// returned: a change made on the other phone in between is refused (EE409), never overwritten.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  assign, budgetKeys, fetchAssignments, fetchCategories, fetchCategoryMonths, fetchGroups, fetchMonth, HalfMoveError, moveMoney,
  reverseMove, type AssignInput, type MoveInput,
} from '../api/budget'
import { useDb, type Db } from '../api/db'
import { fetchSnoozeSupport, fetchTargets, snoozeTarget, targetKeys } from '../api/targets'
import { useNotice, type NoticeTone } from '../components/ui'
import { plainName } from './model'
import { monthLabel, type Month } from '../lib/dates'
import { isConflict, isMissingFunction, isMissingTable, messageOf } from '../lib/errors'
import { formatCents } from '../lib/money'

export function useBudgetMonth(budgetId: string, month: Month) {
  const db = useDb()
  const summary = useQuery({ queryKey: budgetKeys.month(budgetId, month), queryFn: () => fetchMonth(db, budgetId, month) })
  const categoryMonths = useQuery({
    queryKey: budgetKeys.categoryMonths(budgetId, month), queryFn: () => fetchCategoryMonths(db, budgetId, month),
  })
  const assignments = useQuery({
    queryKey: budgetKeys.assignments(budgetId, month), queryFn: () => fetchAssignments(db, budgetId, month),
  })
  const categories = useQuery({ queryKey: budgetKeys.categories(budgetId), queryFn: () => fetchCategories(db, budgetId) })
  const groups = useQuery({ queryKey: budgetKeys.groups(budgetId), queryFn: () => fetchGroups(db, budgetId) })
  // the stored parameters, for the target editor and the bars (a target's kind, a weekly one's
  // sections); the month's numbers come from category_months()
  const targets = useQuery({ queryKey: targetKeys.list(budgetId), queryFn: () => fetchTargets(db, budgetId) })
  const all = [summary, categoryMonths, assignments, categories, groups, targets]
  return {
    targets: targets.data ?? [],
    summary: summary.data ?? null,
    categoryMonths: categoryMonths.data ?? [],
    assignments: assignments.data ?? [],
    categories: categories.data ?? [],
    groups: groups.data ?? [],
    loading: all.some((q) => q.isPending),
    /** a reload is on its way: Ready to Assign and the versions shown may be about to change */
    fetching: all.some((q) => q.isFetching),
    error: all.find((q) => q.error)?.error ?? null,
  }
}

/** One month's summary on its own (a later month's Ready to Assign for the over-assigned strip); null: none. */
export function useMonthSummary(budgetId: string, month: Month | null) {
  const db = useDb()
  return useQuery({
    queryKey: budgetKeys.month(budgetId, month ?? ''), queryFn: () => fetchMonth(db, budgetId, month!), enabled: month !== null,
  })
}

/** Invalidate everything of one budget (engine numbers depend on every row). */
export function useInvalidateBudget(budgetId: string) {
  const qc = useQueryClient()
  return () => qc.invalidateQueries({ queryKey: budgetKeys.budget(budgetId) })
}

// Undo ------------------------------------------------------------------------------------------

const RTA = 'Ready to Assign'

/** What a notice says about a change of what is assigned, and what its Undo is called ("€38.95 to Rent");
 *  a name's leading emoji stays out of the sentence. */
export function assignWords(fullName: string, before: number, after: number): { text: string; undo: string } {
  const name = plainName(fullName)
  const delta = after - before
  return delta >= 0
    ? { text: `Assigned ${formatCents(delta)} to ${name}.`, undo: `${formatCents(delta)} to ${name}` }
    : { text: `Took ${formatCents(-delta)} back from ${name}.`, undo: `${formatCents(-delta)} back from ${name}` }
}

/** The same for a move; a null name is Ready to Assign. */
export function moveWords(amount: number, fromFull: string | null, toFull: string | null): { text: string; undo: string } {
  const fromName = fromFull === null ? null : plainName(fromFull)
  const toName = toFull === null ? null : plainName(toFull)
  if (fromName === null) return { text: `Assigned ${formatCents(amount)} to ${toName ?? RTA}.`, undo: `${formatCents(amount)} to ${toName ?? RTA}` }
  const undo = `${formatCents(amount)} from ${fromName} to ${toName ?? RTA}`
  return { text: `Moved ${undo}.`, undo }
}

/**
 * What a notice says about a move left half done (HalfMoveError): the amount left `from` and
 * `to` refused it. Both ends are categories (a move with Ready to Assign at one end is one call).
 */
export function halfMoveWords(amount: number, fromFull: string | null, toFull: string | null): string {
  const fromName = fromFull === null ? RTA : plainName(fromFull)
  const toName = toFull === null ? RTA : plainName(toFull)
  return `Moved ${formatCents(amount)} from ${fromName}, but ${toName} refused the change: check both categories.`
}

/**
 * Says what just changed, with an Undo that runs `revert` and reloads the month. A refusal of
 * the undo (the other phone changed the row since) is said in words and changes nothing. A
 * write that stopped partway says so as an error, with the Undo for the part that was done.
 */
export function useOfferUndo(budgetId: string,
  conflict = 'That changed on the other phone a moment ago, so it was not undone. The month is reloaded.') {
  const db = useDb()
  const invalidate = useInvalidateBudget(budgetId)
  const { notify } = useNotice()
  return (words: { text: string; undo: string }, revert: (db: Db) => Promise<unknown>, tone: NoticeTone = 'success') =>
    notify(words.text, tone, {
      label: 'Undo', name: `Undo: ${words.undo}`,
      run: () => {
        void revert(db)
          .then(() => notify(`Undone: ${words.undo}.`, 'info'),
                (e: unknown) => notify(isConflict(e) ? conflict : messageOf(e), 'error'))
          .finally(() => void invalidate())
      },
    })
}

// Writes ----------------------------------------------------------------------------------------

/** An assign() from the budget screen: also the category's name and what it had, for the notice and its Undo. */
export interface AssignRequest extends AssignInput {
  name: string
  /** what was assigned before (the line's assigned when it was read) */
  before: number
}

export function useAssign(budgetId: string) {
  const db = useDb()
  const invalidate = useInvalidateBudget(budgetId)
  const offerUndo = useOfferUndo(budgetId)
  const { notify } = useNotice()
  return useMutation({
    mutationFn: (input: AssignRequest) => assign(db, input),
    onSettled: () => invalidate(),
    onSuccess: (version, input) => {
      if (input.amount === input.before) return
      offerUndo(assignWords(input.name, input.before, input.amount),
        (d) => assign(d, { categoryId: input.categoryId, month: input.month, amount: input.before, version }))
    },
    onError: (e) => notify(isConflict(e)
      ? 'Someone changed this assignment a moment ago. The month is reloaded; enter it again.'
      : messageOf(e), 'error'),
  })
}

/** A move with its ends' names (null: Ready to Assign), for the notice and its Undo. */
export type MoveRequest = MoveInput & { fromName: string | null; toName: string | null }

export function useMoveMoney(budgetId: string) {
  const db = useDb()
  const invalidate = useInvalidateBudget(budgetId)
  const offerUndo = useOfferUndo(budgetId)
  const { notify } = useNotice()
  return useMutation({
    mutationFn: (input: MoveRequest) => moveMoney(db, input),
    onSettled: () => invalidate(),
    onSuccess: (versions, input) => offerUndo(moveWords(input.amount, input.fromName, input.toName),
      // the undo moves the amount back: from what was `to` into what was `from`
      (d) => moveMoney(d, reverseMove(input, versions)).catch((e: unknown) => {
        throw e instanceof HalfMoveError ? new Error(halfMoveWords(input.amount, input.toName, input.fromName)) : e
      })),
    onError: (e, input) => notify(e instanceof HalfMoveError
      ? halfMoveWords(input.amount, input.fromName, input.toName)
      : isConflict(e)
        ? 'Someone changed one of these categories a moment ago. Nothing moved; the month is reloaded, so try again.'
        : messageOf(e), 'error'),
  })
}

// Snooze (budget-rules.md §13) --------------------------------------------------------------------

/**
 * Whether this database can snooze targets: false until migration 20261023000000 is live (the
 * draft runs against the live project before it is), and while that is being found out, so the
 * controls never show and then vanish.
 */
export function useSnoozeSupport(budgetId: string): boolean {
  const db = useDb()
  const q = useQuery({
    queryKey: targetKeys.snoozeSupport(budgetId), queryFn: () => fetchSnoozeSupport(db, budgetId),
    staleTime: Infinity, retry: false,
  })
  return q.data === true
}

export interface SnoozeRequest {
  categoryId: string
  name: string
  month: Month
  snoozed: boolean
}

export function useSnooze(budgetId: string) {
  const db = useDb()
  const qc = useQueryClient()
  const invalidate = useInvalidateBudget(budgetId)
  const offerUndo = useOfferUndo(budgetId)
  const { notify } = useNotice()
  return useMutation({
    mutationFn: (input: SnoozeRequest) => snoozeTarget(db, input.categoryId, input.month, input.snoozed),
    onSettled: () => invalidate(),
    onSuccess: (changed, input) => {
      const when = monthLabel(input.month)
      const name = plainName(input.name)
      // already so (the other phone did it a moment ago): nothing to undo, and an Undo here would
      // reverse the other phone's snooze
      if (!changed) {
        notify(input.snoozed ? `${name} was already snoozed for ${when}.` : `${name} was not snoozed for ${when}.`, 'info')
        return
      }
      offerUndo(input.snoozed
        ? { text: `Snoozed ${name} for ${when}.`, undo: `snooze of ${name}` }
        : { text: `${name} asks again for ${when}.`, undo: `unsnooze of ${name}` },
      (d) => snoozeTarget(d, input.categoryId, input.month, !input.snoozed))
    },
    onError: (e) => {
      if (isMissingFunction(e) || isMissingTable(e)) {
        qc.setQueryData(targetKeys.snoozeSupport(budgetId), false)
        notify('Snoozing is not on this server yet; nothing was changed.', 'error')
      } else {
        notify(messageOf(e), 'error')
      }
    },
  })
}
