// The whole M3a flow (docs/bank-sync.md §2–§4) through the real Edge Function handlers:
// eb-auth-start → the bank → eb-callback → the initial pull (in the callback's background, then
// handed to eb-sync-worker near the wall-clock budget) → mapping in the app → a re-consent that
// re-fetches everything and changes nothing → a later fetch whose booked rows convert the
// pending ones in place. Enable Banking is the recorded synthetic responses in
// tests/fixtures/enable-banking behind an injected fetch; the database is PGlite with every
// migration, reached through a PostgREST stand-in that runs the RPCs as service_role.
import { createHash } from 'node:crypto'
import type { PGlite } from '@electric-sql/pglite'
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest'
import { asUser, freshDb } from '../engine/tests/harness'
import { seedWorld, type World } from '../engine/tests/seed'
import { handle as authStart } from '../supabase/functions/eb-auth-start/index.ts'
import { handle as callback } from '../supabase/functions/eb-callback/index.ts'
import { handle as worker } from '../supabase/functions/eb-sync-worker/index.ts'
import { APP_ORIGIN, CALLBACK_URL } from '../supabase/functions/_shared/http.ts'
import { loadInstance } from '../scripts/instance.ts'
import { WALL_BUDGET_MS } from '../supabase/functions/_shared/eb-pull.ts'
import {
  APP_ID, backgroundWork, CRON_SECRET, EB, envOf, fakeNetwork, makeKeys, SUPABASE_URL, userToken, type Bank, type Fake, type Keys,
} from './eb-fakes'

const UID1 = 'a1a1a1a1-0000-4000-8000-000000000001'
const UID2 = 'a1a1a1a1-0000-4000-8000-000000000002'
const NEW1 = 'b2b2b2b2-0000-4000-8000-000000000001'
const NEW2 = 'b2b2b2b2-0000-4000-8000-000000000002'
const HASH1 = 'bW9jay1jdXJyZW50LWFjY291bnQ='
const TODAY = '2026-10-22'
const START = Date.parse('2026-10-22T05:00:00Z')
const sha16 = (id: string) => createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 16)

let db: PGlite
let world: World
let keys: Keys
let connection: string
let clock = START
const now = () => clock
const pg = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows
const asW = <T>(sql: string, params: unknown[] = []) =>
  asUser(db, world.users.w, async (tx) => (await tx.query<T>(sql, params)).rows)

const firstBank = (): Bank => ({
  sessions: 'sessions.json',
  pages: {
    [UID1]: { '': 'transactions-current-1.json', 'ck-current-page-2': 'transactions-current-2.json', 'ck-current-page-3': 'transactions-current-3.json' },
    [UID2]: { '': 'transactions-joint.json' },
  },
  balances: { [UID1]: 'balances.json', [UID2]: 'balances-joint.json' },
})

let net: Fake
let bg: ReturnType<typeof backgroundWork>
let logs: string[]
function setup(bank: Bank, opts: { pageCost?: number } = {}) {
  net = fakeNetwork(db, keys, bank)
  bg = backgroundWork()
  const inner = net.fetch
  // every bank page costs wall-clock time, so a long pull crosses the worker's budget
  net.fetch = async (url, init) => {
    if (url.startsWith(`${EB}/accounts/`) && url.includes('/transactions')) clock += opts.pageCost ?? 40_000
    return inner(url, init)
  }
  net.worker = (req) => worker(req, envOf(keys), { fetch: net.fetch, now, waitUntil: bg.waitUntil, today: TODAY })
}

beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
  keys = await makeKeys()
  ;[{ id: connection }] = await pg<{ id: string }>(
    `insert into public.bank_connections (owner_user_id, eb_application_id, key_secret_name, aspsp_name, aspsp_country)
     values ($1, $2, 'EB_SANDBOX_KEY_B64', 'Mock ASPSP', 'IE') returning id`, [world.users.w, APP_ID])
})
afterEach(() => vi.restoreAllMocks())

function captureLogs() {
  logs = []
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => void logs.push(String(line)))
}

async function startConnect(token?: string, body: unknown = { connection_id: connection }) {
  return authStart(new Request(`${SUPABASE_URL}/functions/v1/eb-auth-start`, {
    method: 'POST', body: JSON.stringify(body),
    headers: { origin: APP_ORIGIN, 'content-type': 'application/json',
               ...(token === undefined ? { authorization: `Bearer ${await userToken(keys, world.users.w, clock)}` } : token ? { authorization: `Bearer ${token}` } : {}) },
  }), envOf(keys), { fetch: net.fetch, now })
}
async function bankRedirect(code: string, state: string, waitUntil: ((p: Promise<unknown>) => void) | null = bg.waitUntil) {
  return callback(new Request(`${SUPABASE_URL}/functions/v1/eb-callback`, {
    method: 'POST', body: JSON.stringify({ code, state }),
    headers: { origin: APP_ORIGIN, 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 (iPhone; test)',
               'x-forwarded-for': '198.51.100.7, 10.0.0.1' },
  }), envOf(keys), { fetch: net.fetch, now, waitUntil, today: TODAY })
}
/** The state nonce that eb-auth-start sent to POST /auth. */
const lastState = () => (net.seen.filter((s) => s.url === `${EB}/auth`).at(-1)!.body as { state: string }).state

describe('connect', () => {
  test('eb-auth-start: a token of the owner (a password session); the nonce on the row; POST /auth for the bank\'s maximum consent', async () => {
    setup(firstBank())
    captureLogs()
    // no token, a token that names no user, someone else's connection: refused before any bank call
    expect((await startConnect('')).status).toBe(401)
    expect((await startConnect(await userToken(keys, world.users.w, clock, { sub: undefined }))).status).toBe(401)
    expect((await startConnect(await userToken(keys, world.users.w, clock, { exp: Math.floor(clock / 1000) - 120 }))).status).toBe(401)
    expect((await startConnect(await userToken(keys, world.users.w, clock, { iss: 'https://other.supabase.co/auth/v1' }))).status).toBe(401)
    const forged = (await userToken(keys, world.users.w, clock)).replace(/\.[^.]+$/, '.AAAA')
    expect((await startConnect(forged)).status).toBe(401)
    expect(net.seen.filter((s) => s.url.includes('/rest/v1/'))).toEqual([])
    const s = await startConnect(await userToken(keys, world.users.s, clock))
    expect(s.status).toBe(404)
    expect(net.seen.filter((x) => x.url.startsWith(EB))).toEqual([])

    const res = await startConnect()
    expect(res.status).toBe(200)
    expect(res.headers.get('access-control-allow-origin')).toBe(APP_ORIGIN)
    const out = await res.json() as { url: string; valid_until: string }
    expect(out.url).toMatch(/^https:\/\/mock-aspsp\.example\/consent/)
    const auth = net.seen.find((x) => x.url === `${EB}/auth`)!
    expect(auth.body).toEqual({
      access: { valid_until: new Date(clock + 15552000 * 1000).toISOString() },
      aspsp: { name: 'Mock ASPSP', country: 'IE' }, state: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      redirect_url: CALLBACK_URL, psu_type: 'personal',
    })
    expect(CALLBACK_URL).toBe(`${loadInstance().appOrigin}/auth/callback`)
    expect(net.seen.filter((x) => x.url.startsWith(`${EB}/aspsps`))).toHaveLength(1)
    const [row] = await pg<{ auth_state: string; mins: number }>(
      `select auth_state, (extract(epoch from auth_state_expires_at - now()) / 60)::float8 as mins from public.bank_connections where id = $1`, [connection])
    expect(row!.auth_state).toBe(lastState())
    expect(row!.mins).toBeGreaterThan(14)
    expect(row!.mins).toBeLessThanOrEqual(15)
    expect(logs.join('\n')).not.toContain(lastState())
  })

  test('CORS answers the app\'s origin only', async () => {
    const pre = await authStart(new Request(`${SUPABASE_URL}/functions/v1/eb-auth-start`, { method: 'OPTIONS', headers: { origin: APP_ORIGIN } }), envOf(keys))
    expect(pre.status).toBe(204)
    expect(pre.headers.get('access-control-allow-headers')).toMatch(/authorization/)
    const other = await callback(new Request(`${SUPABASE_URL}/functions/v1/eb-callback`, { method: 'OPTIONS', headers: { origin: 'https://evil.example' } }), envOf(keys))
    expect(other.status).toBe(403)
    expect(other.headers.get('access-control-allow-origin')).toBe(null)
  })
})

describe('callback and the initial pull', () => {
  let runId: string
  test('the nonce once, POST /sessions, accounts stored, the pull in the background with PSU headers and one handoff', async () => {
    captureLogs()
    const state = lastState()
    expect((await bankRedirect('mock-code-1', 'x'.repeat(43))).status).toBe(400)
    const res = await bankRedirect('mock-code-1', state)
    expect(res.status).toBe(200)
    const out = await res.json() as { run_id: string; accounts: number }
    expect(out.accounts).toBe(2)
    runId = out.run_id
    expect(net.seen.find((x) => x.url === `${EB}/sessions`)!.body).toEqual({ code: 'mock-code-1' })
    // a replayed callback is refused: the nonce was used
    expect(await (await bankRedirect('mock-code-1', state)).json()).toEqual({ error: 'state_invalid' })

    await bg.settle()
    const [run] = await pg<Record<string, unknown>>(
      `select status::text, hop, rows_new, rows_pending, rows_held, error_code, state from public.sync_runs where id = $1`, [runId])
    expect(run).toMatchObject({ status: 'ok', hop: 1, rows_new: 0, rows_pending: 0, rows_held: 12, error_code: null })
    expect((run!.state as Record<string, unknown>).psu).toBeUndefined()  // dropped when the run ends

    const data = net.seen.filter((x) => x.url.startsWith(`${EB}/accounts/`))
    expect(data.map((x) => x.url.replace(EB, ''))).toEqual([
      `/accounts/${UID1}/balances`,
      `/accounts/${UID1}/transactions?strategy=longest`,
      `/accounts/${UID1}/transactions?strategy=longest&continuation_key=ck-current-page-2`,
      `/accounts/${UID1}/transactions?strategy=longest&continuation_key=ck-current-page-3`,
      `/accounts/${UID2}/balances`,  // after the handoff, in eb-sync-worker
      `/accounts/${UID2}/transactions?strategy=longest`,
    ])
    for (const x of data) {
      expect(x.headers).toMatchObject({ 'psu-ip-address': '198.51.100.7', 'psu-user-agent': 'Mozilla/5.0 (iPhone; test)' })
    }
    const handoff = net.seen.filter((x) => x.url === `${SUPABASE_URL}/functions/v1/eb-sync-worker`)
    expect(handoff).toHaveLength(1)
    expect(handoff[0]!.headers['x-cron-secret']).toBe(CRON_SECRET)
    expect(WALL_BUDGET_MS).toBe(100_000)

    const [conn] = await pg<Record<string, unknown>>(
      `select status::text, session_id, valid_until = '2027-04-20T04:00:00Z' as until, auth_state, last_success_at is not null as ok
       from public.bank_connections where id = $1`, [connection])
    expect(conn).toEqual({ status: 'active', session_id: '5e55a0e0-0000-4000-8000-000000000001', until: true, auth_state: null, ok: true })
    const accounts = await pg<Record<string, unknown>>(
      `select eb_account_uid as uid, name, iban_masked, currency, account_id, balance_amount::int as balance, balance_type,
              last_booked_date::text, (select count(*)::int from public.bank_rows r where r.bank_account_id = ba.id) as held
       from public.bank_accounts ba where connection_id = $1 order by name`, [connection])
    expect(accounts).toEqual([
      { uid: UID1, name: 'Current Account', iban_masked: 'IE00…0001', currency: 'EUR', account_id: null, balance: 304590,
        balance_type: 'CLBD', last_booked_date: '2026-10-20', held: 9 },
      { uid: UID2, name: 'Joint Account (A & B)', iban_masked: 'IE00…0002', currency: 'EUR', account_id: null, balance: 120950,
        balance_type: 'CLAV', last_booked_date: '2026-10-10', held: 3 },
    ])
    // the code, the state and the session id never reach a log line; only the logger's fields do
    const text = logs.join('\n')
    for (const secret of ['mock-code-1', state, '5e55a0e0-0000-4000-8000-000000000001', '198.51.100.7']) expect(text).not.toContain(secret)
    for (const line of logs) {
      expect(Object.keys(JSON.parse(line)).every((k) => ['fn', 'run_id', 'connection_id', 'account_uid', 'status', 'count', 'error_code'].includes(k))).toBe(true)
    }
  })

  test('eb-sync-worker: the cron secret first; a stale state is refused', async () => {
    const env = envOf(keys)
    const before = net.seen.length
    for (const secret of [null, 'wrong']) {
      const res = await worker(new Request(`${SUPABASE_URL}/functions/v1/eb-sync-worker`, {
        method: 'POST', body: JSON.stringify({ run_id: runId, state: {} }), headers: secret ? { 'x-cron-secret': secret } : {},
      }), env, { fetch: net.fetch, now })
      expect(res.status).toBe(401)
    }
    expect(net.seen.length).toBe(before)
    const stale = await worker(new Request(`${SUPABASE_URL}/functions/v1/eb-sync-worker`, {
      method: 'POST', body: JSON.stringify({ run_id: runId, state: { v: 1, psu: null, accounts: [] } }), headers: { 'x-cron-secret': CRON_SECRET },
    }), env, { fetch: net.fetch, now, waitUntil: bg.waitUntil })
    expect(stale.status).toBe(409)
    expect(net.seen.slice(before).every((x) => !x.url.startsWith(EB))).toBe(true)
  })
})

describe('mapping, re-consent and a later fetch', () => {
  let current: string
  let joint: string
  const bankAccount = async (name: string) => (await pg<{ id: string }>(
    `select id from public.bank_accounts where connection_id = $1 and name = $2`, [connection, name]))[0]!.id
  const register = (accountId: string) => pg<{ id: string; date: string; amount: number; bank_status: string; ref: string | null; version: number }>(
    `select id, bank_date::text as date, amount::int, bank_status::text, bank_reference as ref, version from public.transactions
     where account_id = $1 and kind = 'normal' and deleted_at is null order by bank_date, amount`, [accountId])

  test('the owner maps both feeds; the held rows become the register, the opening balance matches the bank', async () => {
    const ba1 = await bankAccount('Current Account')
    const ba2 = await bankAccount('Joint Account (A & B)')
    const [{ s }] = await asW<{ s: { opening_balance: number; opened_on: string; currency: string } }>(`select public.bank_account_summary($1) as s`, [ba1])
    expect(s).toMatchObject({ opening_balance: 133500, opened_on: '2026-06-15', currency: 'EUR' })  // CLBD 3,045.90 − 1,710.90 booked
    ;[{ id: current }] = await asW<{ id: string }>(`select public.open_account($1, 'Current', 'checking', true, $2, $3, $4) as id`,
      [world.budgets.W.budget, s.opened_on, s.opening_balance, s.currency])
    const [{ r }] = await asW<{ r: Record<string, number> }>(`select public.map_bank_account($1, $2) as r`, [ba1, current])
    expect(r).toMatchObject({ applied: 9, remaining: 0, new: 9, pending: 2, held: 0 })
    const rows = await register(current)
    expect(rows.map((t) => [t.date, t.amount, t.bank_status])).toEqual([
      ['2026-06-15', 10000, 'booked'], ['2026-09-30', -200, 'booked'], ['2026-09-30', -200, 'booked'], ['2026-10-01', -85000, 'booked'],
      ['2026-10-15', -1200, 'booked'], ['2026-10-17', 250000, 'booked'], ['2026-10-20', -3000, 'pending'], ['2026-10-20', -2310, 'booked'],
      ['2026-10-21', -450, 'pending'],
    ])
    expect(rows.filter((t) => t.ref?.startsWith(`eb:${HASH1}:2026-09-30:-200:`)).map((t) => t.ref!.slice(-1)).sort()).toEqual(['1', '2'])
    const [bal] = await asW<{ cleared_balance: number; working_balance: number }>(
      `select cleared_balance::int, working_balance::int from public.account_balances($1) where account_id = $2`, [world.budgets.W.budget, current])
    expect(bal).toEqual({ cleared_balance: 304590, working_balance: 301140 })  // CLBD, and CLAV once pending rows count

    // the rent and the salary name the other side's account: the rows carry its key, the payee learned
    // it, and the account itself is nowhere in the database (bank-sync.md §5 "Payee identity")
    const keyed = await pg<{ amount: number; payee: string; counterparty_key: string; known: string }>(
      `select t.amount::int, p.name as payee, t.counterparty_key, k.payee_id::text = p.id::text as known
       from public.transactions t join public.payees p on p.id = t.payee_id
       left join public.payee_keys k on k.budget_id = t.budget_id and k.kind = 'counterparty' and k.key = t.counterparty_key
       where t.account_id = $1 and t.counterparty_key is not null order by t.amount`, [current])
    expect(keyed).toEqual([
      { amount: -85000, payee: 'Example Lettings', counterparty_key: sha16('IE00MOCK99000000000098'), known: true },
      { amount: 250000, payee: 'Example Employer', counterparty_key: sha16('IE00MOCK99000000000099'), known: true },
    ])
    // the grocer's card payment kept its merchant category code from the held row into the register
    expect(await pg(`select t.amount::int, t.source_ref ->> 'mcc' as mcc from public.transactions t
                     where t.account_id = $1 and t.source_ref ? 'mcc'`, [current])).toEqual([{ amount: -2310, mcc: '5411' }])
    const tables = await pg<{ t: string }>(
      `select table_schema || '.' || quote_ident(table_name) as t from information_schema.tables
       where table_schema in ('public', 'private') and table_type = 'BASE TABLE'`)
    for (const { t } of tables) {
      expect({ t, rows: await pg(`select 1 from ${t} x where x::text ~ 'IE00MOCK9900000000009[89]' limit 1`) }).toEqual({ t, rows: [] })
    }

    const [{ s: sj }] = await asW<{ s: { opening_balance: number; opened_on: string } }>(`select public.bank_account_summary($1) as s`, [ba2])
    expect(sj).toMatchObject({ opening_balance: 96500, opened_on: '2026-10-02' })
    ;[{ id: joint }] = await asW<{ id: string }>(`select public.open_account($1, 'Joint', 'checking', true, $2, $3) as id`,
      [world.budgets.H.budget, sj.opened_on, sj.opening_balance])
    await asW(`select public.map_bank_account($1, $2)`, [ba2, joint])
    expect((await register(joint)).map((t) => t.bank_status)).toEqual(['booked', 'booked', 'pending'])
  })

  test('a re-consent keeps every mapping, re-fetches everything without the callback\'s waitUntil, and changes nothing', async () => {
    setup({ ...firstBank(), sessions: 'sessions-reconsent.json',
            pages: { [NEW1]: firstBank().pages[UID1]!, [NEW2]: firstBank().pages[UID2]! },
            balances: { [NEW1]: 'balances.json', [NEW2]: 'balances-joint.json' } }, { pageCost: 1000 })
    const before = [...await register(current), ...await register(joint)]
    expect((await startConnect()).status).toBe(200)
    const res = await bankRedirect('mock-code-2', lastState(), null)  // no waitUntil: the callback starts eb-sync-worker
    expect(res.status).toBe(200)
    const { run_id } = await res.json() as { run_id: string }
    await bg.settle()
    expect(await pg(`select status::text, hop, rows_new, rows_updated, rows_pending, rows_held from public.sync_runs where id = $1`, [run_id]))
      .toEqual([{ status: 'ok', hop: 0, rows_new: 0, rows_updated: 0, rows_pending: 0, rows_held: 0 }])
    expect(await pg(`select eb_account_uid as uid, account_id from public.bank_accounts where connection_id = $1 order by name`, [connection]))
      .toEqual([{ uid: NEW1, account_id: current }, { uid: NEW2, account_id: joint }])
    expect([...await register(current), ...await register(joint)]).toEqual(before)
  })

  test('a later fetch books the pending rows: converted in place, the foreign one within 3%', async () => {
    setup({ sessions: 'sessions-reconsent.json', pages: { [NEW1]: { '': 'transactions-current-later.json' }, [NEW2]: { '': 'transactions-joint.json' } },
            balances: {} }, { pageCost: 1000 })
    const pendingBefore = (await register(current)).filter((t) => t.bank_status === 'pending')
    expect((await startConnect()).status).toBe(200)
    const { run_id } = await (await bankRedirect('mock-code-3', lastState())).json() as { run_id: string }
    await bg.settle()
    expect(await pg(`select status::text, rows_new, rows_updated, rows_pending from public.sync_runs where id = $1`, [run_id]))
      .toEqual([{ status: 'ok', rows_new: 0, rows_updated: 2, rows_pending: 0 }])
    const after = await register(current)
    expect(after.filter((t) => t.bank_status === 'pending')).toEqual([])
    for (const p of pendingBefore) {
      const now = after.find((t) => t.id === p.id)!
      expect(now.bank_status).toBe('booked')
      expect(now.ref).toMatch(/^eb:bW9jay1jdXJyZW50LWFjY291bnQ=:rv-ent-100[56]$/)
    }
    expect(after.find((t) => t.ref?.endsWith(':rv-ent-1006'))!.amount).toBe(-3040)
    expect(after).toHaveLength(9)
  })

  test('an expired session ends the run and asks the owner to renew the connection', async () => {
    setup({ sessions: 'sessions-reconsent.json', pages: {}, balances: {},
            failTransactions: { status: 401, body: { code: 401, message: 'Session has expired', error: 'EXPIRED_SESSION' } } })
    expect((await startConnect()).status).toBe(200)
    const { run_id } = await (await bankRedirect('mock-code-4', lastState())).json() as { run_id: string }
    await bg.settle()
    expect(await pg(`select status::text, error_code from public.sync_runs where id = $1`, [run_id]))
      .toEqual([{ status: 'error', error_code: 'EXPIRED_SESSION' }])
    expect(await pg(`select status::text from public.bank_connections where id = $1`, [connection])).toEqual([{ status: 'needs_reconsent' }])
    expect(await asW(`select kind from public.alerts where dedupe_key = $1 and resolved_at is null`, [`reconsent:${connection}`]))
      .toEqual([{ kind: 'needs_reconsent' }])
  })
})
