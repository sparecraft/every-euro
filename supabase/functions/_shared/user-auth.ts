// The caller of a user-facing function proves who they are with their Supabase access token
// (docs/bank-sync.md §2): verified here against the project's JWKS with WebCrypto, which is
// what supabase-js auth.getClaims() does for asymmetric signing keys; a token signed with a
// legacy shared secret (HS256) is checked by asking Auth itself (GET /auth/v1/user), as
// getClaims() falls back to. The claims must be the project's (iss), role authenticated, with a
// user id (sub) and not expired. Login is password-only (AGENTS.md decision 5, changed
// 2026-10-22), so the aal claim is not checked, as in the database's identity helper.
import { b64urlToBytes, b64urlToText } from './b64.ts'
import { CodedError, UUID, type Env, type Fetch } from './http.ts'

export interface User {
  id: string
}

interface Jwk extends JsonWebKey {
  kid?: string
}
const jwksCache = new Map<string, { keys: Jwk[]; at: number }>()
const JWKS_TTL_MS = 10 * 60_000
const LEEWAY_S = 30

async function jwks(base: string, env: Env, fetchFn: Fetch, refresh: boolean): Promise<Jwk[]> {
  const hit = jwksCache.get(base)
  if (hit && !refresh && Date.now() - hit.at < JWKS_TTL_MS) return hit.keys
  const anon = env.get('SUPABASE_ANON_KEY')
  let res: Response
  try {
    res = await fetchFn(`${base}/auth/v1/.well-known/jwks.json`, { headers: anon ? { apikey: anon } : {}, signal: AbortSignal.timeout(10_000) })
  } catch {
    throw new CodedError('jwks_unreachable', 503)
  }
  if (!res.ok) throw new CodedError('jwks_unavailable', 503)
  const body = await res.json().catch(() => null) as { keys?: Jwk[] } | null
  const keys = Array.isArray(body?.keys) ? body!.keys : []
  jwksCache.set(base, { keys, at: Date.now() })
  return keys
}

function algorithmOf(alg: string): { importAlg: RsaHashedImportParams | EcKeyImportParams; verifyAlg: AlgorithmIdentifier | EcdsaParams } | null {
  if (alg === 'ES256') return { importAlg: { name: 'ECDSA', namedCurve: 'P-256' }, verifyAlg: { name: 'ECDSA', hash: 'SHA-256' } }
  if (alg === 'RS256') return { importAlg: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, verifyAlg: { name: 'RSASSA-PKCS1-v1_5' } }
  return null
}

export async function verifyUser(req: Request, env: Env, fetchFn: Fetch, nowMs = Date.now()): Promise<User> {
  const url = env.get('SUPABASE_URL')?.replace(/\/+$/, '')
  if (!url) throw new CodedError('supabase_env_missing')
  const token = /^Bearer\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(req.headers.get('authorization') ?? '')?.[1]
  if (!token) throw new CodedError('token_missing', 401)
  const [h, p, s] = token.split('.') as [string, string, string]
  let header: { alg?: string; kid?: string }
  let claims: { sub?: string; role?: string; exp?: number; iss?: string }
  try {
    header = JSON.parse(b64urlToText(h))
    claims = JSON.parse(b64urlToText(p))
  } catch {
    throw new CodedError('token_invalid', 401)
  }

  const algo = algorithmOf(header.alg ?? '')
  if (algo) {
    let key = (await jwks(url, env, fetchFn, false)).find((k) => k.kid === header.kid)
    key ??= (await jwks(url, env, fetchFn, true)).find((k) => k.kid === header.kid) // a rotated key
    if (!key) throw new CodedError('token_key_unknown', 401)
    let ok = false
    try {
      const { kid: _kid, ...jwk } = key
      const cryptoKey = await crypto.subtle.importKey('jwk', jwk, algo.importAlg, false, ['verify'])
      ok = await crypto.subtle.verify(algo.verifyAlg, cryptoKey, b64urlToBytes(s) as BufferSource, new TextEncoder().encode(`${h}.${p}`))
    } catch {
      ok = false
    }
    if (!ok) throw new CodedError('token_signature', 401)
  } else if (header.alg === 'HS256') {
    const anon = env.get('SUPABASE_ANON_KEY')
    if (!anon) throw new CodedError('supabase_env_missing')
    let res: Response
    try {
      res = await fetchFn(`${url}/auth/v1/user`, { headers: { apikey: anon, authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) })
    } catch {
      throw new CodedError('auth_unreachable', 503)
    }
    if (!res.ok) throw new CodedError('token_rejected', 401)
  } else {
    throw new CodedError('token_alg', 401)
  }

  if (typeof claims.exp !== 'number' || claims.exp + LEEWAY_S < nowMs / 1000) throw new CodedError('token_expired', 401)
  if (claims.iss !== `${url}/auth/v1`) throw new CodedError('token_issuer', 401)
  if (claims.role !== 'authenticated' || typeof claims.sub !== 'string' || !UUID.test(claims.sub)) {
    throw new CodedError('token_not_a_user', 401)
  }
  return { id: claims.sub.toLowerCase() }
}
