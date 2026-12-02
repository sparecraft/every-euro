// eb-sync (docs/bank-sync.md §2, §8): routine sync. pg_cron calls it through pg_net at 06:00,
// 12:00 and 18:00 UTC (three of the four background fetches a day the RTS allows per account).
// Background work: the caller proves itself with header x-cron-secret equal to the Edge Function
// secret CRON_SECRET; the service role is used only after that.
//
// Request:  POST {} with x-cron-secret
// Response: 202 {runs: [run_id], busy, reaped} once the runs exist (the pulls go on in their
//           own invocations) | 401 | 405 | 500 {error}
//
// First reap_stale_runs() ends runs whose lease ran out (a crashed invocation), then
// eb_sync_begin() creates one eb-sync run per active or expiring connection with a live session
// and no run already running, each bank account with date_from = the later of last_booked_date
// − 7 days and today − 89 days, and no PSU details: a background fetch sends no PSU headers.
// Each run goes to its own eb-sync-worker invocation (the M3a pull, eb-pull.ts: balances, then
// paged transactions through the eb_* steps), so every connection gets its own wall clock; a
// run no worker took is ended at once as worker_start_failed. Deployed with verify_jwt = false.
import { serviceRpc } from '../_shared/db.ts'
import { resumeRun, startWorker, type PullState } from '../_shared/eb-pull.ts'
import { CodedError, cronRefusal, edgeWaitUntil, json, type Env, type Fetch, type WaitUntil } from '../_shared/http.ts'
import { log } from '../_shared/log.ts'

const FN = 'eb-sync'

export interface Deps {
  fetch?: Fetch
  /** null: as if the runtime had no waitUntil (the fan-out then happens before the answer) */
  waitUntil?: WaitUntil | null
  /** the sync's "today" (Europe/Dublin); the database's own when absent */
  today?: string
}

interface Begun {
  runs: { run_id: string; connection_id: string; state: PullState }[]
  busy: number
}

export async function handle(req: Request, env: Env, deps: Deps = {}): Promise<Response> {
  if (req.method !== 'POST') return json(405, { error: 'method' })
  const refused = cronRefusal(req, env)
  if (refused) {
    log({ fn: FN, status: refused.code === 'refused' ? 'refused' : 'error', error_code: refused.code === 'refused' ? null : refused.code })
    return json(refused.status, { error: refused.error })
  }
  const fetchFn = deps.fetch ?? fetch
  try {
    const rpc = serviceRpc(env, fetchFn)
    const reaped = await rpc<number>('reap_stale_runs', {})
    if (reaped > 0) log({ fn: FN, status: 'reaped', count: reaped })
    const begun = await rpc<Begun>('eb_sync_begin', { p_today: deps.today ?? null })

    const fanOut = async () => {
      await Promise.all(begun.runs.map(async (run) => {
        if (await startWorker(env, fetchFn, run.run_id, run.state)) {
          log({ fn: FN, run_id: run.run_id, connection_id: run.connection_id, status: 'started' })
          return
        }
        // no worker took the run: end it now rather than leave it to the reaper
        try {
          const taken = await resumeRun(rpc, run.run_id, run.state)
          if (taken) {
            await rpc('eb_run_finish', { p_run: run.run_id, p_lease: taken.state.lease ?? null, p_status: 'error',
                                         p_error_code: 'worker_start_failed', p_needs_reconsent: false })
          }
        } catch {
          // the reaper ends it within 15 minutes
        }
        log({ fn: FN, run_id: run.run_id, connection_id: run.connection_id, status: 'error', error_code: 'worker_start_failed' })
      }))
    }
    const waitUntil = deps.waitUntil === undefined ? edgeWaitUntil() : deps.waitUntil
    if (waitUntil) waitUntil(fanOut())
    else await fanOut()
    log({ fn: FN, status: 'ok', count: begun.runs.length })
    return json(202, { runs: begun.runs.map((r) => r.run_id), busy: begun.busy, reaped })
  } catch (e) {
    const err = e instanceof CodedError ? e : new CodedError('unexpected')
    log({ fn: FN, status: 'error', error_code: err.code })
    return json(500, { error: err.code })
  }
}

// Deno (Supabase Edge Runtime) serves it; the tests import handle() without this.
const deno = (globalThis as unknown as { Deno?: { serve(h: (req: Request) => Promise<Response>): unknown; env: Env } }).Deno
if (deno) deno.serve((req) => handle(req, deno.env))
