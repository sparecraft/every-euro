// Test doubles for the Enable Banking flow: a Supabase project (JWKS, PostgREST's RPC endpoint
// over a PGlite database, the Functions endpoint of eb-sync-worker) and the Enable Banking API
// replaying tests/fixtures/enable-banking, behind one injected fetch. Keys are generated per
// test run and never written anywhere.
import { readFileSync } from 'node:fs'
import type { PGlite } from '@electric-sql/pglite'
import { rpcAsService } from '../engine/tests/harness'
import { b64urlToBytes, b64urlToText, bytesToB64, textToB64url, bytesToB64url } from '../supabase/functions/_shared/b64.ts'
import type { Env, Fetch } from '../supabase/functions/_shared/http.ts'

export const SUPABASE_URL = 'https://test-ref.supabase.co'
export const SERVICE_KEY = 'sb_secret_test_only'
export const ANON_KEY = 'sb_publishable_test_only'
export const CRON_SECRET = 'test-cron-secret-0123456789abcdef'
export const APP_ID = '0a0a0a0a-1111-4222-8333-444444444444'
export const EB = 'https://api.enablebanking.com'

export const fixture = <T = unknown>(name: string): T =>
  JSON.parse(readFileSync(new URL(`./fixtures/enable-banking/${name}`, import.meta.url), 'utf8')) as T

export interface Seen {
  method: string
  url: string
  path: string
  headers: Record<string, string>
  body: unknown
}

export interface Keys {
  ebPrivateB64: string
  ebPublic: CryptoKey
  userPrivate: CryptoKey
  userJwk: JsonWebKey & { kid: string }
}

export async function makeKeys(): Promise<Keys> {
  const eb = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'])
  const user = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  return {
    ebPrivateB64: bytesToB64(new Uint8Array(await crypto.subtle.exportKey('pkcs8', eb.privateKey))),
    ebPublic: eb.publicKey,
    userPrivate: user.privateKey,
    userJwk: { ...(await crypto.subtle.exportKey('jwk', user.publicKey)), kid: 'test-signing-key', alg: 'ES256', use: 'sig' },
  }
}

/**
 * A Supabase access token as Auth issues it for a password session (ES256, the project's
 * issuer, aal1); `claims` overrides.
 */
export async function userToken(keys: Keys, sub: string, nowMs: number, claims: Record<string, unknown> = {}): Promise<string> {
  const h = textToB64url(JSON.stringify({ alg: 'ES256', kid: keys.userJwk.kid, typ: 'JWT' }))
  const p = textToB64url(JSON.stringify({
    iss: `${SUPABASE_URL}/auth/v1`, sub, aud: 'authenticated', role: 'authenticated', aal: 'aal1',
    iat: Math.floor(nowMs / 1000), exp: Math.floor(nowMs / 1000) + 3600, session_id: 'auth-session', ...claims,
  }))
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.userPrivate, new TextEncoder().encode(`${h}.${p}`)))
  return `${h}.${p}.${bytesToB64url(sig)}`
}

export function envOf(keys: Keys, extra: Record<string, string | undefined> = {}): Env {
  const values: Record<string, string | undefined> = {
    SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY, SUPABASE_ANON_KEY: ANON_KEY, CRON_SECRET,
    EB_SANDBOX_KEY_B64: keys.ebPrivateB64, ...extra,
  }
  return { get: (k) => values[k] }
}

export interface Bank {
  /** which /sessions response the next code exchange returns */
  sessions: string
  /** per account uid: the transaction pages by continuation key ('' = the first page) */
  pages: Record<string, Record<string, string>>
  balances: Record<string, string>
  /** a status and body to answer GET /transactions with instead */
  failTransactions?: { status: number; body: unknown }
  /** the same for one account uid only */
  failTransactionsFor?: Record<string, { status: number; body: unknown }>
  /** a status and body to answer DELETE /sessions/{id} with instead of 200 session-deleted.json */
  failDeleteSession?: { status: number; body: unknown }
}

export interface Fake {
  fetch: Fetch
  seen: Seen[]
  bank: Bank
  /** the worker's handler, set by the test (the self-POST of a handoff lands there) */
  worker?: (req: Request) => Promise<Response>
}

async function verifyEbJwt(keys: Keys, auth: string | undefined): Promise<boolean> {
  const token = /^Bearer (.+)$/.exec(auth ?? '')?.[1]
  if (!token) return false
  const [h, p, s] = token.split('.') as [string, string, string]
  const header = JSON.parse(b64urlToText(h)) as { kid?: string; alg?: string }
  const claims = JSON.parse(b64urlToText(p)) as { iss?: string; aud?: string; iat?: number; exp?: number }
  if (header.alg !== 'RS256' || header.kid !== APP_ID || claims.iss !== 'enablebanking.com' || claims.aud !== 'api.enablebanking.com') return false
  if (claims.exp !== (claims.iat ?? 0) + 3600) return false
  return crypto.subtle.verify('RSASSA-PKCS1-v1_5', keys.ebPublic, b64urlToBytes(s) as BufferSource, new TextEncoder().encode(`${h}.${p}`))
}

const reply = (status: number, body: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

export function fakeNetwork(db: PGlite, keys: Keys, bank: Bank): Fake {
  const seen: Seen[] = []
  const fake: Fake = { seen, bank, fetch: null as unknown as Fetch }
  fake.fetch = async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET'
    const headers = Object.fromEntries(new Headers(init.headers).entries())
    const text = typeof init.body === 'string' ? init.body : undefined
    const u = new URL(url)
    seen.push({ method, url, path: `${u.origin}${u.pathname}`, headers, body: text ? JSON.parse(text) : undefined })

    if (url === `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`) return reply(200, { keys: [keys.userJwk] })
    if (u.origin === SUPABASE_URL && u.pathname.startsWith('/rest/v1/rpc/')) {
      if (headers.apikey !== SERVICE_KEY) return reply(401, { message: 'no api key' })
      try {
        return reply(200, await rpcAsService(db, u.pathname.slice('/rest/v1/rpc/'.length), text ? JSON.parse(text) : {}))
      } catch (e) {
        const err = e as { code?: string; message: string }
        return reply(400, { code: err.code ?? 'XX000', message: err.message })
      }
    }
    if (url === `${SUPABASE_URL}/functions/v1/eb-sync-worker`) {
      if (!fake.worker) throw new Error('no worker handler')
      return fake.worker(new Request(url, { method, headers, body: text }))
    }
    if (u.origin === EB) {
      if (!(await verifyEbJwt(keys, headers.authorization))) return reply(401, { error: 'UNAUTHORIZED_ACCESS' })
      if (method === 'GET' && u.pathname === '/aspsps') return reply(200, fixture('aspsps.json'))
      if (method === 'POST' && u.pathname === '/auth') return reply(200, fixture('auth.json'))
      if (method === 'POST' && u.pathname === '/sessions') return reply(200, fixture(bank.sessions))
      if (method === 'DELETE' && /^\/sessions\/[A-Za-z0-9-]+$/.test(u.pathname)) {
        return bank.failDeleteSession ? reply(bank.failDeleteSession.status, bank.failDeleteSession.body)
          : reply(200, fixture('session-deleted.json'))
      }
      const m = /^\/accounts\/([^/]+)\/(balances|transactions)$/.exec(u.pathname)
      if (m && method === 'GET') {
        const [, uid, what] = m as unknown as [string, string, string]
        if (what === 'balances') return bank.balances[uid] ? reply(200, fixture(bank.balances[uid]!)) : reply(404, { error: 'ACCOUNT_DOES_NOT_EXIST' })
        const fail = bank.failTransactionsFor?.[uid] ?? bank.failTransactions
        if (fail) return reply(fail.status, fail.body)
        const name = bank.pages[uid]?.[u.searchParams.get('continuation_key') ?? '']
        return name ? reply(200, fixture(name)) : reply(422, { error: 'WRONG_CONTINUATION_KEY' })
      }
      return reply(404, { error: 'NOT_FOUND' })
    }
    throw new Error(`unexpected request ${method} ${url}`)
  }
  return fake
}

/** EdgeRuntime.waitUntil for tests: collects the background work so a test can wait for all of it. */
export function backgroundWork() {
  const pending: Promise<unknown>[] = []
  return {
    waitUntil: (p: Promise<unknown>) => void pending.push(p),
    async settle() {
      for (let i = 0; i < pending.length; i++) await pending[i]
      pending.length = 0
    },
    get count() {
      return pending.length
    },
  }
}
