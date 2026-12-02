// The selection's actions (both registers): categorise every ticked row, or approve them, all or
// nothing (api/register.ts writeRows and approveRows), then a notice. Categorise leaves an Undo
// that puts every row's previous category back with the versions the write returned, so a change
// made in between (the other phone, a bank sync) is refused rather than overwritten. Splits,
// transfers and tracking-account rows are left out of a categorise, and the notice says so;
// flagged rows are left out of an approve for a look in Review.
import { useMutation } from '@tanstack/react-query'
import { useDb } from '../api/db'
import {
  approveRows, BulkWriteError, categoriseRows, planCategorise, restoreRows, type ApproveResult, type CategorisePlan,
} from '../api/register'
import type { RegisterRow } from '../api/types'
import { plainName } from '../budget/model'
import { useInvalidateBudget, useOfferUndo } from '../budget/useBudget'
import { useNotice } from '../components/ui'
import { isConflict, messageOf } from '../lib/errors'

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

function joined(parts: string[]): string {
  return parts.length <= 1 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
}

/** What a categorise notice says, and what its Undo is called; `name` null is Uncategorised. */
export function categorisedWords(rows: number, name: string | null): { text: string; undo: string } {
  const what = name === null ? 'Uncategorised' : plainName(name)
  return name === null
    ? { text: `Marked ${count(rows, 'row')} Uncategorised.`, undo: `${count(rows, 'row')} to Uncategorised` }
    : { text: `Categorised ${count(rows, 'row')} as ${what}.`, undo: `${count(rows, 'row')} to ${what}` }
}

/** The rows a categorise left out, in a sentence; null when none. */
export function leftOutWords(plan: Pick<CategorisePlan, 'splits' | 'transfers' | 'offBudget'>): string | null {
  const parts = [
    plan.splits > 0 ? count(plan.splits, 'split') : null,
    plan.transfers > 0 ? count(plan.transfers, 'transfer') : null,
    plan.offBudget > 0 ? count(plan.offBudget, 'tracking-account row') : null,
  ].filter((p): p is string => p !== null)
  if (parts.length === 0) return null
  if (plan.transfers === 0 && plan.offBudget === 0) {
    return `Left out ${parts[0]}: ${plan.splits === 1 ? 'a split is' : 'splits are'} categorised line by line in the split.`
  }
  return `Left out ${joined(parts)}, which can't be categorised together.`
}

/** What an approve notice says. */
export function approvedWords(r: ApproveResult): string {
  const flagged = r.flagged > 0 ? `${count(r.flagged, 'flagged row')} ${r.flagged === 1 ? 'waits' : 'wait'} in Review for a look.` : null
  if (r.approved > 0) return [`Approved ${count(r.approved, 'row')}.`, flagged].filter(Boolean).join(' ')
  if (r.flagged > 0) return `Nothing was approved: ${flagged!.charAt(0).toLowerCase()}${flagged!.slice(1)}`
  return r.already === 1 ? 'That row is approved already.' : 'Those rows are approved already.'
}

/** What a refused bulk write says: nothing was changed (or, rarely, which rows could not be put back). */
export function bulkErrorWords(e: unknown): string {
  const stuck = e instanceof BulkWriteError && e.stuck > 0
    ? ` ${count(e.stuck, 'row')} could not be put back; check ${e.stuck === 1 ? 'it' : 'them'}.` : ''
  if (isConflict(e)) {
    return `Some of these rows changed a moment ago, so none of them was changed. The register is reloaded; try again.${stuck}`
  }
  const why = messageOf(e).replace(/\.?$/, '.')
  return stuck ? `${why}${stuck}` : `${why} None of the rows was changed.`
}

export interface CategoriseRequest {
  rows: RegisterRow[]
  categoryId: string | null
  /** the category's name for the notice; null for Uncategorised */
  name: string | null
}

export function useBulkActions(budgetId: string, onDone: () => void) {
  const db = useDb()
  const invalidate = useInvalidateBudget(budgetId)
  const offerUndo = useOfferUndo(budgetId,
    'Some of these rows changed a moment ago, so their categories were not put back. The register is reloaded.')
  const { notify } = useNotice()
  const failed = (e: unknown) => notify(bulkErrorWords(e), 'error')
  const categorise = useMutation({
    mutationFn: async (req: CategoriseRequest) => {
      const plan = planCategorise(req.rows, req.categoryId)
      return { plan, written: await categoriseRows(db, budgetId, plan.change, req.categoryId) }
    },
    onSettled: () => invalidate(),
    onSuccess: ({ plan, written }, req) => {
      onDone()
      const rows = plan.change.length + plan.same.length
      const left = leftOutWords(plan)
      if (rows === 0) {
        notify(['Nothing to categorise.', left].filter(Boolean).join(' '), 'info')
        return
      }
      const words = categorisedWords(rows, req.name)
      const text = [words.text, left].filter(Boolean).join(' ')
      // every row was in the category already: nothing to undo
      if (written.length === 0) notify(text, 'success')
      else offerUndo({ text, undo: words.undo }, (d) => restoreRows(d, budgetId, written))
    },
    onError: failed,
  })
  const approve = useMutation({
    mutationFn: (rows: RegisterRow[]) => approveRows(db, budgetId, rows),
    onSettled: () => invalidate(),
    onSuccess: (r) => {
      onDone()
      notify(approvedWords(r), r.approved > 0 ? 'success' : 'info')
    },
    onError: failed,
  })
  return { categorise, approve, busy: categorise.isPending || approve.isPending }
}
