// Sending the queue (queue.ts): one entry at a time, oldest first, each with its client id, so an
// entry whose answer was lost and is sent again still leaves one row. A row in: its budget is
// reloaded (and awaited, so the register shows the real row before the queue lets go of its
// own), then the entry goes. Unreachable or a passing fault: everything waits for the next try,
// in order. Refused: that entry needs attention (the database's words) and the rest go on.
// A split is the row, then its lines (save_split takes the whole list, so repeating it is
// harmless); lines refused after the row went in leave the row Uncategorised and say so. A
// repeat is saved once after its row, never twice: if it fails the person is told and adds it on
// the Scheduled page. One run at a time; a call while one runs gets that run.
import type { Db } from '../api/db'
import { saveSplit } from '../api/register'
import type { NoticeTone } from '../components/ui'
import { todayDublin, type IsoDate } from '../lib/dates'
import { messageOf } from '../lib/errors'
import { entryName, isHeld, markAttention, patchEntry, queueSnapshot, removeEntry, setSending, type QueuedAdd } from './queue'
import { addOnce, isRefusal, transferOnce } from './send'

export interface SyncDeps {
  db: Db
  notify: (text: string, tone?: NoticeTone) => void
  /** reloads a budget's screens once a row is in; awaited before the entry goes */
  reload: (budgetId: string) => Promise<unknown>
  today?: () => IsoDate
}

export interface SyncResult {
  sent: QueuedAdd[]
  refused: QueuedAdd[]
  /** entries still waiting after the run */
  waiting: number
}

let running: Promise<SyncResult> | null = null

/** Sends what waits; while a run is on, its promise. */
export function syncQueue(deps: SyncDeps): Promise<SyncResult> {
  running ??= run(deps).finally(() => { running = null })
  return running
}

async function signedIn(db: Db): Promise<boolean> {
  const auth = (db as Partial<Db>).auth
  if (!auth) return true
  try {
    return (await auth.getSession()).data.session !== null
  } catch {
    return false
  }
}

async function run(deps: SyncDeps): Promise<SyncResult> {
  const out: SyncResult = { sent: [], refused: [], waiting: 0 }
  const waiting = () => queueSnapshot().entries.filter((e) => e.state === 'waiting').length
  if (waiting() === 0 || !(await signedIn(deps.db))) return { ...out, waiting: waiting() }
  const tried = new Set<string>()
  for (;;) {
    const next = queueSnapshot().entries.find((e) => e.state === 'waiting' && !tried.has(e.id) && !isHeld(e.id))
    if (!next) break
    tried.add(next.id)
    setSending(next.id)
    try {
      await send(deps, next)
    } catch (e) {
      setSending(null)
      if (!isRefusal(e)) break
      await markAttention(next.id, messageOf(e))
      out.refused.push(next)
      continue
    }
    await deps.reload(next.budgetId).catch(() => undefined)
    await removeEntry(next.id)
    setSending(null)
    out.sent.push(next)
  }
  return { ...out, waiting: waiting() }
}

async function send(deps: SyncDeps, e: QueuedAdd): Promise<void> {
  if (e.kind === 'transaction') {
    const id = await addOnce(deps.db, e.input, e.id)
    if (e.lines) {
      try {
        await saveSplit(deps.db, id, e.lines)
      } catch (err) {
        if (!isRefusal(err)) throw err
        deps.notify(`${entryName(e)} is in the budget, but without its split: ${messageOf(err).replace(/\.?$/, '.')} `
          + 'It is Uncategorised in the register.', 'error')
      }
    }
  } else {
    await transferOnce(deps.db, e.input, e.id)
  }
  if (e.repeat && !e.repeatTried) {
    // marked first: an app closed in the middle never saves the schedule a second time
    await patchEntry(e.id, { repeatTried: true })
    const { saveRepeat } = await import('../scheduled/parts')
    const today = (deps.today ?? todayDublin)()
    await saveRepeat(deps.db, e.kind === 'transfer' ? {
      budgetId: e.budgetId, frequency: e.repeat, accountId: e.input.fromAccountId, date: e.input.date, amount: -e.input.amount,
      payee: null, categoryId: e.input.categoryId, memo: e.input.memo, transferAccountId: e.input.toAccountId,
      transferAmount: e.input.toAmount,
    } : {
      budgetId: e.budgetId, frequency: e.repeat, accountId: e.input.accountId, date: e.input.date, amount: e.input.amount,
      payee: e.input.payee, categoryId: e.input.categoryId, memo: e.input.memo,
    }, today, deps.notify)
  }
}

/** Tests only: a run left hanging by a test that ended. */
export function resetSyncForTests(): void {
  running = null
}
