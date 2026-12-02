// What the app opens with when it starts without a connection: a small snapshot of the screens'
// data, kept on the phone (IndexedDB, store "cache") so the installed app shows the registers, the
// add form's lists and this month's budget from the last time they loaded instead of "This loads
// when the connection is back". Kept small and plain (a phone is connected nearly all the
// time, so only what adding a transaction needs): the budget list,
// accounts, categories, groups, payees, the current month's budget and the newest
// REGISTER_ROWS_KEPT rows of each register; never reports, the review list, targets, schedules,
// bank connections or anything about logins. At most MAX_CHARS of it, for the login that loaded
// it, from this build, for at most two days, and gone when that login signs out. The session
// itself stays where Supabase keeps it; nothing here is a secret.
import { dehydrate, hydrate, type DehydratedState, type QueryClient } from '@tanstack/react-query'
import { monthOf, todayDublin } from '../lib/dates'
import { idbDelete, idbGet, idbPut } from './idb'

const KEY = 'queries'
export const MAX_AGE_MS = 2 * 86_400_000
/** about 1 MB of JSON; the registers are kept while there is room */
export const MAX_CHARS = 1_000_000
/** the newest rows of a register that go into the snapshot (a register query holds up to 200) */
export const REGISTER_ROWS_KEPT = 60
/** the build that wrote it: another build's shapes may differ, so its snapshot is dropped */
export const BUILD: string = typeof __BUILD_ID__ === 'string' ? __BUILD_ID__ : 'dev'
/** How long the app waits for the snapshot at launch before it starts without one. */
export const RESTORE_WAIT_MS = 600

const BUDGET_PARTS = new Set(['accounts', 'register', 'categories', 'groups', 'payees'])
/** these parts are per month and kept for the current month only */
const MONTH_PARTS = new Set(['month', 'category-months', 'assignments'])

/**
 * The queries kept on the phone: the budget list, the lists an add needs (BUDGET_PARTS), and this
 * month's budget (MONTH_PARTS, keyed by the month after the part). `month` is today's, in Dublin.
 */
export function isPersisted(key: readonly unknown[], month: string = monthOf(todayDublin())): boolean {
  if (key[0] === 'budgets') return key.length === 1
  if (key[0] === 'snooze-support') return true
  if (key[0] !== 'budget' || typeof key[2] !== 'string') return false
  if (BUDGET_PARTS.has(key[2])) return true
  return MONTH_PARTS.has(key[2]) && key[3] === month
}

interface Snapshot {
  build: string
  savedAt: number
  userId: string
  state: DehydratedState
}

/** The cache's persisted queries: registers cut to their newest rows and taken last, only while they fit. */
export function snapshotOf(qc: QueryClient): DehydratedState {
  const state = dehydrate(qc, {
    shouldDehydrateQuery: (q) => q.state.status === 'success' && isPersisted(q.queryKey),
    shouldDehydrateMutation: () => false,
  })
  const sized = state.queries.map((q) => {
    const register = q.queryKey[2] === 'register'
    const data = register && Array.isArray(q.state.data) ? q.state.data.slice(0, REGISTER_ROWS_KEPT) : q.state.data
    const trimmed = data === q.state.data ? q : { ...q, state: { ...q.state, data } }
    return { q: trimmed, size: JSON.stringify(data ?? null).length, register }
  })
  sized.sort((a, b) => Number(a.register) - Number(b.register))
  let total = 0
  const queries = sized.filter(({ size }) => (total + size <= MAX_CHARS ? (total += size, true) : false)).map(({ q }) => q)
  return { ...state, queries }
}

/** Puts the last snapshot of this login (this build, under two days old) in the cache; true when it did. */
export async function restoreQueries(qc: QueryClient, userId: string | null, now = Date.now()): Promise<boolean> {
  if (!userId) return false
  try {
    const snap = await idbGet<Snapshot>('cache', KEY)
    if (!snap) return false
    if (snap.build !== BUILD || snap.userId !== userId || now - snap.savedAt > MAX_AGE_MS) {
      await forgetQueries()
      return false
    }
    hydrate(qc, snap.state)
    return true
  } catch {
    return false
  }
}

/** restoreQueries, but never holding the launch up for longer than RESTORE_WAIT_MS. */
export function restoreQuickly(qc: QueryClient, userId: string | null): Promise<boolean> {
  return Promise.race([restoreQueries(qc, userId), new Promise<boolean>((r) => setTimeout(() => r(false), RESTORE_WAIT_MS))])
}

/**
 * Keeps the snapshot current: written a moment after a persisted query loads, and at once when
 * the app goes to the background (an iPhone may end it there). `userId` says whose it is; none
 * signed in, nothing is written. Returns the unsubscribe.
 */
export function persistQueries(qc: QueryClient, userId: () => string | null, delayMs = 2000): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const save = () => {
    timer = undefined
    const who = userId()
    if (!who) return
    const snap: Snapshot = { build: BUILD, savedAt: Date.now(), userId: who, state: snapshotOf(qc) }
    void idbPut('cache', snap, KEY).catch(() => undefined)
  }
  const unsubscribe = qc.getQueryCache().subscribe((event) => {
    if (event.type === 'updated' && event.action.type === 'success' && isPersisted(event.query.queryKey)) {
      timer ??= setTimeout(save, delayMs)
    }
  })
  const onHidden = () => {
    if (document.visibilityState === 'hidden' && timer !== undefined) {
      clearTimeout(timer)
      save()
    }
  }
  document.addEventListener('visibilitychange', onHidden)
  return () => {
    unsubscribe()
    if (timer !== undefined) clearTimeout(timer)
    document.removeEventListener('visibilitychange', onHidden)
  }
}

/** Signed out: nothing of that login's screens stays on the phone. */
export function forgetQueries(): Promise<void> {
  return idbDelete('cache', KEY).catch(() => undefined)
}
