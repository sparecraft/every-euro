// Keeps the phone's queue of offline adds moving (queue.ts, sync.ts) while someone is signed in:
// reads it at launch, then sends what waits at launch, when the connection comes back, when the
// app comes to the foreground or gets focus, every half minute while something waits (a phone
// can say it is online with no signal at all), and a few seconds after an add was kept while
// the phone said it was online. Each row that goes in reloads its budget. It also finds out once
// per launch, while online, whether the database takes client ids (the probe below), until it
// knows that it does. What happened is said in one notice per run. The sending code (sync.ts)
// loads only when something waits, so a launch with an empty queue carries none of it.
import { onlineManager, useQueryClient } from '@tanstack/react-query'
import { useContext, useEffect } from 'react'
import { budgetKeys } from '../api/budget'
import { DbContext, type Db } from '../api/db'
import { useAuth } from '../auth/session'
import { useNotice } from '../components/ui'
import { isMissingFunction } from '../lib/errors'
import { entryName, loadQueue, offlineAddsSupport, queueSnapshot, setOfflineAddsSupport, setQueueUser, subscribeQueue } from './queue'
import type { SyncDeps, SyncResult } from './sync'

/** How often the queue is tried while something waits. */
export const RETRY_MS = 30_000
/** How soon after an add was kept while the phone said it was online. */
export const SOON_MS = 5_000

/**
 * Whether add_transaction takes p_client_id: called with nothing to add, the new function refuses
 * the missing date (22004) and the old one is not found (PGRST202). Nothing is written either
 * way. null: not found out (offline, signed out).
 */
export async function probeOfflineAdds(db: Db): Promise<boolean | null> {
  try {
    const { error } = await db.rpc('add_transaction', { p_account: null, p_date: null, p_amount: null, p_client_id: null })
    if (error && isMissingFunction(error)) return false
    if (error?.code === '22004') return true
    return null
  } catch {
    return null
  }
}

/** The notices after a run: what went in, and what the budget refused. */
export function syncNotices(r: SyncResult): { text: string; tone: 'success' | 'error' }[] {
  const out: { text: string; tone: 'success' | 'error' }[] = []
  if (r.sent.length === 1) out.push({ text: `${entryName(r.sent[0]!)}, saved on this phone, is in the budget now.`, tone: 'success' })
  else if (r.sent.length > 1) out.push({ text: `${r.sent.length} transactions saved on this phone are in the budget now.`, tone: 'success' })
  if (r.refused.length > 0) {
    out.push({
      text: r.refused.length === 1
        ? `${entryName(r.refused[0]!)} needs attention: the budget did not take it. It is still on this phone.`
        : `${r.refused.length} transactions need attention: the budget did not take them. They are still on this phone.`,
      tone: 'error',
    })
  }
  return out
}

const waitingCount = () => queueSnapshot().entries.filter((e) => e.state === 'waiting').length

export function OfflineSync() {
  const db = useContext(DbContext)
  const { step, userId } = useAuth()
  const qc = useQueryClient()
  const { notify } = useNotice()
  const ready = step === 'ready' && db !== null && userId !== null

  useEffect(() => { setQueueUser(ready ? userId : null) }, [ready, userId])

  useEffect(() => {
    if (!ready || !db) return
    let alive = true
    let probed = false
    const deps: SyncDeps = {
      db, notify, reload: (budgetId) => qc.invalidateQueries({ queryKey: budgetKeys.budget(budgetId) }),
    }
    const kick = () => {
      if (!alive || !onlineManager.isOnline()) return
      if (!probed && offlineAddsSupport() !== true) {
        probed = true
        void probeOfflineAdds(db).then((v) => {
          if (v === null) probed = false
          else setOfflineAddsSupport(v)
        })
      }
      if (waitingCount() === 0) return
      void import('./sync').then(({ syncQueue }) => syncQueue(deps)).then((r) => {
        if (alive) for (const n of syncNotices(r)) notify(n.text, n.tone)
      })
    }
    void loadQueue().then(kick)
    const offOnline = onlineManager.subscribe((online) => { if (online) kick() })
    const onVisible = () => { if (document.visibilityState === 'visible') kick() }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', kick)
    const timer = setInterval(() => { if (waitingCount() > 0) kick() }, RETRY_MS)
    let before = waitingCount()
    const soon: ReturnType<typeof setTimeout>[] = []
    const offQueue = subscribeQueue(() => {
      const now = waitingCount()
      if (now > before) soon.push(setTimeout(kick, SOON_MS))
      before = now
    })
    return () => {
      alive = false
      offOnline()
      offQueue()
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', kick)
      clearInterval(timer)
      for (const t of soon) clearTimeout(t)
    }
  }, [ready, db, qc, notify])

  return null
}
