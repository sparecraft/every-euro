// fx-rates (docs/bank-sync.md §2, §10; research.md §7; budget-rules.md §12): ECB reference
// rates into fx_rates as integer micro-units (units of the currency per 1 EUR × 10⁶).
//
// * Daily, from pg_cron through pg_net at 16:30 UTC: the ECB daily XML, every currency in it.
// * POST ?backfill=1 (by hand, once, or when a new currency appears): the ECB Data Portal series
//   EXR/D.<CUR>.EUR.SP00.A since 2022-01-01 for every currency an account uses, plus any named
//   in ?currencies=USD,GBP (for an account about to be opened).
//
// The caller proves itself with header x-cron-secret equal to the Edge Function secret
// CRON_SECRET (the same value pg_cron reads from Vault); nothing else happens before that
// check, and the service-role key is used only after it. Writes are upserts, so a re-run is
// harmless; each run is a sync_runs row (job fx-rates). Logs go through _shared/log.ts only.
// Deployed with verify_jwt = false (supabase/config.toml).
import { log } from '../_shared/log.ts'

export const DAILY_URL = 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml'
export const BACKFILL_FROM = '2022-01-01'
export const seriesUrl = (currency: string, from = BACKFILL_FROM) =>
  `https://data-api.ecb.europa.eu/service/data/EXR/D.${currency}.EUR.SP00.A?startPeriod=${from}&format=csvdata`

const FN = 'fx-rates'
const CHUNK = 1000
const TIMEOUT_MS = 20_000

export interface Env {
  get(name: string): string | undefined
}
type Fetch = (input: string, init?: RequestInit) => Promise<Response>

export interface Rate {
  currency: string
  date: string
  rate_micro: number
}

/** "1.0812" → 1081200: a decimal string to micro-units, rounded half up past six decimals, never through a float. */
export function toMicro(text: string): number | null {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text.trim())
  if (!m) return null
  const frac = (m[2] ?? '').padEnd(7, '0')
  let micro = Number(m[1]) * 1_000_000 + Number(frac.slice(0, 6))
  if (Number(frac[6]) >= 5) micro += 1
  return Number.isSafeInteger(micro) && micro > 0 ? micro : null
}

/** Every <Cube currency rate> under its <Cube time>, in the daily (or any eurofxref) XML. */
export function parseDaily(xml: string): Rate[] {
  const rates: Rate[] = []
  let date: string | null = null
  for (const tag of xml.matchAll(/<Cube\b([^>]*)>/g)) {
    const attrs = tag[1] ?? ''
    const time = /\btime=['"](\d{4}-\d{2}-\d{2})['"]/.exec(attrs)
    if (time) {
      date = time[1]!
      continue
    }
    const currency = /\bcurrency=['"]([A-Z]{3})['"]/.exec(attrs)?.[1]
    const rate = /\brate=['"]([0-9.]+)['"]/.exec(attrs)?.[1]
    if (date && currency && rate) {
      const micro = toMicro(rate)
      if (micro !== null) rates.push({ currency, date, rate_micro: micro })
    }
  }
  return rates
}

function csvFields(line: string): string[] {
  const out: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        field += '"'
        i++
      } else if (c === '"') quoted = false
      else field += c
    } else if (c === '"') quoted = true
    else if (c === ',') {
      out.push(field)
      field = ''
    } else field += c
  }
  out.push(field)
  return out
}

/** The Data Portal's csvdata: TIME_PERIOD and OBS_VALUE by header name; empty observations skipped. */
export function parseSeries(csv: string, currency: string): Rate[] {
  const lines = csv.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim() !== '')
  const header = csvFields(lines[0] ?? '')
  const timeAt = header.indexOf('TIME_PERIOD')
  const valueAt = header.indexOf('OBS_VALUE')
  if (timeAt < 0 || valueAt < 0) throw new RunError('ecb_series_format')
  const rates: Rate[] = []
  for (const line of lines.slice(1)) {
    const f = csvFields(line)
    const date = f[timeAt] ?? ''
    const micro = toMicro(f[valueAt] ?? '')
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && micro !== null) rates.push({ currency, date, rate_micro: micro })
  }
  return rates
}

/** A failure with a code that is safe to log and to store on the run. */
class RunError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

function sameSecret(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a)
  const y = new TextEncoder().encode(b)
  let diff = x.length ^ y.length
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0)
  return diff === 0
}

/** PostgREST with the service-role (or secret) key: only after the cron secret checked out. */
function rest(url: string, key: string, fetchFn: Fetch) {
  const base = `${url.replace(/\/+$/, '')}/rest/v1`
  const headers: Record<string, string> = { apikey: key, 'content-type': 'application/json' }
  if (key.split('.').length === 3) headers.authorization = `Bearer ${key}` // a legacy JWT key
  return async (method: string, path: string, body?: unknown, prefer?: string): Promise<unknown> => {
    const res = await fetchFn(`${base}${path}`, {
      method, headers: prefer ? { ...headers, prefer } : headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!res.ok) throw new RunError(`db_http_${res.status}`)
    const text = await res.text()
    return text ? JSON.parse(text) : null
  }
}

async function fetchText(fetchFn: Fetch, url: string, code: string): Promise<string> {
  let res: Response
  try {
    res = await fetchFn(url, { signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch {
    throw new RunError(`${code}_unreachable`)
  }
  if (!res.ok) throw new RunError(`${code}_http_${res.status}`)
  return res.text()
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

export async function handle(req: Request, env: Env, fetchFn: Fetch = fetch): Promise<Response> {
  if (req.method !== 'POST') return json(405, { error: 'POST only' })
  const secret = env.get('CRON_SECRET')
  if (!secret) {
    log({ fn: FN, status: 'error', error_code: 'cron_secret_missing' })
    return json(500, { error: 'not configured' })
  }
  if (!sameSecret(req.headers.get('x-cron-secret') ?? '', secret)) {
    log({ fn: FN, status: 'refused' })
    return json(401, { error: 'unauthorised' })
  }
  const url = env.get('SUPABASE_URL')
  const key = env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!url || !key) {
    log({ fn: FN, status: 'error', error_code: 'supabase_env_missing' })
    return json(500, { error: 'not configured' })
  }

  const params = new URL(req.url).searchParams
  const backfill = params.get('backfill') === '1'
  const asked = (params.get('currencies') ?? '').split(',').map((c) => c.trim().toUpperCase()).filter((c) => /^[A-Z]{3}$/.test(c))
  const db = rest(url, key, fetchFn)

  let runId: string | null = null
  try {
    const [run] = await db('POST', '/sync_runs', { job: FN }, 'return=representation') as { id: string }[]
    runId = run?.id ?? null
    const rates = parseDaily(await fetchText(fetchFn, DAILY_URL, 'ecb_daily'))
    if (rates.length === 0) throw new RunError('ecb_daily_empty')
    if (backfill) {
      const accounts = await db('GET', '/accounts?select=currency') as { currency: string }[]
      const currencies = [...new Set([...accounts.map((a) => a.currency.trim().toUpperCase()), ...asked])]
        .filter((c) => c !== 'EUR').sort()
      for (const currency of currencies) {
        rates.push(...parseSeries(await fetchText(fetchFn, seriesUrl(currency), 'ecb_series'), currency))
      }
    }
    for (let i = 0; i < rates.length; i += CHUNK) {
      await db('POST', '/fx_rates?on_conflict=currency,date', rates.slice(i, i + CHUNK),
        'resolution=merge-duplicates,return=minimal')
    }
    if (runId) {
      await db('PATCH', `/sync_runs?id=eq.${runId}`, { status: 'ok', finished_at: new Date().toISOString(), rows_new: rates.length },
        'return=minimal')
    }
    log({ fn: FN, run_id: runId, status: 'ok', count: rates.length })
    return json(200, { run_id: runId, rates: rates.length, backfill })
  } catch (e) {
    const code = e instanceof RunError ? e.code : 'unexpected'
    if (runId) {
      await db('PATCH', `/sync_runs?id=eq.${runId}`, { status: 'error', finished_at: new Date().toISOString(), error_code: code },
        'return=minimal').catch(() => undefined)
    }
    log({ fn: FN, run_id: runId, status: 'error', error_code: code })
    return json(502, { run_id: runId, error: code })
  }
}

// Deno (Supabase Edge Runtime) serves it; the tests import handle() without this.
const deno = (globalThis as unknown as { Deno?: { serve(h: (req: Request) => Promise<Response>): unknown; env: Env } }).Deno
if (deno) deno.serve((req) => handle(req, deno.env))
