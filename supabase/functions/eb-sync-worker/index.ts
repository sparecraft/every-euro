// eb-sync-worker (docs/bank-sync.md §2, §3 step 3): continues a running pull in a fresh
// invocation, when eb-callback has no EdgeRuntime.waitUntil or a pull nears its wall-clock
// budget (about 100 s of the 150 s limit). Background work: the caller proves itself with
// header x-cron-secret equal to the Edge Function secret CRON_SECRET; the service role is used
// only after that.
//
// Request:  POST {run_id, state}, x-cron-secret
// Response: 202 {run_id, hop} once the run is taken over (the pull continues in the
//           background) | 200 {run_id, status} without waitUntil (after the pull) | 409 {error:
//           stale} when the run is finished or its state moved on | 401 | 400 | 500
//
// The state is the run's last checkpoint; eb_run_resume() takes the run over only when the
// stored state is exactly that, so a repeated or late request cannot pull twice. A hop past 20
// ends the run as an error. Deployed with verify_jwt = false.
import { serviceRpc } from '../_shared/db.ts'
import { pull, resumeRun, WORKER_FN } from '../_shared/eb-pull.ts'
import { CodedError, edgeWaitUntil, json, readJson, sameSecret, UUID, type Env, type Fetch, type WaitUntil } from '../_shared/http.ts'
import { log } from '../_shared/log.ts'

const FN = WORKER_FN

export interface Deps {
  fetch?: Fetch
  now?: () => number
  waitUntil?: WaitUntil | null
  today?: string
}

export async function handle(req: Request, env: Env, deps: Deps = {}): Promise<Response> {
  if (req.method !== 'POST') return json(405, { error: 'method' })
  const secret = env.get('CRON_SECRET')
  if (!secret) {
    log({ fn: FN, status: 'error', error_code: 'cron_secret_missing' })
    return json(500, { error: 'not configured' })
  }
  if (!sameSecret(req.headers.get('x-cron-secret') ?? '', secret)) {
    log({ fn: FN, status: 'refused' })
    return json(401, { error: 'unauthorised' })
  }
  const fetchFn = deps.fetch ?? fetch
  const now = deps.now ?? Date.now
  const startedAt = now()
  const body = await readJson(req, 2_000_000)
  const runId = body?.run_id
  const state = body?.state
  if (typeof runId !== 'string' || !UUID.test(runId) || state === null || typeof state !== 'object') {
    return json(400, { error: 'bad_request' })
  }
  try {
    const rpc = serviceRpc(env, fetchFn)
    const resumed = await resumeRun(rpc, runId, state)
    if (!resumed) {
      log({ fn: FN, run_id: runId, status: 'stale' })
      return json(409, { error: 'stale' })
    }
    const work = pull(resumed, { env, fetch: fetchFn, rpc, now, startedAt, today: deps.today })
    const waitUntil = deps.waitUntil === undefined ? edgeWaitUntil() : deps.waitUntil
    if (waitUntil) {
      waitUntil(work)
      return json(202, { run_id: runId, hop: resumed.hop })
    }
    return json(200, { run_id: runId, ...(await work) })
  } catch (e) {
    const err = e instanceof CodedError ? e : new CodedError('unexpected')
    log({ fn: FN, run_id: runId, status: 'error', error_code: err.code })
    return json(500, { error: err.code })
  }
}

// Deno (Supabase Edge Runtime) serves it; the tests import handle() without this.
const deno = (globalThis as unknown as { Deno?: { serve(h: (req: Request) => Promise<Response>): unknown; env: Env } }).Deno
if (deno) deno.serve((req) => handle(req, deno.env))
