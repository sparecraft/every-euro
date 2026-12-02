// eb-disconnect (docs/bank-sync.md §2, §9 "As built (M3c)"): the connection's owner, in the app,
// ends a bank connection. The bank session is closed at Enable Banking first (DELETE
// /sessions/{id}, which ends the consent at the bank), then the database forgets it: the
// connection becomes 'revoked', its runs end and its alerts are resolved, while its bank
// accounts, their mappings and every imported row stay ("Reconnect" is a re-consent). A
// connection that never connected is deleted instead.
//
// Request:  POST {connection_id}, Authorization: Bearer <the user's access token>
// Response: 200 {status: revoked | deleted, bank_session: closed | already_closed | none} |
//           401/403 {error} (token) | 404 {error: not_found} (not your connection) | 400
//           {error: bad_request} | 502 {error: <Enable Banking code>} (the bank session could not
//           be closed; nothing changed, try again) | 500 {error}
//
// The token is verified first (project JWKS, _shared/user-auth.ts); only then is the service
// role used. eb_disconnect_begin() checks bank_connections.owner_user_id = that user and gives the
// session id; a session the bank already ended (a session error code, or 404) counts as closed.
// eb_disconnect_finish() checks the owner again. Never logs the session id. Deployed with
// verify_jwt = false.
import { DbCallError, serviceRpc } from '../_shared/db.ts'
import { ebClient, EbError } from '../_shared/eb-client.ts'
import { ebJwtProvider } from '../_shared/eb-jwt.ts'
import { CodedError, cors, json, preflight, readJson, UUID, type Env, type Fetch } from '../_shared/http.ts'
import { log } from '../_shared/log.ts'
import { verifyUser } from '../_shared/user-auth.ts'

const FN = 'eb-disconnect'

export interface Deps {
  fetch?: Fetch
  now?: () => number
}

interface Begun {
  connection_id: string
  session_id: string | null
  eb_application_id: string
  key_secret_name: string
  aspsp_name: string
  status: string
}

export async function handle(req: Request, env: Env, deps: Deps = {}): Promise<Response> {
  const pre = preflight(req)
  if (pre) return pre
  const headers = cors(req)
  if (req.method !== 'POST') return json(405, { error: 'method' }, headers)
  const fetchFn = deps.fetch ?? fetch
  const now = deps.now ?? Date.now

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

  try {
    const rpc = serviceRpc(env, fetchFn)
    let conn: Begun
    try {
      conn = await rpc<Begun>('eb_disconnect_begin', { p_connection: connectionId, p_user: userId })
    } catch (e) {
      if (e instanceof DbCallError && e.sqlstate === 'P0002') {
        log({ fn: FN, connection_id: connectionId, status: 'refused', error_code: 'not_owner' })
        return json(404, { error: 'not_found' }, headers)
      }
      throw e
    }

    let bank: 'closed' | 'already_closed' | 'none' = 'none'
    if (conn.session_id) {
      try {
        const client = ebClient({ fetch: fetchFn, jwt: ebJwtProvider(env, conn.key_secret_name, conn.eb_application_id, now) })
        await client.deleteSession(conn.session_id)
        bank = 'closed'
      } catch (e) {
        if (!(e instanceof EbError && (e.kind === 'session' || e.httpStatus === 404))) throw e
        bank = 'already_closed'  // expired, revoked at the bank, or unknown there: nothing left to close
      }
    }

    const done = await rpc<{ status: 'revoked' | 'deleted' }>('eb_disconnect_finish', { p_connection: connectionId, p_user: userId })
    log({ fn: FN, connection_id: connectionId, status: done.status, error_code: bank === 'closed' ? null : bank })
    return json(200, { status: done.status, bank_session: bank }, headers)
  } catch (e) {
    const err = e instanceof CodedError ? e : new CodedError('unexpected')
    log({ fn: FN, connection_id: connectionId, status: 'error', error_code: err.code })
    return json(err.status >= 500 ? err.status : 502, { error: err.code }, headers)
  }
}

// Deno (Supabase Edge Runtime) serves it; the tests import handle() without this.
const deno = (globalThis as unknown as { Deno?: { serve(h: (req: Request) => Promise<Response>): unknown; env: Env } }).Deno
if (deno) deno.serve((req) => handle(req, deno.env))
