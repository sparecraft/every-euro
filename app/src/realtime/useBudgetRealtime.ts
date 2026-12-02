// Realtime between the two phones (data-model.md §6): postgres_changes on assignments and
// transactions of one budget, under the subscriber's row-level security, invalidate that
// budget's queries at most once a second.
import { useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { budgetKeys } from '../api/budget'
import type { Db } from '../api/db'
import { coalesce } from '../lib/coalesce'

export const REALTIME_TABLES = ['assignments', 'transactions'] as const
export const REFETCH_WINDOW_MS = 1000

export function subscribeToBudget(db: Db, budgetId: string, onChange: () => void): () => void {
  const trigger = coalesce(onChange, REFETCH_WINDOW_MS)
  let channel = db.channel(`budget:${budgetId}`)
  for (const table of REALTIME_TABLES) {
    channel = channel.on('postgres_changes', { event: '*', schema: 'public', table, filter: `budget_id=eq.${budgetId}` },
      () => trigger())
  }
  channel.subscribe()
  return () => {
    trigger.cancel()
    void db.removeChannel(channel)
  }
}

export function useBudgetRealtime(db: Db, budgetId: string): void {
  const qc = useQueryClient()
  useEffect(
    () => subscribeToBudget(db, budgetId, () => void qc.invalidateQueries({ queryKey: budgetKeys.budget(budgetId) })),
    [db, qc, budgetId],
  )
}
