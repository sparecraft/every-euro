// The fx-rates Edge Function (bank-sync.md §2, §10) against recorded synthetic ECB responses in
// tests/fixtures/ecb and a fake PostgREST: no network. The cron secret is checked before
// anything else, rates are stored as integer micro-units by upsert, the backfill covers every
// account currency plus those asked for, each run is a sync_runs row, and logs carry only the
// logger's fields.
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { DAILY_URL, handle, parseDaily, parseSeries, seriesUrl, toMicro, type Env } from '../supabase/functions/fx-rates/index.ts'

const fixture = (name: string) => readFileSync(new URL(`./fixtures/ecb/${name}`, import.meta.url), 'utf8')
const DAILY = fixture('eurofxref-daily.xml')
const USD = fixture('EXR-D.USD.EUR.SP00.A.csv')

const SECRET = 'test-cron-secret-0123456789'
const env = (extra: Record<string, string | undefined> = {}): Env => {
  const values: Record<string, string | undefined> = {
    CRON_SECRET: SECRET, SUPABASE_URL: 'https://example-ref.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_test', ...extra,
  }
  return { get: (k) => values[k] }
}

interface Call { url: string; method: string; headers: Record<string, string>; body: unknown }
function fakeNet(opts: { accounts?: string[]; ecbStatus?: number } = {}) {
  const calls: Call[] = []
  const fetchFn = vi.fn(async (url: string, init: RequestInit = {}) => {
    const call: Call = {
      url, method: init.method ?? 'GET', headers: (init.headers ?? {}) as Record<string, string>,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    }
    calls.push(call)
    if (url === DAILY_URL) return new Response(DAILY, { status: opts.ecbStatus ?? 200 })
    if (url === seriesUrl('USD')) return new Response(USD)
    if (url.startsWith('https://data-api.ecb.europa.eu/')) return new Response('KEY,TIME_PERIOD,OBS_VALUE\n')
    if (url.endsWith('/rest/v1/sync_runs') && call.method === 'POST') return new Response(JSON.stringify([{ id: 'run-1' }]), { status: 201 })
    if (url.includes('/rest/v1/accounts')) {
      return new Response(JSON.stringify((opts.accounts ?? ['EUR', 'USD', 'EUR']).map((currency) => ({ currency }))))
    }
    if (url.includes('/rest/v1/')) return new Response(null, { status: 204 })
    throw new Error(`unexpected request ${url}`)
  })
  return { calls, fetchFn }
}
const post = (query = '', secret: string | null = SECRET) =>
  new Request(`https://example-ref.supabase.co/functions/v1/fx-rates${query}`, {
    method: 'POST', headers: secret === null ? {} : { 'x-cron-secret': secret },
  })

afterEach(() => vi.restoreAllMocks())

describe('fx-rates: parsing', () => {
  test('decimal strings become micro-units without floats', () => {
    expect([toMicro('1.0812'), toMicro('161.37'), toMicro('0.84315'), toMicro('398.4'), toMicro('1.23456789'), toMicro('1.2345675')])
      .toEqual([1081200, 161370000, 843150, 398400000, 1234568, 1234568])
    expect([toMicro(''), toMicro('NaN'), toMicro('-1.2'), toMicro('0')]).toEqual([null, null, null, null])
  })

  test('the daily XML and the Data Portal series', () => {
    expect(parseDaily(DAILY)).toEqual([
      { currency: 'USD', date: '2026-10-21', rate_micro: 1081200 },
      { currency: 'JPY', date: '2026-10-21', rate_micro: 161370000 },
      { currency: 'GBP', date: '2026-10-21', rate_micro: 843150 },
      { currency: 'HUF', date: '2026-10-21', rate_micro: 398400000 },
    ])
    expect(parseSeries(USD, 'USD')).toEqual([
      { currency: 'USD', date: '2022-01-03', rate_micro: 1135500 },
      { currency: 'USD', date: '2022-01-04', rate_micro: 1127900 },
      { currency: 'USD', date: '2026-10-21', rate_micro: 1081200 },
    ])
  })
})

describe('fx-rates: the handler', () => {
  test('without the cron secret, or with a wrong one, nothing is fetched or written', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    for (const secret of [null, 'wrong', `${SECRET}x`]) {
      const { calls, fetchFn } = fakeNet()
      expect((await handle(post('', secret), env(), fetchFn)).status).toBe(401)
      expect(calls).toEqual([])
    }
    const { calls, fetchFn } = fakeNet()
    expect((await handle(post(), env({ CRON_SECRET: undefined }), fetchFn)).status).toBe(500)
    expect((await handle(new Request('https://x/functions/v1/fx-rates'), env(), fetchFn)).status).toBe(405)
    expect(calls).toEqual([])
  })

  test('daily: every rate of the XML upserted as micro-units, the run recorded', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {})
    const { calls, fetchFn } = fakeNet()
    const res = await handle(post(), env(), fetchFn)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ run_id: 'run-1', rates: 4, backfill: false })
    expect(calls.map((c) => `${c.method} ${c.url.replace('https://example-ref.supabase.co', '')}`)).toEqual([
      'POST /rest/v1/sync_runs', `GET ${DAILY_URL}`, 'POST /rest/v1/fx_rates?on_conflict=currency,date', 'PATCH /rest/v1/sync_runs?id=eq.run-1',
    ])
    expect(calls[0]!.body).toEqual({ job: 'fx-rates' })
    const upsert = calls[2]!
    expect(upsert.headers).toMatchObject({ apikey: 'sb_secret_test', prefer: 'resolution=merge-duplicates,return=minimal' })
    expect(upsert.headers.authorization).toBeUndefined()
    expect(upsert.body).toEqual(parseDaily(DAILY))
    expect(calls[3]!.body).toMatchObject({ status: 'ok', rows_new: 4 })
    expect(JSON.parse(out.mock.calls.at(-1)![0] as string)).toEqual({ fn: 'fx-rates', run_id: 'run-1', status: 'ok', count: 4 })
  })

  test('backfill: the series since 2022 for each account currency and each one asked for, never EUR', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const { calls, fetchFn } = fakeNet({ accounts: ['EUR', 'USD '] })
    const res = await handle(post('?backfill=1&currencies=gbp,EUR,bad1'), env({ SUPABASE_SERVICE_ROLE_KEY: 'aa.bb.cc' }), fetchFn)
    expect(await res.json()).toEqual({ run_id: 'run-1', rates: 7, backfill: true })
    const ecb = calls.filter((c) => c.url.startsWith('https://data-api.ecb.europa.eu/')).map((c) => c.url)
    expect(ecb).toEqual([seriesUrl('GBP'), seriesUrl('USD')])
    expect(seriesUrl('USD')).toBe('https://data-api.ecb.europa.eu/service/data/EXR/D.USD.EUR.SP00.A?startPeriod=2022-01-01&format=csvdata')
    const upsert = calls.find((c) => c.url.includes('/fx_rates'))!
    expect((upsert.body as unknown[]).length).toBe(7)
    expect(upsert.headers.authorization).toBe('Bearer aa.bb.cc')
  })

  test('an ECB failure marks the run as an error and logs only the logger\'s fields', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {})
    const { calls, fetchFn } = fakeNet({ ecbStatus: 503 })
    const res = await handle(post(), env(), fetchFn)
    expect(res.status).toBe(502)
    expect(calls.filter((c) => c.url.includes('/fx_rates'))).toEqual([])
    expect(calls.at(-1)!.body).toMatchObject({ status: 'error', error_code: 'ecb_daily_http_503' })
    for (const [line] of out.mock.calls) {
      expect(Object.keys(JSON.parse(line as string)).every((k) => ['fn', 'run_id', 'status', 'count', 'error_code'].includes(k))).toBe(true)
    }
  })
})
