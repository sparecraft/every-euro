// The budget's schedules (api/scheduled.ts) and their writes: each write reloads the whole budget
// (an entered row moves every number) and says what went wrong in words, EE409 as "the other phone
// changed it a moment ago". The other phone's schedule edits arrive on a Realtime channel of their
// own (scheduled:<budget>), so a database without the table never disturbs the budget's channel;
// rows the nightly run enters are transactions, which the budget's channel already carries.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { useDb, type Db } from '../api/db'
import { fetchScheduled, scheduledKeys, type Scheduled } from '../api/scheduled'
import { useNotice } from '../components/ui'
import { useInvalidateBudget } from '../budget/useBudget'
import { coalesce } from '../lib/coalesce'
import { isConflict, messageOf } from '../lib/errors'
import { REFETCH_WINDOW_MS } from '../realtime/useBudgetRealtime'

export interface ScheduledData {
  schedules: Scheduled[]
  /** this database has scheduled transactions (false until its migration is live, and while that is found out) */
  supported: boolean
  loading: boolean
  error: unknown
}

export function useScheduled(budgetId: string): ScheduledData {
  const db = useDb()
  const q = useQuery({ queryKey: scheduledKeys.list(budgetId), queryFn: () => fetchScheduled(db, budgetId) })
  return { schedules: q.data ?? [], supported: q.data != null, loading: q.isPending, error: q.error }
}

export const SCHEDULE_CONFLICT = 'This schedule changed on the other phone a moment ago. It is reloaded; try again.'

/** A schedule's write: the budget reloads whatever happens, a refusal is said in words. */
export function useScheduledWrite<A, R>(budgetId: string, fn: (db: Db, args: A) => Promise<R>) {
  const db = useDb()
  const invalidate = useInvalidateBudget(budgetId)
  const { notify } = useNotice()
  return useMutation({
    mutationFn: (args: A) => fn(db, args),
    onSettled: () => invalidate(),
    onError: (e) => notify(isConflict(e) ? SCHEDULE_CONFLICT : messageOf(e), 'error'),
  })
}

export function subscribeToScheduled(db: Db, budgetId: string, onChange: () => void): () => void {
  const trigger = coalesce(onChange, REFETCH_WINDOW_MS)
  const channel = db.channel(`scheduled:${budgetId}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'scheduled_transactions', filter: `budget_id=eq.${budgetId}` },
      () => trigger())
  channel.subscribe()
  return () => {
    trigger.cancel()
    void db.removeChannel(channel)
  }
}

/** Keeps the budget's schedules current while it is open (BudgetLayout). */
export function useScheduledRealtime(db: Db, budgetId: string): void {
  const qc = useQueryClient()
  useEffect(
    () => subscribeToScheduled(db, budgetId, () => void qc.invalidateQueries({ queryKey: scheduledKeys.list(budgetId) })),
    [db, qc, budgetId],
  )
}
