// What every Edge Function shares (docs/bank-sync.md §2): the environment and fetch it is
// given (so tests inject both), CORS for the app's origin, JSON responses, a constant-time
// secret comparison and a size-limited JSON body reader.
import { APP_ORIGIN, FORMER_ORIGINS } from './instance.ts'

export { APP_ORIGIN }
/** Whitelisted on every Enable Banking application (SETUP.md "Add-on 1"; docs/self-host.md §5 when the address moves). */
export const CALLBACK_URL = `${APP_ORIGIN}/auth/callback`
/** The app's address, and the ones it moved away from until the phones have moved too. */
const ALLOWED_ORIGINS: ReadonlySet<string> = new Set([APP_ORIGIN, ...FORMER_ORIGINS])

export interface Env {
  get(name: string): string | undefined
}
export type Fetch = (input: string, init?: RequestInit) => Promise<Response>

/** Supabase's EdgeRuntime.waitUntil, when the runtime has it: work that outlives the response. */
export type WaitUntil = (work: Promise<unknown>) => void

export function edgeWaitUntil(): WaitUntil | undefined {
  const rt = (globalThis as unknown as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } }).EdgeRuntime
  return typeof rt?.waitUntil === 'function' ? (p) => rt.waitUntil!(p) : undefined
}

/** CORS headers for the app's origins only; any other origin gets none, so browsers refuse it. */
export function cors(req: Request): Record<string, string> {
  const origin = req.headers.get('origin')
  if (origin === null || !ALLOWED_ORIGINS.has(origin)) return { vary: 'origin' }
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'authorization, apikey, content-type, x-client-info',
    'access-control-max-age': '600',
    vary: 'origin',
  }
}

/** The answer to a CORS preflight, or null for any other request. */
export function preflight(req: Request): Response | null {
  if (req.method !== 'OPTIONS') return null
  const origin = req.headers.get('origin')
  return new Response(null, { status: origin !== null && ALLOWED_ORIGINS.has(origin) ? 204 : 403, headers: cors(req) })
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  })
}

export function sameSecret(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a)
  const y = new TextEncoder().encode(b)
  let diff = x.length ^ y.length
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0)
  return diff === 0
}

/** The request's JSON object body, or null when it is missing, too large or not an object. */
export async function readJson(req: Request, maxBytes = 16_384): Promise<Record<string, unknown> | null> {
  const text = await req.text().catch(() => '')
  if (text.length === 0 || text.length > maxBytes) return null
  try {
    const value: unknown = JSON.parse(text)
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The browser's own address as the platform's proxy reports it (the first x-forwarded-for hop),
 * for the PSU headers of a user-present fetch (research.md §2). */
export function clientIp(req: Request): string | null {
  const candidates = [req.headers.get('x-forwarded-for')?.split(',')[0], req.headers.get('x-real-ip'), req.headers.get('cf-connecting-ip')]
  for (const c of candidates) {
    const ip = c?.trim()
    if (ip && /^[0-9A-Fa-f:.]{3,45}$/.test(ip)) return ip
  }
  return null
}

/** The caller of a background function proves itself with x-cron-secret = CRON_SECRET; null when it did. */
export function cronRefusal(req: Request, env: Env): { status: number; error: string; code: string } | null {
  const secret = env.get('CRON_SECRET')
  if (!secret) return { status: 500, error: 'not configured', code: 'cron_secret_missing' }
  if (!sameSecret(req.headers.get('x-cron-secret') ?? '', secret)) return { status: 401, error: 'unauthorised', code: 'refused' }
  return null
}

/** A failure with a code that is safe to log, to store on a run and to return. */
export class CodedError extends Error {
  constructor(readonly code: string, readonly status = 500) {
    super(code)
    this.name = 'CodedError'
  }
}
