// eb-sync-now (docs/bank-sync.md §2, §8 "Sync now"): the connection's owner, in the app, asks for
// a fetch now. User-present: the owner's own IP address (the first x-forwarded-for hop) and user
// agent go as PSU headers on every bank request, so it does not count against the four
// background fetches a day (research.md §2).
//
// Request:  POST {connection_id}, Authorization: Bearer <the user's access token>
// Response: 202 {run_id} (the pull goes on in the background; the app follows sync_runs over
//           Realtime) | 401/403 {error} (token) | 403 {error: not_owner} | 409 {error:
//           not_active} (no live session: renew the consent) | 409 {error: busy, run_id} (a run
//           of this connection is running) | 429 {error: cooldown, retry_after} with Retry-After
//           (one per 10 minutes, counted from sync_runs) | 400 {error: bad_request | psu_unknown}
//           | 500 {error}
//
// The token is verified first (project JWKS, _shared/user-auth.ts); only then is the service
// role used, and eb_sync_now_begin() checks the owner, the session, the 10-minute limit and a
// running run, and creates the eb-sync-now run with the PSU details and eb-sync's date_from per
// account. The pull is eb-pull.ts, in this invocation's background (EdgeRuntime.waitUntil) or,
// without it, in an eb-sync-worker invocation. Deployed with verify_jwt = false.
import { serviceRpc } from '../_shared/db.ts'
import { pull, resumeRun, startWorker, type PullState } from '../_shared/eb-pull.ts'
import {
  clientIp, CodedError, cors, edgeWaitUntil, json, preflight, readJson, UUID, type Env, type Fetch, type WaitUntil,
} from '../_shared/http.ts'
import { log } from '../_shared/log.ts'
import { verifyUser } from '../_shared/user-auth.ts'

const FN = 'eb-sync-now'

export interface Deps {
  fetch?: Fetch
  now?: () => number
  /** null: as if the runtime had no waitUntil */
  waitUntil?: WaitUntil | null
  today?: string
}

type Begun =
  | { run_id: string; state: PullState; refused?: undefined }
  | { refused: 'not_owner' | 'not_active' | 'cooldown' | 'busy'; retry_after?: number; run_id?: string }

export async function handle(req: Request, env: Env, deps: Deps = {}): Promise<Response> {
  const pre = preflight(req)
  if (pre) return pre
  const headers = cors(req)
  if (req.method !== 'POST') return json(405, { error: 'method' }, headers)
  const fetchFn = deps.fetch ?? fetch
  const now = deps.now ?? Date.now
  const startedAt = now()

  let userId: string
  try {
    userId = (await verifyUser(req, env, fetchFn, now())).id
  } catch (e) {
    const err = e instanceof CodedError ? e : new CodedError('unexpected')
    log({ fn: FN, status: 'refused', error_code: err.code })
    return json(err.status, { error: err.code }, headers)
  }
  const body = await readJson(req)
  const connectionId = body?.connection_id
  if (typeof connectionId !== 'string' || !UUID.test(connectionId)) return json(400, { error: 'bad_request' }, headers)
  const psu = { ip: clientIp(req), user_agent: req.headers.get('user-agent')?.trim().slice(0, 400) || null }
  if (!psu.ip || !psu.user_agent) {
    // without them the fetch would count as a background one and use up the day's four
    log({ fn: FN, connection_id: connectionId, status: 'refused', error_code: 'psu_unknown' })
    return json(400, { error: 'psu_unknown' }, headers)
  }

  try {
    const rpc = serviceRpc(env, fetchFn)
    const begun = await rpc<Begun>('eb_sync_now_begin', {
      p_connection: connectionId, p_user: userId, p_psu: psu, p_today: deps.today ?? null,
    })
    if (begun.refused) {
      log({ fn: FN, connection_id: connectionId, status: 'refused', error_code: begun.refused })
      if (begun.refused === 'not_owner') return json(403, { error: 'not_owner' }, headers)
      if (begun.refused === 'cooldown') {
        const retry = Math.max(1, Math.ceil(begun.retry_after ?? 600))
        return json(429, { error: 'cooldown', retry_after: retry }, { ...headers, 'retry-after': String(retry) })
      }
      if (begun.refused === 'busy') return json(409, { error: 'busy', run_id: begun.run_id ?? null }, headers)
      return json(409, { error: 'not_active' }, headers)
    }

    const waitUntil = deps.waitUntil === undefined ? edgeWaitUntil() : deps.waitUntil
    if (waitUntil) {
      const resumed = await resumeRun(rpc, begun.run_id, begun.state)
      if (resumed) waitUntil(pull(resumed, { env, fetch: fetchFn, rpc, now, startedAt, today: deps.today, fn: FN }))
    } else if (!(await startWorker(env, fetchFn, begun.run_id, begun.state))) {
      log({ fn: FN, run_id: begun.run_id, status: 'error', error_code: 'worker_start_failed' })
    }
    log({ fn: FN, run_id: begun.run_id, connection_id: connectionId, status: 'ok' })
    return json(202, { run_id: begun.run_id }, headers)
  } catch (e) {
    const err = e instanceof CodedError ? e : new CodedError('unexpected')
    log({ fn: FN, connection_id: connectionId, status: 'error', error_code: err.code })
    return json(500, { error: err.code }, headers)
  }
}

// Deno (Supabase Edge Runtime) serves it; the tests import handle() without this.
const deno = (globalThis as unknown as { Deno?: { serve(h: (req: Request) => Promise<Response>): unknown; env: Env } }).Deno
if (deno) deno.serve((req) => handle(req, deno.env))
