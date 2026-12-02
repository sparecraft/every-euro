// The broker-balances Edge Function (M6; docs/bank-sync.md §2, §10; budget-rules.md §9) through its
// real handler: the cron secret first; per Trading 212 link the key and secret from the Edge
// Function secrets <prefix>_KEY and <prefix>_SECRET, GET /equity/account/summary on the live host
// with Basic auth, 5 seconds between accounts, totalValue to cents, a balance adjustment only when
// the value changed, the link's last_balance_at or last_error_code, and one sync_runs row. Trading
// 212 is the synthetic responses in tests/fixtures/trading212 behind an injected fetch (no
// network); the database is PGlite with every migration, reached through a PostgREST stand-in.
import { readFileSync } from 'node:fs'
import type { PGlite } from '@electric-sql/pglite'
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest'
import { freshDb, rpcAsService } from '../engine/tests/harness'
import { seedWorld, type World } from '../engine/tests/seed'
import { basicAuth, handle, PAUSE_MS, SUMMARY_URL, toCents } from '../supabase/functions/broker-balances/index.ts'
import type { Env } from '../supabase/functions/_shared/http.ts'

const SUPABASE_URL = 'https://test-ref.supabase.co'
const SERVICE_KEY = 'sb_secret_test_only'
const CRON_SECRET = 'test-cron-secret-0123456789abcdef'
const TODAY = '2026-10-22'
// invented test credentials, one pair per person
const KEYS: Record<string, string> = {
  T212_1_KEY: 'w-test-key-000', T212_1_SECRET: 'w-test-secret-000', T212_2_KEY: 's-test-key-111', T212_2_SECRET: 's-test-secret-111',
}
const summary = (name: string) => readFileSync(new URL(`./fixtures/trading212/${name}`, import.meta.url), 'utf8')

let db: PGlite
let world: World
let links: Record<'w' | 's' | 'x', string>
const pg = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows

const envOf = (extra: Record<string, string | undefined> = {}): Env => {
  const values: Record<string, string | undefined> = { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY, CRON_SECRET, ...KEYS, ...extra }
  return { get: (k) => values[k] }
}

interface Seen { method: string; url: string; authorization?: string }
/** Each person's Trading 212 answer, by their Basic credentials. */
type Answer = { file: string } | { status: number; file?: string } | { throws: true }
function fakeNet(answers: Record<string, Answer>) {
  const seen: Seen[] = []
  const fetchFn = async (url: string, init: RequestInit = {}) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries())
    seen.push({ method: init.method ?? 'GET', url, authorization: headers.authorization })
    const u = new URL(url)
    if (u.origin === SUPABASE_URL && u.pathname.startsWith('/rest/v1/rpc/')) {
      if (headers.apikey !== SERVICE_KEY) return new Response(JSON.stringify({ message: 'no key' }), { status: 401 })
      try {
        const out = await rpcAsService(db, u.pathname.slice('/rest/v1/rpc/'.length), JSON.parse(String(init.body ?? '{}')))
        return new Response(JSON.stringify(out), { status: 200 })
      } catch (e) {
        const err = e as { code?: string; message: string }
        return new Response(JSON.stringify({ code: err.code ?? 'XX000', message: err.message }), { status: 400 })
      }
    }
    if (url === SUMMARY_URL) {
      const who = Object.keys(answers).find((p) => headers.authorization === basicAuth(KEYS[`${p}_KEY`]!, KEYS[`${p}_SECRET`]!))
      const a = who ? answers[who]! : { status: 401 }
      if ('throws' in a) throw new TypeError('network down')
      if ('status' in a) return new Response(a.file ? summary(a.file) : '{"code":"AuthenticationFailed"}', { status: a.status })
      return new Response(summary(a.file), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    throw new Error(`unexpected request ${url}`)
  }
  return { seen, fetchFn }
}

let logs: string[]
let slept: number[]
async function run(answers: Record<string, Answer>, opts: { env?: Env; secret?: string | null } = {}) {
  const net = fakeNet(answers)
  slept = []
  logs = []
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => void logs.push(String(line)))
  const headers: Record<string, string> = opts.secret === null ? {} : { 'x-cron-secret': opts.secret ?? CRON_SECRET }
  const res = await handle(new Request(`${SUPABASE_URL}/functions/v1/broker-balances`, { method: 'POST', body: '{}', headers }),
    opts.env ?? envOf(), { fetch: net.fetchFn, today: TODAY, sleep: async (ms) => void slept.push(ms) })
  return { res, body: await res.json() as Record<string, unknown>, seen: net.seen }
}
afterEach(() => vi.restoreAllMocks())

const balance = async (account: string) => Number((await pg<{ b: string }>(
  `select coalesce(sum(amount), 0)::text as b from public.transactions where account_id = $1 and deleted_at is null`, [account]))[0]!.b)
const adjustments = (account: string) => pg<{ amount: number; date: string; source: string; category_id: string | null }>(
  `select amount::int, date::text, import_source::text as source, category_id from public.transactions
   where account_id = $1 and kind = 'balance_adjustment' and deleted_at is null order by created_at`, [account])
const linkState = async (id: string) => (await pg<{ at: boolean; code: string | null }>(
  `select last_balance_at is not null as at, last_error_code as code from public.broker_links where id = $1`, [id]))[0]!

beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
  // the seed's links all name T212_X; here each person names their own key, and x's has no secret
  const ids = async (owner: string) => (await pg<{ id: string }>(`select id from public.broker_links where owner_user_id = $1`, [owner]))[0]!.id
  links = { w: await ids(world.users.w), s: await ids(world.users.s), x: await ids(world.users.x) }
  await pg(`update public.broker_links set secret_prefix = 'T212_1' where id = $1`, [links.w])
  await pg(`update public.broker_links set secret_prefix = 'T212_2' where id = $1`, [links.s])
})

describe('broker-balances: parsing', () => {
  test('totalValue becomes whole cents, half away from zero, never through a float multiplication', () => {
    expect([toCents(15234.57), toCents(15301.005), toCents(1.005), toCents(0.004), toCents(-0.005), toCents(2001.1), toCents(0), toCents('12.3')])
      .toEqual([1523457, 1530101, 101, 0, -1, 200110, 0, 1230])
    expect([toCents(1e21), toCents(Number.NaN), toCents(null), toCents('1,234.00'), toCents(undefined), toCents({})])
      .toEqual([null, null, null, null, null, null])
  })

  test('Basic auth is base64 of key:secret', () => {
    expect(basicAuth('k', 's')).toBe(`Basic ${Buffer.from('k:s').toString('base64')}`)
  })
})

describe('broker-balances: the handler', () => {
  test('without the cron secret, or with a wrong one, nothing is read or written', async () => {
    for (const secret of [null, 'wrong', `${CRON_SECRET}x`]) {
      const { res, seen } = await run({}, { secret })
      expect(res.status).toBe(401)
      expect(seen).toEqual([])
    }
    const { res, seen } = await run({}, { env: envOf({ CRON_SECRET: undefined }) })
    expect(res.status).toBe(500)
    expect(seen).toEqual([])
    expect((await handle(new Request(`${SUPABASE_URL}/functions/v1/broker-balances`), envOf())).status).toBe(405)
  })

  test('first run: each person\'s summary with their own key, 5 s apart, the value as an adjustment; a missing secret is that link\'s error', async () => {
    const { res, body, seen } = await run({ T212_1: { file: 'account-summary.json' }, T212_2: { file: 'account-summary-isa.json' } })
    expect(res.status).toBe(200)
    expect(body).toMatchObject({ links: 3, ok: 2, changed: 2, errors: 1, status: 'partial' })
    const t212 = seen.filter((s) => s.url === SUMMARY_URL)
    expect(t212.map((s) => s.authorization)).toEqual(expect.arrayContaining([
      basicAuth(KEYS.T212_1_KEY!, KEYS.T212_1_SECRET!), basicAuth(KEYS.T212_2_KEY!, KEYS.T212_2_SECRET!)]))
    expect(t212).toHaveLength(2)
    expect(t212.every((s) => s.method === 'GET')).toBe(true)
    expect(slept).toEqual([PAUSE_MS, PAUSE_MS])
    expect(await adjustments(world.budgets.W.brokerage)).toEqual([{ amount: 1523457, date: TODAY, source: 'broker_api', category_id: null }])
    expect(await balance(world.budgets.S.brokerage)).toBe(200110)
    expect(await linkState(links.w)).toEqual({ at: true, code: null })
    expect(await linkState(links.x)).toEqual({ at: false, code: 't212_credentials_missing' })
    expect(await pg(`select status::text, error_code, rows_new, rows_updated from public.sync_runs where id = $1`, [body.run_id]))
      .toEqual([{ status: 'partial', error_code: 't212_credentials_missing', rows_new: 2, rows_updated: 2 }])
    // no budget number moved: off-budget rows have no category (rules §9)
    expect(await pg(`select count(*)::int as n from public.v_budget_lines where account_id = $1 and role <> 'off_budget'`,
      [world.budgets.W.brokerage])).toEqual([{ n: 0 }])
  })

  test('the same value again writes nothing; a new value writes only the difference', async () => {
    let r = await run({ T212_1: { file: 'account-summary.json' }, T212_2: { file: 'account-summary-isa.json' } })
    expect(r.body).toMatchObject({ ok: 2, changed: 0 })
    expect(await adjustments(world.budgets.W.brokerage)).toHaveLength(1)
    r = await run({ T212_1: { file: 'account-summary-later.json' }, T212_2: { file: 'account-summary-isa.json' } })
    expect(r.body).toMatchObject({ ok: 2, changed: 1 })
    expect((await adjustments(world.budgets.W.brokerage)).map((a) => a.amount)).toEqual([1523457, 6644])
    expect(await balance(world.budgets.W.brokerage)).toBe(1530101)
  })

  test('401, 429, a network failure, another currency and a broken body are codes on the link; every link failing is an error run', async () => {
    const cases: [Answer, string][] = [
      [{ status: 401 }, 't212_unauthorised'],
      [{ status: 429, file: 'error-rate-limit.json' }, 't212_rate_limited'],
      [{ status: 503 }, 't212_http_5xx'],
      [{ throws: true }, 't212_unreachable'],
      [{ file: 'account-summary-gbp.json' }, 't212_currency_mismatch'],
      [{ status: 200, file: 'error-rate-limit.json' }, 't212_format'],
    ]
    for (const [answer, code] of cases) {
      const before = await balance(world.budgets.W.brokerage)
      const { body } = await run({ T212_1: answer, T212_2: answer })
      expect({ code, body }).toMatchObject({ code, body: { ok: 0, errors: 3, status: 'error' } })
      expect(await linkState(links.w)).toMatchObject({ code })
      expect(await balance(world.budgets.W.brokerage)).toBe(before)
      expect(await pg(`select status::text, error_code from public.sync_runs where id = $1`, [body.run_id]))
        .toEqual([{ status: 'error', error_code: expect.stringMatching(/^t212_/) }])
    }
    // the next good read clears the code
    await run({ T212_1: { file: 'account-summary-later.json' }, T212_2: { file: 'account-summary-isa.json' } })
    expect(await linkState(links.w)).toEqual({ at: true, code: null })
  })

  test('logs carry only the logger\'s fields: never a key, a secret or a body', async () => {
    await run({ T212_1: { file: 'account-summary.json' }, T212_2: { status: 401 } })
    expect(logs.length).toBeGreaterThan(0)
    for (const line of logs) {
      const entry = JSON.parse(line) as Record<string, unknown>
      expect(Object.keys(entry).every((k) => ['fn', 'run_id', 'connection_id', 'account_uid', 'status', 'count', 'error_code'].includes(k))).toBe(true)
      for (const v of Object.values(KEYS)) expect(line).not.toContain(v)
      expect(line).not.toContain('15234')
    }
  })

  test('a closed account is not read; no links means an ok run with nothing done', async () => {
    // S's account closes (moved out to zero first): its link stays but the job skips it
    const S = world.budgets.S
    await pg(`update public.transactions set deleted_at = now() where account_id = $1`, [S.brokerage])
    await pg(`update public.accounts set closed_at = now() where id = $1`, [S.brokerage])
    let r = await run({ T212_1: { file: 'account-summary-later.json' }, T212_2: { file: 'account-summary-isa.json' } })
    expect(r.body).toMatchObject({ links: 2, ok: 1, errors: 1 })
    expect(r.seen.filter((s) => s.url === SUMMARY_URL)).toHaveLength(1)
    await pg(`delete from public.broker_links`)
    r = await run({})
    expect(r.body).toMatchObject({ links: 0, ok: 0, errors: 0, status: 'ok' })
    expect(r.seen.filter((s) => s.url === SUMMARY_URL)).toEqual([])
    expect(slept).toEqual([])
  })
})
