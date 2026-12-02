// A bank pull (docs/bank-sync.md §3 step 3, §8), shared by eb-callback (the initial pull, in the
// background of its own invocation), eb-sync-now (the owner's "Sync now") and eb-sync-worker,
// which runs eb-sync's routine runs and continues any pull after a handoff.
//
// Per account of the run's state: GET /balances once (CLBD, else ITBD, else CLAV, stored with
// the type), then GET /transactions, paging on continuation_key until there is none: with the
// account's date_from when the run has one (routine sync and Sync now: the later of
// last_booked_date − 7 days and today − 89 days, computed by the database), else
// strategy=longest and no date_from (the initial pull). PSU headers go on every request when the
// run carries the user's details (the initial pull, Sync now) and never otherwise (eb-sync's
// background fetches). Booked rows go to the
// database page by page in calls of at most 500 rows; pending rows wait in the state until the
// account's last page and then go together (one call even when there are none, which replaces
// the pending rows an earlier fetch held), so step 4's occurrence count covers the whole fetch
// and no booked row of the same fetch can claim them. eb_import_rows() puts a mapped account's
// rows through import_rows() and holds an unmapped account's rows in bank_rows, as it holds a
// page the mapped account cannot take yet (the pull goes on). The state is checkpointed after
// every page; past WALL_BUDGET_MS of this invocation the worker hands the run to a fresh
// eb-sync-worker invocation (hop + 1, refused past 20), which takes over only if the state is
// still exactly what was handed over. Every write carries the run's lease, so an invocation
// that lost the run can neither write to it nor end it.
//
// M3b: every call passes the fetch (window_from, booked_through), so last_booked_date moves only
// when an account's fetch completes (its last call), and that call counts §4 step 4's misses for
// the window. A rate limit (429) or a bank-side error on one account skips that account and the
// pull goes on with the next; the run then ends partial with the first such code. A dead
// session stops the pull (the connection needs re-consent); anything else ends it as an error.
import type { Rpc } from './db.ts'
import { DbCallError } from './db.ts'
import { ebClient, EbError, type Psu } from './eb-client.ts'
import { ebJwtProvider } from './eb-jwt.ts'
import { normaliseTransaction, pickBalance, type BankRow, type NoRefCounts } from './eb-rows.ts'
import { CodedError, type Env, type Fetch } from './http.ts'
import { log } from './log.ts'

export const WALL_BUDGET_MS = 100_000
export const MAX_ROWS_PER_CALL = 500
export const MAX_PAGES_PER_ACCOUNT = 2000
export const WORKER_FN = 'eb-sync-worker'

export type Step = 'balances' | 'transactions' | 'pending' | 'done' | 'skipped'
export interface PullAccount {
  id: string
  uid: string | null
  hash: string
  /** routine sync and Sync now: the first booking date to ask for; absent: strategy=longest */
  date_from?: string | null
  /** the newest booked date fetched so far (at most today); last_booked_date takes it when the fetch completes */
  booked_through?: string | null
  /** why this account's fetch stopped early (a rate limit or a bank-side error) */
  error_code?: string
  step?: Step
  continuation_key?: string | null
  pages?: number
  noref?: NoRefCounts
  pending?: BankRow[]
}
export interface PullState {
  v: 1
  psu: Psu | null
  accounts: PullAccount[]
  lease?: string
}
export interface Resumed {
  run_id: string
  job: string
  hop: number
  state: PullState
  connection: { connection_id: string; session_id: string | null; eb_application_id: string; key_secret_name: string; aspsp_name: string }
}
export interface PullDeps {
  env: Env
  fetch: Fetch
  rpc: Rpc
  /** wall clock, ms */
  now: () => number
  /** when this invocation started, ms */
  startedAt: number
  /** the import's "today" (Europe/Dublin); the database's own when absent */
  today?: string
  /** the function name for log lines (default eb-sync-worker) */
  fn?: string
}
export type PullOutcome =
  | { status: 'ok' | 'partial' | 'error'; error_code?: string }
  | { status: 'handed_off'; hop: number }
  | { status: 'lost' }

/** Today in Dublin as YYYY-MM-DD. */
export function dublinToday(ms: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Dublin', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(ms))
}

/** Takes over a running run whose stored state is exactly `state`; null if finished or already taken. */
export async function resumeRun(rpc: Rpc, runId: string, state: unknown): Promise<Resumed | null> {
  return await rpc<Resumed | null>('eb_run_resume', { p_run: runId, p_state: state })
}

/** POSTs the run to a fresh eb-sync-worker invocation, which answers 202 once it has taken it over. */
export async function startWorker(env: Env, fetchFn: Fetch, runId: string, state: PullState): Promise<boolean> {
  const url = env.get('SUPABASE_URL')?.replace(/\/+$/, '')
  const secret = env.get('CRON_SECRET')
  if (!url || !secret) return false
  try {
    const res = await fetchFn(`${url}/functions/v1/${WORKER_FN}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cron-secret': secret },
      body: JSON.stringify({ run_id: runId, state }),
      signal: AbortSignal.timeout(20_000),
    })
    await res.body?.cancel().catch(() => undefined)
    return res.status === 202 || res.ok
  } catch {
    return false
  }
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/** What a failure does to the run (bank-sync.md §8). */
function outcomeOf(e: unknown): { status: 'partial' | 'error'; code: string; reconsent: boolean } {
  if (e instanceof EbError) {
    if (e.kind === 'session') return { status: 'error', code: e.code, reconsent: true }
    if (e.kind === 'rate_limit' || e.kind === 'bank') return { status: 'partial', code: e.code, reconsent: false }
    return { status: 'error', code: e.code, reconsent: false }
  }
  if (e instanceof CodedError) return { status: 'error', code: e.code, reconsent: false }
  return { status: 'error', code: 'unexpected', reconsent: false }
}

const lost = (e: unknown) => e instanceof DbCallError && e.sqlstate === '55000'

export async function pull(resumed: Resumed, deps: PullDeps): Promise<PullOutcome> {
  const { rpc, env } = deps
  const FN = deps.fn ?? WORKER_FN
  const runId = resumed.run_id
  const conn = resumed.connection
  const state = resumed.state
  const today = deps.today ?? dublinToday(deps.now())
  const lease = state.lease ?? null
  let rows = 0

  const checkpoint = async (handoff = false) =>
    await rpc<{ hop: number; status: string }>('eb_run_checkpoint', { p_run: runId, p_state: state, p_handoff: handoff })
  const importRows = async (acct: PullAccount, batch: BankRow[], replacePending = false) => {
    const parts = chunks(batch, MAX_ROWS_PER_CALL)
    if (replacePending && parts.length === 0) parts.push([])
    for (const [i, part] of parts.entries()) {
      const res = await rpc<{ error?: string } | null>('eb_import_rows', {
        p_run: runId, p_lease: lease, p_bank_account: acct.id, p_rows: part, p_today: deps.today ?? null,
        p_replace_pending: replacePending && i === 0,
        p_fetch: { window_from: acct.date_from ?? null, booked_through: acct.booked_through ?? null },
      })
      // the page waits in bank_rows for apply_held_rows(); the error text stays in the database
      if (res?.error) log({ fn: FN, run_id: runId, account_uid: acct.uid, status: 'rows_held', count: part.length, error_code: 'import_refused' })
      rows += part.length
    }
  }
  const finish = async (status: 'ok' | 'partial' | 'error', code: string | null, reconsent = false): Promise<PullOutcome> => {
    try {
      await rpc('eb_run_finish', { p_run: runId, p_lease: lease, p_status: status, p_error_code: code, p_needs_reconsent: reconsent })
    } catch (e) {
      if (lost(e)) return { status: 'lost' }
      log({ fn: FN, run_id: runId, status: 'error', error_code: e instanceof CodedError ? e.code : 'finish_failed' })
      return { status: 'error', error_code: 'finish_failed' }
    }
    log({ fn: FN, run_id: runId, connection_id: conn.connection_id, status, count: rows, error_code: code })
    return code ? { status, error_code: code } : { status }
  }
  const overBudget = () => deps.now() - deps.startedAt > WALL_BUDGET_MS

  try {
    if (!conn.session_id) throw new CodedError('eb_no_session')
    const client = ebClient({ fetch: deps.fetch, jwt: ebJwtProvider(env, conn.key_secret_name, conn.eb_application_id, deps.now) })
    const psu = state.psu ?? null

    for (const acct of state.accounts) {
      acct.step ??= 'balances'
      acct.pages ??= 0
      acct.noref ??= {}
      acct.pending ??= []
      if (acct.step === 'done' || acct.step === 'skipped') continue
      if (!acct.uid) {
        acct.step = 'done'
        continue
      }
      if (overBudget()) return await handoff()

      try {
        if (acct.step === 'balances') {
          try {
            const picked = pickBalance(await client.balances(acct.uid, psu))
            if (picked) {
              await rpc('eb_store_balance', { p_run: runId, p_lease: lease, p_bank_account: acct.id, p_amount: picked.amount,
                                              p_type: picked.type, p_date: picked.date ?? today })
            }
          } catch (e) {
            // a balance is a convenience; only a dead session or the rate limit stops the account
            if (!(e instanceof EbError) || e.kind === 'session' || e.kind === 'rate_limit') throw e
            log({ fn: FN, run_id: runId, account_uid: acct.uid, status: 'balance_unavailable', error_code: e.code })
          }
          acct.step = 'transactions'
          await checkpoint()
        }

        while (acct.step === 'transactions') {
          if (overBudget()) return await handoff()
          if (acct.pages >= MAX_PAGES_PER_ACCOUNT) throw new CodedError('eb_paging_limit')
          const query = acct.date_from
            ? { date_from: acct.date_from, continuation_key: acct.continuation_key ?? null }
            : { strategy: 'longest' as const, continuation_key: acct.continuation_key ?? null }
          const page = await client.transactions(acct.uid, query, psu)
          const booked: BankRow[] = []
          for (const tx of page.transactions) {
            const row = normaliseTransaction(tx, acct.hash, acct.noref, today)
            if (!row) continue
            if (row.status === 'pending') acct.pending.push(row)
            else {
              booked.push(row)
              const through = row.date > today ? today : row.date
              if (!acct.booked_through || through > acct.booked_through) acct.booked_through = through
            }
          }
          await importRows(acct, booked)
          acct.pages += 1
          const next = page.continuation_key || null
          if (next !== null && next === acct.continuation_key) throw new CodedError('eb_paging_loop')
          acct.continuation_key = next
          if (next === null) acct.step = 'pending'
          await checkpoint()
        }

        if (acct.step === 'pending') {
          await importRows(acct, acct.pending, true)
          acct.pending = []
          acct.step = 'done'
          await checkpoint()
        }
      } catch (e) {
        // a rate limit or a bank-side error stops this account only; its fetch is incomplete, so
        // its pending rows and booked_through are dropped and last_booked_date stays (bank-sync.md §8)
        if (!(e instanceof EbError) || (e.kind !== 'rate_limit' && e.kind !== 'bank')) throw e
        acct.step = 'skipped'
        acct.error_code = e.code
        acct.pending = []
        acct.booked_through = null
        acct.continuation_key = null
        await checkpoint()
        log({ fn: FN, run_id: runId, account_uid: acct.uid, status: 'account_skipped', error_code: e.code })
        continue
      }
      log({ fn: FN, run_id: runId, account_uid: acct.uid, status: 'account_done', count: acct.pages })
    }
    const skipped = state.accounts.find((a) => a.step === 'skipped')
    if (skipped) return await finish('partial', skipped.error_code ?? 'eb_account_skipped')
    return await finish('ok', null)
  } catch (e) {
    if (lost(e)) {
      log({ fn: FN, run_id: runId, status: 'lost' })
      return { status: 'lost' }
    }
    const o = outcomeOf(e)
    return await finish(o.status, o.code, o.reconsent)
  }

  async function handoff(): Promise<PullOutcome> {
    const next = await checkpoint(true)
    if (next.status !== 'running') {
      log({ fn: FN, run_id: runId, status: 'error', error_code: 'too_many_hops' })
      return { status: 'error', error_code: 'too_many_hops' }
    }
    if (!(await startWorker(env, deps.fetch, runId, state))) return await finish('error', 'handoff_failed')
    log({ fn: FN, run_id: runId, status: 'handed_off', count: next.hop })
    return { status: 'handed_off', hop: next.hop }
  }
}
