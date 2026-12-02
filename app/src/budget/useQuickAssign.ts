// Quick assign's query and write (budget-rules.md §17): the month's preview from
// quick_assign_preview(), which is also how the app finds out whether the database has quick
// assign (null until migration 20261023130000 is live, so the menu item and the chips stay away),
// and quick_assign() for the whole month with a notice and an Undo that puts every changed
// category back, all or nothing (undoQuickAssign). A category's chips write through assign()
// (useAssign), like any typed amount.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  fetchQuickAssignPreview, quickAssign, quickAssignKey, undoQuickAssign, type QuickAssignMode, type QuickAssignResult,
} from '../api/budget'
import { useDb } from '../api/db'
import { useNotice } from '../components/ui'
import { addMonths, monthName, type Month } from '../lib/dates'
import { isConflict, isMissingFunction, messageOf } from '../lib/errors'
import { formatCents } from '../lib/money'
import { plainName } from './model'
import { useInvalidateBudget, useOfferUndo } from './useBudget'

export function useQuickAssignPreview(budgetId: string, month: Month) {
  const db = useDb()
  return useQuery({
    queryKey: quickAssignKey(budgetId, month),
    queryFn: () => fetchQuickAssignPreview(db, budgetId, month),
  })
}

const count = (n: number) => `${n} ${n === 1 ? 'category' : 'categories'}`

/**
 * What the notice says after a whole-month quick assign changed `n` categories (one by name), and
 * its Undo's name; `returned` is what Reduce overfunding gave back to Ready to Assign.
 */
export function quickAssignWords(mode: QuickAssignMode, month: Month, changed: string[], returned = 0): { text: string; undo: string } {
  const to = changed.length === 1 ? plainName(changed[0]!) : count(changed.length)
  const last = monthName(addMonths(month, -1))
  const undo = `quick assign of ${to}`
  switch (mode) {
    case 'assigned_last_month': return { text: `Assigned ${last}'s amounts to ${to}.`, undo }
    case 'spent_last_month': return { text: `Assigned what ${last} spent to ${to}.`, undo }
    case 'average_assigned': return { text: `Assigned the three-month average to ${to}.`, undo }
    case 'average_spent': return { text: `Assigned the three-month average spent to ${to}.`, undo }
    case 'reduce_overfunding': return { text: `Returned ${formatCents(returned)} from ${to} to Ready to Assign.`, undo }
    case 'reset': return { text: `Reset ${to} to zero.`, undo }
  }
}

/** A whole-month quick assign; `names` gives each category's name for the notice. */
export function useQuickAssign(budgetId: string, month: Month, names: (categoryId: string) => string) {
  const db = useDb()
  const qc = useQueryClient()
  const invalidate = useInvalidateBudget(budgetId)
  const offerUndo = useOfferUndo(budgetId)
  const { notify } = useNotice()
  return useMutation({
    mutationFn: (mode: QuickAssignMode): Promise<QuickAssignResult> => quickAssign(db, budgetId, month, mode),
    onSettled: () => invalidate(),
    onSuccess: (r, mode) => {
      if (r.changed.length === 0) {
        notify('Nothing changed: every category already had that amount.', 'info')
        return
      }
      const returned = r.changed.reduce((sum, c) => sum + c.before - c.after, 0)
      offerUndo(quickAssignWords(mode, month, r.changed.map((c) => names(c.category_id)), returned), undoQuickAssign(month, r.changed))
    },
    onError: (e) => {
      if (isMissingFunction(e)) {
        qc.setQueryData(quickAssignKey(budgetId, month), null)
        notify('Quick assign is not on this server yet; nothing was changed.', 'error')
      } else {
        notify(isConflict(e)
          ? 'A category changed on the other phone a moment ago. The month is reloaded; nothing was assigned.'
          : messageOf(e), 'error')
      }
    },
  })
}
