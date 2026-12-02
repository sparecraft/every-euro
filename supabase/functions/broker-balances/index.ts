// broker-balances (docs/bank-sync.md §2, §10; budget-rules.md §9; research.md §7): once a day,
// pg_cron at 06:30 UTC through pg_net, each Trading 212 link's account value becomes the balance
// of its off-budget account.
//
// Request:  POST {} with x-cron-secret
// Response: 200 {run_id, links, ok, changed, errors, status} | 401 | 405 | 500
//
// The caller proves itself with header x-cron-secret = the Edge Function secret CRON_SECRET; the
// service role is used only after that. broker_begin() starts the run (job broker-balances) and
// lists the links. Per link, the key and secret come from the Edge Function secrets
// <secret_prefix>_KEY and <secret_prefix>_SECRET (T212_1 … T212_4, one per household slot; SETUP.md "Add-on 4"), never from
// the database; GET /equity/account/summary on the live host with HTTP Basic auth (key:secret)
// gives totalValue in the account's currency, which becomes whole cents as a decimal string
// (half away from zero, never through a float multiplication), and broker_store_balance() records
// the difference as a balance adjustment only when the value changed (the SQL compares under the
// account's lock). Trading 212 allows one summary request per 5 seconds, so the function waits 5
// seconds between accounts. A failure on one link (missing secret, 401, 429, a different currency,
// an unreadable body) is a code on that link (broker_note_error) and the run goes on: ok, partial
// or error at the end. Logs go through _shared/log.ts only and never carry a key, a secret or a
// response body. Deployed with verify_jwt = false (supabase/config.toml).
import { serviceRpc } from '../_shared/db.ts'
import { CodedError, cronRefusal, json, type Env, type Fetch } from '../_shared/http.ts'
import { log } from '../_shared/log.ts'

export const SUMMARY_URL = 'https://live.trading212.com/api/v0/equity/account/summary'
/** research.md §7: GET /equity/account/summary allows one request per 5 seconds. */
export const PAUSE_MS = 5_000
const FN = 'broker-balances'
const TIMEOUT_MS = 20_000
/** The only secret names a link may point at (the table's check constraint says the same). */
const PREFIX = /^T212_[A-Z0-9]{1,16}$/

export interface Deps {
  fetch?: Fetch
  /** the run's date (Europe/Dublin); today's when absent */
  today?: string
  /** waits between accounts; tests pass one that records instead of sleeping */
  sleep?: (ms: number) => Promise<void>
}

interface Link {
  link_id: string
  account_id: string
  secret_prefix: string
  currency: string
  balance: number
}
interface Begun {
  run_id: string
  links: Link[]
}
interface Stored {
  adjustment: number
}

/**
 * A JSON number (or its text) of the account currency's units to whole cents: 1523.45 → 152345,
 * 0.005 → 1, -0.005 → -1. Number → shortest round-trip decimal text → digits, so 1.005 is 101
 * (never 100 from 1.005 × 100 = 100.49999…). Exponents, NaN and amounts past 2^53 cents → null.
 */
export function toCents(value: unknown): number | null {
  const text = typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : typeof value === 'string' ? value.trim() : ''
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text)
  if (!m) return null
  const sign = m[1] ?? ''
  const whole = m[2] ?? '0'
  const digits = (m[3] ?? '').padEnd(3, '0')
  let cents = Number(whole) * 100 + Number(digits.slice(0, 2))
  if (Number(digits[2]) >= 5) cents += 1
  if (!Number.isSafeInteger(cents)) return null
  return sign === '-' && cents !== 0 ? -cents : cents
}

/** HTTP Basic credentials for Trading 212: base64 of "key:secret". */
export function basicAuth(key: string, secret: string): string {
  const bytes = new TextEncoder().encode(`${key}:${secret}`)
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return `Basic ${btoa(bin)}`
}

/** GET /equity/account/summary: the account's total value in cents and its currency, or a coded failure. */
export async function readSummary(fetchFn: Fetch, key: string, secret: string): Promise<{ cents: number; currency: string | null }> {
  let res: Response
  try {
    res = await fetchFn(SUMMARY_URL, {
      method: 'GET', headers: { authorization: basicAuth(key, secret), accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch {
    throw new CodedError('t212_unreachable', 502)
  }
  if (res.status === 401 || res.status === 403) throw new CodedError('t212_unauthorised', 502)
  if (res.status === 429) throw new CodedError('t212_rate_limited', 502)
  if (res.status >= 500) throw new CodedError('t212_http_5xx', 502)
  if (!res.ok) throw new CodedError(`t212_http_${res.status}`, 502)
  let body: unknown
  try {
    body = JSON.parse(await res.text())
  } catch {
    throw new CodedError('t212_format', 502)
  }
  const summary = (body ?? {}) as { totalValue?: unknown; currency?: unknown }
  const cents = toCents(summary.totalValue)
  if (cents === null) throw new CodedError('t212_format', 502)
  const currency = typeof summary.currency === 'string' && /^[A-Za-z]{3}$/.test(summary.currency.trim())
    ? summary.currency.trim().toUpperCase() : null
  return { cents, currency }
}

function dublinToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Dublin', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date())
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export async function handle(req: Request, env: Env, deps: Deps = {}): Promise<Response> {
  if (req.method !== 'POST') return json(405, { error: 'method' })
  const refused = cronRefusal(req, env)
  if (refused) {
    log({ fn: FN, status: refused.code === 'refused' ? 'refused' : 'error', error_code: refused.code === 'refused' ? null : refused.code })
    return json(refused.status, { error: refused.error })
  }
  const fetchFn = deps.fetch ?? fetch
  const sleep = deps.sleep ?? realSleep
  const today = deps.today ?? dublinToday()
  let runId: string | null = null
  try {
    const rpc = serviceRpc(env, fetchFn)
    const begun = await rpc<Begun>('broker_begin', { p_today: today })
    runId = begun.run_id
    let ok = 0
    let changed = 0
    let errors = 0
    let firstError: string | null = null
    for (const [i, link] of begun.links.entries()) {
      if (i > 0) await sleep(PAUSE_MS)
      try {
        if (!PREFIX.test(link.secret_prefix)) throw new CodedError('t212_prefix_invalid')
        const key = env.get(`${link.secret_prefix}_KEY`)
        const secret = env.get(`${link.secret_prefix}_SECRET`)
        if (!key || !secret) throw new CodedError('t212_credentials_missing')
        const summary = await readSummary(fetchFn, key, secret)
        if (summary.currency !== null && summary.currency !== link.currency.trim().toUpperCase()) {
          throw new CodedError('t212_currency_mismatch')
        }
        const stored = await rpc<Stored>('broker_store_balance',
          { p_run: runId, p_link: link.link_id, p_balance: summary.cents, p_as_of: today })
        ok += 1
        if (stored.adjustment !== 0) changed += 1
      } catch (e) {
        const code = e instanceof CodedError ? e.code : 'unexpected'
        errors += 1
        firstError ??= code
        await rpc('broker_note_error', { p_run: runId, p_link: link.link_id, p_error_code: code }).catch(() => undefined)
      }
    }
    const status = errors === 0 ? 'ok' : ok > 0 ? 'partial' : 'error'
    await rpc('broker_finish', { p_run: runId, p_status: status, p_error_code: firstError })
    log({ fn: FN, run_id: runId, status, count: changed, error_code: firstError })
    return json(200, { run_id: runId, links: begun.links.length, ok, changed, errors, status })
  } catch (e) {
    const err = e instanceof CodedError ? e : new CodedError('unexpected')
    log({ fn: FN, run_id: runId, status: 'error', error_code: err.code })
    return json(500, { run_id: runId, error: err.code })
  }
}

// Deno (Supabase Edge Runtime) serves it; the tests import handle() without this.
const deno = (globalThis as unknown as { Deno?: { serve(h: (req: Request) => Promise<Response>): unknown; env: Env } }).Deno
if (deno) deno.serve((req) => handle(req, deno.env))
