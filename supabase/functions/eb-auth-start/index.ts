// eb-auth-start (docs/bank-sync.md §2, §3 step 1): the app, with the owner signed in, asks to
// connect (or renew) one bank connection; the answer is the bank's consent URL to open.
//
// Request:  POST {connection_id}, Authorization: Bearer <the user's access token>
// Response: 200 {url, valid_until} | 401/403 {error} (token) | 404 {error: not_found} (not your
//           connection) | 400 {error: bad_request} | 502 {error: <Enable Banking code>} | 500
//
// The token is verified first (project JWKS, _shared/user-auth.ts); only then is the service
// role used, and eb_auth_begin() checks bank_connections.owner_user_id = that user while it
// writes a fresh 32-byte state nonce valid for 15 minutes. One GET /aspsps per invocation gives
// the bank's maximum_consent_validity; POST /auth asks for exactly that long, psu_type personal,
// the whitelisted callback URL and the nonce as state. Deployed with verify_jwt = false.
import { randomNonce } from '../_shared/b64.ts'
import { DbCallError, serviceRpc } from '../_shared/db.ts'
import { consentSeconds, ebClient, resolveAspsp } from '../_shared/eb-client.ts'
import { ebJwtProvider } from '../_shared/eb-jwt.ts'
import { CALLBACK_URL, CodedError, cors, json, preflight, readJson, UUID, type Env, type Fetch } from '../_shared/http.ts'
import { log } from '../_shared/log.ts'
import { verifyUser } from '../_shared/user-auth.ts'

const FN = 'eb-auth-start'

export interface Deps {
  fetch?: Fetch
  now?: () => number
}

interface Begun {
  connection_id: string
  eb_application_id: string
  key_secret_name: string
  aspsp_name: string
  aspsp_country: string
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
    const nonce = randomNonce()
    let conn: Begun
    try {
      conn = await rpc<Begun>('eb_auth_begin', { p_connection: connectionId, p_user: userId, p_state: nonce })
    } catch (e) {
      if (e instanceof DbCallError && e.sqlstate === 'P0002') {
        log({ fn: FN, connection_id: connectionId, status: 'refused', error_code: 'not_owner' })
        return json(404, { error: 'not_found' }, headers)
      }
      throw e
    }
    const client = ebClient({ fetch: fetchFn, jwt: ebJwtProvider(env, conn.key_secret_name, conn.eb_application_id, now) })
    // the bank as Enable Banking writes it: the connection's name may be the app's short form
    const list = await client.aspsps(conn.aspsp_country)
    const aspsp = resolveAspsp(list, conn.aspsp_name, conn.aspsp_country)
    const seconds = consentSeconds(aspsp)
    if (!aspsp || seconds === null) {
      const names = list.filter((a) => a.country === conn.aspsp_country).map((a) => a.name)
      log({ fn: FN, connection_id: connectionId, status: 'error', error_code: 'aspsp_unknown', listed: names.length })
      return json(502, { error: 'aspsp_unknown', aspsps: names }, headers)
    }
    const validUntil = new Date(now() + seconds * 1000).toISOString()
    const auth = await client.startAuth({
      access: { valid_until: validUntil },
      aspsp: { name: aspsp.name, country: aspsp.country },
      state: nonce,
      redirect_url: CALLBACK_URL,
      psu_type: 'personal',
    })
    if (typeof auth.url !== 'string' || !auth.url.startsWith('https://')) throw new CodedError('eb_auth_url', 502)
    log({ fn: FN, connection_id: conn.connection_id, status: 'ok' })
    return json(200, { url: auth.url, valid_until: validUntil }, headers)
  } catch (e) {
    const err = e instanceof CodedError ? e : new CodedError('unexpected')
    log({ fn: FN, connection_id: connectionId, status: 'error', error_code: err.code })
    return json(err.status >= 500 ? err.status : 502, { error: err.code }, headers)
  }
}

// Deno (Supabase Edge Runtime) serves it; the tests import handle() without this.
const deno = (globalThis as unknown as { Deno?: { serve(h: (req: Request) => Promise<Response>): unknown; env: Env } }).Deno
if (deno) deno.serve((req) => handle(req, deno.env))
