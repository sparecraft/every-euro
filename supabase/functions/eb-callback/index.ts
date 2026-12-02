// eb-callback (docs/bank-sync.md §2, §3 steps 2–3; AGENTS.md decision 11): the bank sent the
// browser to /auth/callback, usually Safari and without a session; that page posts the code
// and the state here. The single-use state nonce is the only proof needed.
//
// Request:  POST {code, state}
// Response: 200 {run_id, accounts, renewed, history_gap} | 400 {error: bad_request |
//           state_invalid} | 502 {error: <Enable Banking code>} | 500 {error}
//
// eb_claim_state() matches and clears the nonce in one statement (no row: replay or expiry),
// then POST /sessions exchanges the code, and eb_store_session() stores the session and its
// valid_until, upserts the accounts by identification_hash (mappings kept, new uids), sets the
// connection active and creates the run with the browser's IP and user agent for the PSU
// headers: eb-initial for a first connection (the full history), eb-reconsent for a renewal
// (M3c, bank-sync.md §9: the last 89 days of the feeds fetched before, the full history of new
// ones; the consent alerts resolved; history_gap {from, to} when the old consent had lapsed for
// more than 89 days). The answer goes back at once; the pull continues in the background of this
// invocation (EdgeRuntime.waitUntil) because Revolut releases older history only for five
// minutes after consent, or, without waitUntil, in an eb-sync-worker invocation. Never logs
// the code, the state or the session id. Deployed with verify_jwt = false.
import { serviceRpc } from '../_shared/db.ts'
import { ebClient, type SessionResponse } from '../_shared/eb-client.ts'
import { pull, resumeRun, startWorker, type PullState } from '../_shared/eb-pull.ts'
import { ebJwtProvider } from '../_shared/eb-jwt.ts'
import { maskIban } from '../_shared/eb-rows.ts'
import { clientIp, CodedError, cors, edgeWaitUntil, json, preflight, readJson, type Env, type Fetch, type WaitUntil } from '../_shared/http.ts'
import { log } from '../_shared/log.ts'

const FN = 'eb-callback'

export interface Deps {
  fetch?: Fetch
  now?: () => number
  /** null: as if the runtime had no waitUntil */
  waitUntil?: WaitUntil | null
  today?: string
}

interface Claimed {
  connection_id: string
  owner_user_id: string
  eb_application_id: string
  key_secret_name: string
  aspsp_name: string
}

export function sessionAccounts(session: SessionResponse) {
  return (Array.isArray(session.accounts) ? session.accounts : [])
    .filter((a) => typeof a.uid === 'string' && typeof a.identification_hash === 'string' && a.identification_hash !== '')
    .map((a) => ({
      uid: a.uid,
      identification_hash: a.identification_hash,
      name: [a.name, a.product, a.details].find((x): x is string => typeof x === 'string' && x.trim() !== '') ?? null,
      iban_masked: maskIban(a.account_id?.iban) ?? (typeof a.account_id?.other?.identification === 'string'
        ? `…${a.account_id.other.identification.slice(-4)}` : null),
      currency: typeof a.currency === 'string' ? a.currency.toUpperCase() : null,
    }))
}

export async function handle(req: Request, env: Env, deps: Deps = {}): Promise<Response> {
  const pre = preflight(req)
  if (pre) return pre
  const headers = cors(req)
  if (req.method !== 'POST') return json(405, { error: 'method' }, headers)
  const fetchFn = deps.fetch ?? fetch
  const now = deps.now ?? Date.now
  const startedAt = now()

  const body = await readJson(req)
  const code = body?.code
  const state = body?.state
  if (typeof code !== 'string' || !/^[\x21-\x7e]{1,2048}$/.test(code) || typeof state !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(state)) {
    return json(400, { error: 'bad_request' }, headers)
  }

  let connectionId: string | null = null
  try {
    const rpc = serviceRpc(env, fetchFn)
    const conn = await rpc<Claimed | null>('eb_claim_state', { p_state: state })
    if (!conn) {
      log({ fn: FN, status: 'refused', error_code: 'state_invalid' })
      return json(400, { error: 'state_invalid' }, headers)
    }
    connectionId = conn.connection_id

    let session: SessionResponse
    try {
      const client = ebClient({ fetch: fetchFn, jwt: ebJwtProvider(env, conn.key_secret_name, conn.eb_application_id, now) })
      session = await client.createSession(code)
      if (typeof session.session_id !== 'string' || session.session_id === '') throw new CodedError('eb_session_invalid', 502)
    } catch (e) {
      const err = e instanceof CodedError ? e : new CodedError('unexpected')
      await rpc('eb_note_error', { p_connection: conn.connection_id, p_error_code: err.code }).catch(() => undefined)
      log({ fn: FN, connection_id: conn.connection_id, status: 'error', error_code: err.code })
      return json(err.status >= 500 ? err.status : 502, { error: err.code }, headers)
    }

    const accounts = sessionAccounts(session)
    const validUntil = typeof session.access?.valid_until === 'string' ? session.access.valid_until : null
    const stored = await rpc<{ run_id: string; state: PullState; renewed?: boolean; history_gap?: { from: string; to: string } | null }>(
      'eb_store_session', {
        p_connection: conn.connection_id, p_session_id: session.session_id, p_valid_until: validUntil, p_accounts: accounts,
        p_psu: { ip: clientIp(req), user_agent: req.headers.get('user-agent')?.slice(0, 400) ?? null }, p_today: deps.today ?? null,
      })

    const waitUntil = deps.waitUntil === undefined ? edgeWaitUntil() : deps.waitUntil
    if (waitUntil) {
      const resumed = await resumeRun(rpc, stored.run_id, stored.state)
      if (resumed) waitUntil(pull(resumed, { env, fetch: fetchFn, rpc, now, startedAt, today: deps.today }))
    } else if (!(await startWorker(env, fetchFn, stored.run_id, stored.state))) {
      log({ fn: FN, run_id: stored.run_id, status: 'error', error_code: 'worker_start_failed' })
    }
    log({ fn: FN, run_id: stored.run_id, connection_id: conn.connection_id, status: stored.renewed ? 'renewed' : 'ok', count: accounts.length })
    return json(200, { run_id: stored.run_id, accounts: accounts.length, renewed: stored.renewed === true,
                       history_gap: stored.history_gap ?? null }, headers)
  } catch (e) {
    const err = e instanceof CodedError ? e : new CodedError('unexpected')
    log({ fn: FN, connection_id: connectionId, status: 'error', error_code: err.code })
    return json(500, { error: err.code }, headers)
  }
}

// Deno (Supabase Edge Runtime) serves it; the tests import handle() without this.
const deno = (globalThis as unknown as { Deno?: { serve(h: (req: Request) => Promise<Response>): unknown; env: Env } }).Deno
if (deno) deno.serve((req) => handle(req, deno.env))
