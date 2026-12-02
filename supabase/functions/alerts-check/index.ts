// alerts-check (docs/bank-sync.md §2, §9): the daily check, pg_cron at 07:00 UTC through pg_net.
// Background work: header x-cron-secret equal to the Edge Function secret CRON_SECRET; the
// service role is used only after that.
//
// Request:  POST {} with x-cron-secret
// Response: 200 {run_id, raised, updated, resolved, expiring, expired, renewed} | 401 | 405 | 500
//
// Everything is one SQL function, run_alerts_check() (migration 20261022050000), so the PGlite
// tests cover the logic: connections become expiring 14 days before valid_until and
// needs_reconsent once it has passed, and every alert kind (consent_expiring, needs_reconsent,
// sync_failed, review_pile, held_rows, over_assigned, pending_stale, possible_duplicate) is
// raised or resolved by its condition; the run is a sync_runs row (job alerts-check). Deployed
// with verify_jwt = false.
import { serviceRpc } from '../_shared/db.ts'
import { CodedError, cronRefusal, json, type Env, type Fetch } from '../_shared/http.ts'
import { log } from '../_shared/log.ts'

const FN = 'alerts-check'

export interface Deps {
  fetch?: Fetch
  today?: string
}

interface Checked {
  run_id: string
  raised: number
  updated: number
  resolved: number
}

export async function handle(req: Request, env: Env, deps: Deps = {}): Promise<Response> {
  if (req.method !== 'POST') return json(405, { error: 'method' })
  const refused = cronRefusal(req, env)
  if (refused) {
    log({ fn: FN, status: refused.code === 'refused' ? 'refused' : 'error', error_code: refused.code === 'refused' ? null : refused.code })
    return json(refused.status, { error: refused.error })
  }
  try {
    const rpc = serviceRpc(env, deps.fetch ?? fetch)
    const out = await rpc<Checked>('run_alerts_check', { p_today: deps.today ?? null })
    log({ fn: FN, run_id: out.run_id, status: 'ok', count: out.raised })
    return json(200, out)
  } catch (e) {
    const err = e instanceof CodedError ? e : new CodedError('unexpected')
    log({ fn: FN, status: 'error', error_code: err.code })
    return json(500, { error: err.code })
  }
}

// Deno (Supabase Edge Runtime) serves it; the tests import handle() without this.
const deno = (globalThis as unknown as { Deno?: { serve(h: (req: Request) => Promise<Response>): unknown; env: Env } }).Deno
if (deno) deno.serve((req) => handle(req, deno.env))
