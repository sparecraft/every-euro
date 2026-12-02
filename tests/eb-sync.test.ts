// Routine sync, "Sync now" and the daily alerts check (M3b; docs/bank-sync.md §2, §8, §9) through
// the real Edge Function handlers: eb-sync fans each connection out to eb-sync-worker, which
// pulls with date_from = the later of last_booked_date − 7 days and today − 89 days and no PSU
// headers; a 429 on one account makes the run partial (an alert only after two such slots), a
// dead session asks for re-consent; eb-sync-now pulls for the owner with the owner's own PSU
// headers, at most once per 10 minutes; alerts-check runs run_alerts_check(). Enable Banking is the
// recorded synthetic responses in tests/fixtures/enable-banking behind an injected fetch; the
// database is PGlite with every migration, reached through a PostgREST stand-in.
import type { PGlite } from '@electric-sql/pglite'
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest'
import { asUser, freshDb, rpcAsService } from '../engine/tests/harness'
import { seedWorld, type World } from '../engine/tests/seed'
import { handle as alertsCheck } from '../supabase/functions/alerts-check/index.ts'
import { handle as ebSync } from '../supabase/functions/eb-sync/index.ts'
import { handle as syncNow } from '../supabase/functions/eb-sync-now/index.ts'
import { handle as worker } from '../supabase/functions/eb-sync-worker/index.ts'
import { APP_ORIGIN } from '../supabase/functions/_shared/http.ts'
import {
  APP_ID, backgroundWork, CRON_SECRET, EB, envOf, fakeNetwork, fixture, makeKeys, SUPABASE_URL, userToken, type Bank, type Fake, type Keys,
} from './eb-fakes'

const UID1 = 'a1a1a1a1-0000-4000-8000-000000000001'
const UID2 = 'a1a1a1a1-0000-4000-8000-000000000002'
const HASH1 = 'bW9jay1jdXJyZW50LWFjY291bnQ='
const HASH2 = 'bW9jay1qb2ludC1hY2NvdW50'
const TODAY = '2026-10-22'
const IP = '198.51.100.7'
const UA = 'Mozilla/5.0 (iPhone; test)'

let db: PGlite
let world: World
let keys: Keys
let connection: string
let current: string
let ba1: string
let ba2: string
const pg = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows
const svc = <T = unknown>(name: string, args: Record<string, unknown>) => rpcAsService<T>(db, name, args)

const bankOf = (patch: Partial<Bank> = {}): Bank => ({
  sessions: 'sessions.json',
  pages: {
    [UID1]: { '': 'transactions-current-1.json', 'ck-current-page-2': 'transactions-current-2.json', 'ck-current-page-3': 'transactions-current-3.json' },
    [UID2]: { '': 'transactions-joint.json' },
  },
  balances: { [UID1]: 'balances.json', [UID2]: 'balances-joint.json' },
  ...patch,
})

let net: Fake
let bg: ReturnType<typeof backgroundWork>
let logs: string[]
function setup(bank: Bank = bankOf()) {
  net = fakeNetwork(db, keys, bank)
  bg = backgroundWork()
  net.worker = (req) => worker(req, envOf(keys), { fetch: net.fetch, waitUntil: bg.waitUntil, today: TODAY })
  logs = []
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => void logs.push(String(line)))
}
afterEach(() => vi.restoreAllMocks())

const cron = (secret: string | null = CRON_SECRET) =>
  new Request(`${SUPABASE_URL}/functions/v1/eb-sync`, { method: 'POST', body: '{}', headers: secret ? { 'x-cron-secret': secret } : {} })
async function slot(opts: { waitUntil?: ((p: Promise<unknown>) => void) | null } = {}) {
  const res = await ebSync(cron(), envOf(keys), { fetch: net.fetch, waitUntil: opts.waitUntil === undefined ? bg.waitUntil : opts.waitUntil, today: TODAY })
  const body = await res.json() as { runs: string[]; busy: number; reaped: number }
  await bg.settle()
  return { res, body }
}
const run = async (id: string) => (await pg<Record<string, unknown>>(
  `select job, status::text, error_code, triggered_by, state, rows_new, rows_pending, rows_held from public.sync_runs where id = $1`, [id]))[0]!
const dataRequests = () => net.seen.filter((x) => x.url.startsWith(`${EB}/accounts/`))
const openAlerts = (key: string) => pg<{ kind: string; user_id: string }>(
  `select kind, user_id from public.alerts where resolved_at is null and dedupe_key = $1`, [key])

beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
  keys = await makeKeys()
  // the seed's connections have no bank behind them: only ours syncs here
  await pg(`update public.bank_connections set status = 'pending', session_id = null`)
  ;[{ id: connection }] = await pg<{ id: string }>(
    `insert into public.bank_connections (owner_user_id, eb_application_id, key_secret_name, aspsp_name, aspsp_country)
     values ($1, $2, 'EB_SANDBOX_KEY_B64', 'Mock ASPSP', 'IE') returning id`, [world.users.w, APP_ID])
  const stored = await svc<{ run_id: string; state: { accounts: { id: string; hash: string }[] } }>('eb_store_session', {
    p_connection: connection, p_session_id: '5e55a0e0-0000-4000-8000-0000000000aa', p_valid_until: '2027-04-20T04:00:00Z',
    p_accounts: [{ uid: UID1, identification_hash: HASH1, name: 'Current Account', currency: 'EUR' },
                 { uid: UID2, identification_hash: HASH2, name: 'Joint Account (A & B)', currency: 'EUR' }],
    p_psu: null,
  })
  ba1 = stored.state.accounts.find((a) => a.hash === HASH1)!.id
  ba2 = stored.state.accounts.find((a) => a.hash === HASH2)!.id
  const taken = await svc<{ state: { lease: string } }>('eb_run_resume', { p_run: stored.run_id, p_state: stored.state })
  await svc('eb_run_finish', { p_run: stored.run_id, p_lease: taken.state.lease, p_status: 'ok', p_error_code: null, p_needs_reconsent: false })
  ;[{ id: current }] = await asUser(db, world.users.w, async (tx) => (await tx.query<{ id: string }>(
    `select public.open_account($1, 'Current', 'checking', true, '2026-01-01', 0) as id`, [world.budgets.W.budget])).rows)
  await asUser(db, world.users.w, (tx) => tx.query(`select public.map_bank_account($1, $2)`, [ba1, current]))
  await pg(`update public.bank_accounts set last_booked_date = '2026-10-20' where id = $1`, [ba1])
})

describe('eb-sync', () => {
  test('the cron secret first; nothing is read or fetched without it', async () => {
    setup()
    for (const secret of [null, 'wrong']) expect((await ebSync(cron(secret), envOf(keys), { fetch: net.fetch })).status).toBe(401)
    expect((await ebSync(cron(), envOf(keys, { CRON_SECRET: undefined }), { fetch: net.fetch })).status).toBe(500)
    expect((await ebSync(new Request(`${SUPABASE_URL}/functions/v1/eb-sync`), envOf(keys), { fetch: net.fetch })).status).toBe(405)
    expect(net.seen).toEqual([])
  })

  test('202 at once, one worker per active connection, date_from per account, no PSU headers', async () => {
    setup()
    const { res, body } = await slot()
    expect(res.status).toBe(202)
    expect(body).toMatchObject({ runs: [expect.any(String)], busy: 0, reaped: 0 })
    // the fan-out: one eb-sync-worker invocation per run, with the cron secret and the run's state
    const handoffs = net.seen.filter((x) => x.url === `${SUPABASE_URL}/functions/v1/eb-sync-worker`)
    expect(handoffs).toHaveLength(1)
    expect(handoffs[0]!.headers['x-cron-secret']).toBe(CRON_SECRET)
    expect(handoffs[0]!.body).toMatchObject({ run_id: body.runs[0], state: { psu: null } })

    expect(dataRequests().map((x) => x.url.replace(EB, ''))).toEqual([
      `/accounts/${UID1}/balances`,
      `/accounts/${UID1}/transactions?date_from=2026-10-13`,  // last booked 20 Oct − 7 days
      `/accounts/${UID1}/transactions?date_from=2026-10-13&continuation_key=ck-current-page-2`,
      `/accounts/${UID1}/transactions?date_from=2026-10-13&continuation_key=ck-current-page-3`,
      `/accounts/${UID2}/balances`,
      `/accounts/${UID2}/transactions?date_from=2026-07-25`,  // never booked: today − 89 days
    ])
    for (const x of dataRequests()) {
      expect(Object.keys(x.headers).filter((h) => h.startsWith('psu-'))).toEqual([])
    }
    expect(await run(body.runs[0]!)).toMatchObject({ job: 'eb-sync', status: 'ok', error_code: null, triggered_by: null, rows_new: 7,
                                                     rows_pending: 2, rows_held: 3 })
    expect(await pg(`select id, last_booked_date::text as d from public.bank_accounts where id in ($1, $2) order by name`, [ba1, ba2]))
      .toEqual([{ id: ba1, d: '2026-10-20' }, { id: ba2, d: '2026-10-10' }])
    expect(await pg(`select status::text, last_success_at > now() - interval '1 minute' as fresh from public.bank_connections where id = $1`,
      [connection])).toEqual([{ status: 'active', fresh: true }])
    expect(await pg(`select count(*)::int as n from public.transactions where account_id = $1 and deleted_at is null and kind = 'normal'`,
      [current])).toEqual([{ n: 9 }])
    // the next slot fetches the same window again and changes nothing (the unlinked joint
    // account's pending row is the fetch's pending list again, replacing the one held before)
    setup()
    const again = await slot()
    expect(await run(again.body.runs[0]!)).toMatchObject({ status: 'ok', rows_new: 0, rows_pending: 0, rows_held: 1 })
    expect(await pg(`select count(*)::int as n from public.bank_rows where bank_account_id = $1`, [ba2])).toEqual([{ n: 3 }])
    expect(logs.join('\n')).not.toContain('5e55a0e0-0000-4000-8000-0000000000aa')
  })

  test('the reaper runs first: a run whose lease ran out ends as lease_expired, and the connection syncs again', async () => {
    setup()
    const [{ id: stuck }] = await pg<{ id: string }>(
      `insert into public.sync_runs (job, connection_id, state, started_at) values ('eb-sync', $1, '{"v":1,"psu":null,"accounts":[]}', now() - interval '20 minutes')
       returning id`, [connection])
    const { body } = await slot()
    expect(body.reaped).toBe(1)
    expect(await run(stuck)).toMatchObject({ status: 'error', error_code: 'lease_expired' })
    expect(body.runs).toHaveLength(1)
    expect(await run(body.runs[0]!)).toMatchObject({ status: 'ok' })
  })

  test('without waitUntil the fan-out happens before the answer; a run no worker takes ends at once', async () => {
    setup()
    const { res, body } = await slot({ waitUntil: null })
    expect(res.status).toBe(202)
    expect(await run(body.runs[0]!)).toMatchObject({ status: 'ok' })
    setup()
    net.worker = async () => new Response(JSON.stringify({ error: 'boom' }), { status: 500 })
    const failed = await slot()
    expect(await run(failed.body.runs[0]!)).toMatchObject({ status: 'error', error_code: 'worker_start_failed' })
    // one failed slot is no alert yet
    expect(await openAlerts(`sync_failed:${connection}`)).toEqual([])
    setup()
    expect(await run((await slot()).body.runs[0]!)).toMatchObject({ status: 'ok' })
  })

  test('a 429 on one account: the other is fetched, the run is partial; a second such slot alerts; an ok one clears it', async () => {
    const limited = () => bankOf({ failTransactionsFor: { [UID2]: { status: 429, body: fixture('error-rate-limit.json') } } })
    setup(limited())
    await pg(`update public.bank_accounts set last_booked_date = null where id = $1`, [ba2])
    const first = await slot()
    expect(await run(first.body.runs[0]!)).toMatchObject({ status: 'partial', error_code: 'ASPSP_RATE_LIMIT_EXCEEDED' })
    expect(dataRequests().filter((x) => x.url.includes(UID1) && x.url.includes('/transactions'))).toHaveLength(3)
    // the limited account's fetch is incomplete: its last booked date stays where it was
    expect(await pg(`select last_booked_date from public.bank_accounts where id = $1`, [ba2])).toEqual([{ last_booked_date: null }])
    expect(await openAlerts(`sync_failed:${connection}`)).toEqual([])

    setup(limited())
    const second = await slot()
    expect(await run(second.body.runs[0]!)).toMatchObject({ status: 'partial' })
    expect(await openAlerts(`sync_failed:${connection}`)).toEqual([{ kind: 'sync_failed', user_id: world.users.w }])

    setup()
    const third = await slot()
    expect(await run(third.body.runs[0]!)).toMatchObject({ status: 'ok' })
    expect(await openAlerts(`sync_failed:${connection}`)).toEqual([])
    expect(await pg(`select last_booked_date::text as d from public.bank_accounts where id = $1`, [ba2])).toEqual([{ d: '2026-10-10' }])
  })
})

describe('eb-sync-now', () => {
  async function tap(opts: { token?: string | null; body?: unknown; headers?: Record<string, string>; waitUntil?: ((p: Promise<unknown>) => void) | null } = {}) {
    const token = opts.token === undefined ? await userToken(keys, world.users.w, Date.now()) : opts.token
    const res = await syncNow(new Request(`${SUPABASE_URL}/functions/v1/eb-sync-now`, {
      method: 'POST', body: JSON.stringify(opts.body ?? { connection_id: connection }),
      headers: { origin: APP_ORIGIN, 'content-type': 'application/json', 'user-agent': UA, 'x-forwarded-for': `${IP}, 10.0.0.1`,
                 ...(token ? { authorization: `Bearer ${token}` } : {}), ...opts.headers },
    }), envOf(keys), { fetch: net.fetch, waitUntil: opts.waitUntil === undefined ? bg.waitUntil : opts.waitUntil, today: TODAY })
    await bg.settle()
    return res
  }

  test('a token of the owner (a password session); nobody else\'s, and never without the user\'s address', async () => {
    setup()
    expect((await tap({ token: null })).status).toBe(401)
    expect((await tap({ token: await userToken(keys, world.users.w, Date.now(), { sub: undefined }) })).status).toBe(401)
    const other = await tap({ token: await userToken(keys, world.users.s, Date.now()) })
    expect(other.status).toBe(403)
    expect(await other.json()).toEqual({ error: 'not_owner' })
    expect((await tap({ body: { connection_id: 'nope' } })).status).toBe(400)
    const noIp = await tap({ headers: { 'x-forwarded-for': '' } })
    expect(noIp.status).toBe(400)
    expect(await noIp.json()).toEqual({ error: 'psu_unknown' })
    expect(dataRequests()).toEqual([])
    expect(await pg(`select count(*)::int as n from public.sync_runs where job = 'eb-sync-now'`)).toEqual([{ n: 0 }])
  })

  test('202 {run_id}; every bank request carries the owner\'s IP and user agent; one per 10 minutes', async () => {
    setup()
    const res = await tap()
    expect(res.status).toBe(202)
    expect(res.headers.get('access-control-allow-origin')).toBe(APP_ORIGIN)
    const { run_id } = await res.json() as { run_id: string }
    expect(await run(run_id)).toMatchObject({ job: 'eb-sync-now', status: 'ok', triggered_by: world.users.w })
    expect((await run(run_id)).state).not.toHaveProperty('psu')  // dropped once the run ended
    expect(dataRequests().length).toBe(6)
    for (const x of dataRequests()) expect(x.headers).toMatchObject({ 'psu-ip-address': IP, 'psu-user-agent': UA })
    expect(dataRequests()[1]!.url).toContain('date_from=2026-10-13')
    expect(logs.join('\n')).not.toContain(IP)

    const again = await tap()
    expect(again.status).toBe(429)
    const body = await again.json() as { error: string; retry_after: number }
    expect(body.error).toBe('cooldown')
    expect(body.retry_after).toBeGreaterThan(590)
    expect(again.headers.get('retry-after')).toBe(String(body.retry_after))
    expect(dataRequests().length).toBe(6)

    // ten minutes on, while a routine run is running: busy, with that run to follow
    await pg(`update public.sync_runs set started_at = now() - interval '11 minutes' where id = $1`, [run_id])
    const [{ id: routine }] = await pg<{ id: string }>(
      `insert into public.sync_runs (job, connection_id, state) values ('eb-sync', $1, '{"v":1,"psu":null,"accounts":[]}') returning id`, [connection])
    const busy = await tap()
    expect(busy.status).toBe(409)
    expect(await busy.json()).toEqual({ error: 'busy', run_id: routine })
    await pg(`update public.sync_runs set status = 'ok' where id = $1`, [routine])

    // without waitUntil the run goes to eb-sync-worker
    const viaWorker = await tap({ waitUntil: null })
    expect(viaWorker.status).toBe(202)
    const second = (await viaWorker.json() as { run_id: string }).run_id
    expect(net.seen.filter((x) => x.url === `${SUPABASE_URL}/functions/v1/eb-sync-worker`)).toHaveLength(1)
    expect(await run(second)).toMatchObject({ job: 'eb-sync-now', status: 'ok' })
    for (const x of dataRequests().slice(6)) expect(x.headers).toMatchObject({ 'psu-ip-address': IP, 'psu-user-agent': UA })
  })
})

describe('alerts-check', () => {
  test('the cron secret, then run_alerts_check() as one sync_runs row', async () => {
    setup()
    const req = (secret: string | null) =>
      new Request(`${SUPABASE_URL}/functions/v1/alerts-check`, { method: 'POST', body: '{}', headers: secret ? { 'x-cron-secret': secret } : {} })
    expect((await alertsCheck(req('wrong'), envOf(keys), { fetch: net.fetch })).status).toBe(401)
    expect(net.seen).toEqual([])
    await pg(`update public.bank_connections set valid_until = now() + interval '5 days' where id = $1`, [connection])
    const res = await alertsCheck(req(CRON_SECRET), envOf(keys), { fetch: net.fetch, today: TODAY })
    expect(res.status).toBe(200)
    const out = await res.json() as { run_id: string; raised: number }
    expect(out.raised).toBeGreaterThanOrEqual(1)
    expect(await run(out.run_id)).toMatchObject({ job: 'alerts-check', status: 'ok' })
    expect(await openAlerts(`consent_expiring:${connection}`)).toEqual([{ kind: 'consent_expiring', user_id: world.users.w }])
    expect(net.seen.map((x) => x.path)).toEqual([`${SUPABASE_URL}/rest/v1/rpc/run_alerts_check`])
    await pg(`update public.bank_connections set valid_until = '2027-04-20T04:00:00Z' where id = $1`, [connection])
  })
})

describe('a dead session', () => {
  test.each(['EXPIRED_SESSION', 'REVOKED_SESSION', 'CLOSED_SESSION'])('%s: the run fails, the connection needs re-consent with one alert, later slots skip it', async (code) => {
    await pg(`update public.bank_connections set status = 'active' where id = $1`, [connection])
    await pg(`update public.alerts set resolved_at = now() where dedupe_key = $1 and resolved_at is null`, [`reconsent:${connection}`])
    setup(bankOf({ failTransactions: { status: 401, body: { code: 401, message: 'Session is gone', error: code } } }))
    const { body } = await slot()
    expect(await run(body.runs[0]!)).toMatchObject({ status: 'error', error_code: code })
    expect(await pg(`select status::text, last_error_code from public.bank_connections where id = $1`, [connection]))
      .toEqual([{ status: 'needs_reconsent', last_error_code: code }])
    expect(await openAlerts(`reconsent:${connection}`)).toEqual([{ kind: 'needs_reconsent', user_id: world.users.w }])
    // the session error stopped the pull at the first account
    expect(dataRequests().filter((x) => x.url.includes('/transactions'))).toHaveLength(1)
    setup()
    const later = await slot()
    expect(later.body.runs).toEqual([])
    expect(dataRequests()).toEqual([])
  })
})
