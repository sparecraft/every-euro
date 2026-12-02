// Progress of a bank pull inside the app (docs/bank-sync.md §3 step 3): postgres_changes on
// sync_runs of the owner's connections (row-level security shows nobody else's) refetch the
// connections page at most once a second while a pull runs.
import { useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { connectionKeys } from '../api/connections'
import type { Db } from '../api/db'
import { coalesce } from '../lib/coalesce'
import { REFETCH_WINDOW_MS } from './useBudgetRealtime'

export function subscribeToRuns(db: Db, connectionIds: string[], onChange: () => void): () => void {
  const trigger = coalesce(onChange, REFETCH_WINDOW_MS)
  let channel = db.channel(`sync-runs:${connectionIds.join(',')}`)
  for (const id of connectionIds) {
    channel = channel.on('postgres_changes', { event: '*', schema: 'public', table: 'sync_runs', filter: `connection_id=eq.${id}` },
      () => trigger())
  }
  channel.subscribe()
  return () => {
    trigger.cancel()
    void db.removeChannel(channel)
  }
}

export function useSyncRunsRealtime(db: Db, connectionIds: string[]): void {
  const qc = useQueryClient()
  const key = connectionIds.join(',')
  useEffect(() => {
    if (key === '') return undefined
    return subscribeToRuns(db, key.split(','), () => void qc.invalidateQueries({ queryKey: connectionKeys.all }))
  }, [db, qc, key])
}
