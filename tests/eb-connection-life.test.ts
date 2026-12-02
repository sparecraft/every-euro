// A connection's life (M3c; docs/bank-sync.md §2, §9) through the real Edge Function handlers:
// "Renew access" runs the same eb-auth-start → bank → eb-callback path; the callback recognises
// the renewal, keeps both mappings, finds the new feed and pulls as eb-reconsent with the user's
// PSU headers from today − 89 days (the new feed's full history); the consent alerts resolve; a
// consent that had lapsed for more than 89 days leaves a history_gap alert pointing at CSV;
// eb-disconnect closes the bank session (DELETE /sessions/{id}) and revokes the connection,
// keeping its feeds and history. Enable Banking is the recorded synthetic responses in
// tests/fixtures/enable-banking behind an injected fetch; the database is PGlite with every
// migration, reached through a PostgREST stand-in.
import type { PGlite } from '@electric-sql/pglite'
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest'
import { asUser, freshDb, rpcAsService } from '../engine/tests/harness'
import { seedWorld, type World } from '../engine/tests/seed'
import { handle as authStart } from '../supabase/functions/eb-auth-start/index.ts'
import { handle as callback } from '../supabase/functions/eb-callback/index.ts'
import { handle as disconnect } from '../supabase/functions/eb-disconnect/index.ts'
import { handle as worker } from '../supabase/functions/eb-sync-worker/index.ts'
import { APP_ORIGIN } from '../supabase/functions/_shared/http.ts'
import {
  APP_ID, backgroundWork, EB, envOf, fakeNetwork, fixture, makeKeys, SUPABASE_URL, userToken, type Bank, type Fake, type Keys,
} from './eb-fakes'

const UID = { cur: 'a1a1a1a1-0000-4000-8000-000000000001', joint: 'a1a1a1a1-0000-4000-8000-000000000002' }
const NEW = { cur: 'c3c3c3c3-0000-4000-8000-000000000001', joint: 'c3c3c3c3-0000-4000-8000-000000000002',
              pocket: 'c3c3c3c3-0000-4000-8000-000000000003' }
const POCKET_HASH = 'bW9jay1zYXZpbmdzLXBvY2tldA=='
const TODAY = '2026-10-22'
const IP = '198.51.100.7'
const UA = 'Mozilla/5.0 (iPhone; test)'

let db: PGlite
let world: World
let keys: Keys
let connection: string
let current: string
let joint: string
let clock = Date.parse('2026-10-22T05:00:00Z')
const now = () => clock
const pg = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows
const svc = <T = unknown>(name: string, args: Record<string, unknown>) => rpcAsService<T>(db, name, args)
const asW = <T>(sql: string, params: unknown[] = []) => asUser(db, world.users.w, async (tx) => (await tx.query<T>(sql, params)).rows)
const openAlerts = (key: string) => pg<{ kind: string; user_id: string; message: string }>(
  `select kind, user_id, message from public.alerts where resolved_at is null and dedupe_key = $1`, [key])

const currentPages = { '': 'transactions-current-1.json', 'ck-current-page-2': 'transactions-current-2.json',
                       'ck-current-page-3': 'transactions-current-3.json' }
const firstBank = (): Bank => ({
  sessions: 'sessions.json',
  pages: { [UID.cur]: currentPages, [UID.joint]: { '': 'transactions-joint.json' } },
  balances: { [UID.cur]: 'balances.json', [UID.joint]: 'balances-joint.json' },
})
const renewalBank = (patch: Partial<Bank> = {}): Bank => ({
  sessions: 'sessions-reconsent-new-feed.json',
  pages: { [NEW.cur]: currentPages, [NEW.joint]: { '': 'transactions-joint.json' }, [NEW.pocket]: { '': 'transactions-pocket.json' } },
  balances: { [NEW.cur]: 'balances.json', [NEW.joint]: 'balances-joint.json', [NEW.pocket]: 'balances-pocket.json' },
  ...patch,
})

let net: Fake
let bg: ReturnType<typeof backgroundWork>
let logs: string[]
function setup(bank: Bank) {
  net = fakeNetwork(db, keys, bank)
  bg = backgroundWork()
  net.worker = (req) => worker(req, envOf(keys), { fetch: net.fetch, now, waitUntil: bg.waitUntil, today: TODAY })
  logs = []
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => void logs.push(String(line)))
}
afterEach(() => vi.restoreAllMocks())

const userHeaders = async (user: string | null) => ({
  origin: APP_ORIGIN, 'content-type': 'application/json',
  ...(user ? { authorization: `Bearer ${await userToken(keys, user, clock)}` } : {}),
})
async function renewAccess(user: string | null = world.users.w, id = connection) {
  return authStart(new Request(`${SUPABASE_URL}/functions/v1/eb-auth-start`, {
    method: 'POST', body: JSON.stringify({ connection_id: id }), headers: await userHeaders(user),
  }), envOf(keys), { fetch: net.fetch, now })
}
async function bankRedirect(code: string) {
  const state = (net.seen.filter((s) => s.url === `${EB}/auth`).at(-1)!.body as { state: string }).state
  return callback(new Request(`${SUPABASE_URL}/functions/v1/eb-callback`, {
    method: 'POST', body: JSON.stringify({ code, state }),
    headers: { origin: APP_ORIGIN, 'content-type': 'application/json', 'user-agent': UA, 'x-forwarded-for': `${IP}, 10.0.0.1` },
  }), envOf(keys), { fetch: net.fetch, now, waitUntil: bg.waitUntil, today: TODAY })
}
async function disconnectAs(user: string | null, id = connection) {
  return disconnect(new Request(`${SUPABASE_URL}/functions/v1/eb-disconnect`, {
    method: 'POST', body: JSON.stringify({ connection_id: id }), headers: await userHeaders(user),
  }), envOf(keys), { fetch: net.fetch, now })
}
const register = (accountId: string) => pg<Record<string, unknown>>(
  `select id, bank_date::text as date, amount::int, bank_status::text, bank_reference as ref, version from public.transactions
   where account_id = $1 and deleted_at is null order by bank_date, amount, id`, [accountId])
const dataRequests = () => net.seen.filter((x) => x.url.startsWith(`${EB}/accounts/`))

beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
  keys = await makeKeys()
  await pg(`update public.bank_connections set status = 'pending', session_id = null`)  // the seed's have no bank behind them
  ;[{ id: connection }] = await pg<{ id: string }>(
    `insert into public.bank_connections (owner_user_id, eb_application_id, key_secret_name, aspsp_name, aspsp_country)
     values ($1, $2, 'EB_SANDBOX_KEY_B64', 'Mock ASPSP', 'IE') returning id`, [world.users.w, APP_ID])
  // the first consent and its pull, then both feeds linked
  setup(firstBank())
  expect((await renewAccess()).status).toBe(200)
  expect((await bankRedirect('mock-code-first')).status).toBe(200)
  await bg.settle()
  const feed = async (name: string) => (await pg<{ id: string }>(
    `select id from public.bank_accounts where connection_id = $1 and name = $2`, [connection, name]))[0]!.id
  ;[{ id: current }] = await asW<{ id: string }>(`select public.open_account($1, 'Current', 'checking', true, '2026-06-15', 133500) as id`,
    [world.budgets.W.budget])
  ;[{ id: joint }] = await asW<{ id: string }>(`select public.open_account($1, 'Joint', 'checking', true, '2026-10-02', 96500) as id`,
    [world.budgets.H.budget])
  await asW(`select public.map_bank_account($1, $2)`, [await feed('Current Account'), current])
  await asW(`select public.map_bank_account($1, $2)`, [await feed('Joint Account (A & B)'), joint])
  vi.restoreAllMocks()
})

describe('renew access', () => {
  test('the same path; both mappings kept, the new feed unmapped, eb-reconsent from today − 89 with PSU headers, alerts resolved', async () => {
    // the consent nears its end (alerts-check), then a sync finds the session dead
    await pg(`update public.bank_connections set valid_until = now() + interval '5 days' where id = $1`, [connection])
    await svc('run_alerts_check', { p_today: null })
    const [{ id: dead }] = await pg<{ id: string }>(
      `insert into public.sync_runs (job, connection_id, state) values ('eb-sync', $1, '{"v":1,"psu":null,"accounts":[],"lease":"l-x"}')
       returning id`, [connection])
    await svc('eb_run_finish', { p_run: dead, p_lease: 'l-x', p_status: 'error', p_error_code: 'EXPIRED_SESSION', p_needs_reconsent: true })
    expect(await openAlerts(`consent_expiring:${connection}`)).toHaveLength(1)
    expect(await openAlerts(`reconsent:${connection}`)).toHaveLength(1)
    const before = [...await register(current), ...await register(joint)]

    setup(renewalBank())
    const started = await renewAccess()
    expect(started.status).toBe(200)
    const res = await bankRedirect('mock-code-renew')
    expect(res.status).toBe(200)
    const out = await res.json() as { run_id: string; accounts: number; renewed: boolean; history_gap: unknown }
    expect(out).toMatchObject({ accounts: 3, renewed: true, history_gap: null })
    await bg.settle()

    expect(await pg(`select job, status::text, error_code, rows_new, rows_updated, rows_pending, rows_held from public.sync_runs where id = $1`,
      [out.run_id])).toEqual([{ job: 'eb-reconsent', status: 'ok', error_code: null, rows_new: 0, rows_updated: 0, rows_pending: 0,
                                 rows_held: 2 }])  // the pocket's two rows wait for a link
    expect(dataRequests().map((x) => x.url.replace(EB, ''))).toEqual([
      `/accounts/${NEW.cur}/balances`,
      `/accounts/${NEW.cur}/transactions?date_from=2026-07-25`,
      `/accounts/${NEW.cur}/transactions?date_from=2026-07-25&continuation_key=ck-current-page-2`,
      `/accounts/${NEW.cur}/transactions?date_from=2026-07-25&continuation_key=ck-current-page-3`,
      `/accounts/${NEW.joint}/balances`,
      `/accounts/${NEW.joint}/transactions?date_from=2026-07-25`,
      `/accounts/${NEW.pocket}/balances`,
      `/accounts/${NEW.pocket}/transactions?strategy=longest`,  // a new feed: the full history the bank allows
    ])
    for (const x of dataRequests()) expect(x.headers).toMatchObject({ 'psu-ip-address': IP, 'psu-user-agent': UA })

    // mappings by identification_hash, new uids; the new feed waits for a link
    expect(await pg(`select name, eb_account_uid as uid, account_id from public.bank_accounts where connection_id = $1 order by name`,
      [connection])).toEqual([
      { name: 'Current Account', uid: NEW.cur, account_id: current },
      { name: 'Joint Account (A & B)', uid: NEW.joint, account_id: joint },
      { name: 'Savings Pocket', uid: NEW.pocket, account_id: null },
    ])
    expect([...await register(current), ...await register(joint)]).toEqual(before)
    const [pocket] = await pg<{ id: string }>(`select id from public.bank_accounts where identification_hash = $1`, [POCKET_HASH])
    expect(await openAlerts(`unmapped:${pocket!.id}`)).toEqual([expect.objectContaining({ kind: 'unmapped_bank_account' })])
    expect(await pg(`select count(*)::int as n from public.bank_rows where bank_account_id = $1`, [pocket!.id])).toEqual([{ n: 2 }])
    // renewed: active, the new session's end, the consent alerts resolved
    expect(await pg(`select status::text, session_id, valid_until = '2027-04-21T05:00:00Z' as until from public.bank_connections where id = $1`,
      [connection])).toEqual([{ status: 'active', session_id: '5e55a0e0-0000-4000-8000-000000000003', until: true }])
    expect(await openAlerts(`consent_expiring:${connection}`)).toEqual([])
    expect(await openAlerts(`reconsent:${connection}`)).toEqual([])
    expect(await openAlerts(`history_gap:${connection}`)).toEqual([])
    // the cards' view of it
    expect(await asW(`select feed_name, status::text, last_booked_date::text, account_name, budget_name, waiting_rows
                      from public.v_connection_health($1) where connection_id = $2 order by feed_name`, [TODAY, connection])).toEqual([
      { feed_name: 'Current Account', status: 'active', last_booked_date: '2026-10-20', account_name: 'Current', budget_name: 'Budget W',
        waiting_rows: 0 },
      { feed_name: 'Joint Account (A & B)', status: 'active', last_booked_date: '2026-10-10', account_name: 'Joint', budget_name: 'Budget H',
        waiting_rows: 0 },
      { feed_name: 'Savings Pocket', status: 'active', last_booked_date: '2026-10-15', account_name: null, budget_name: null,
        waiting_rows: 2 },
    ])
    for (const secret of ['mock-code-renew', '5e55a0e0-0000-4000-8000-000000000003', IP]) expect(logs.join('\n')).not.toContain(secret)
  })

  test('after a consent that lapsed more than 89 days ago: a history_gap alert for the owner, pointing at CSV', async () => {
    await pg(`update public.bank_connections set valid_until = '2026-07-01T09:00:00Z', status = 'needs_reconsent' where id = $1`, [connection])
    setup(renewalBank())
    expect((await renewAccess()).status).toBe(200)
    const out = await (await bankRedirect('mock-code-gap')).json() as { renewed: boolean; history_gap: unknown }
    await bg.settle()
    expect(out).toMatchObject({ renewed: true, history_gap: { from: '2026-07-01', to: '2026-07-24' } })
    const [gap] = await openAlerts(`history_gap:${connection}`)
    expect(gap).toMatchObject({ kind: 'history_gap', user_id: world.users.w })
    expect(gap!.message).toMatch(/^Mock ASPSP: the bank no longer gives the rows from 1 Jul 2026 to 24 Jul 2026, .*CSV export/)
    // every known feed fetched the 89-day window, the pocket included now that it has fetched once
    expect(dataRequests().filter((x) => x.url.includes('/transactions') && !x.url.includes('continuation_key'))
      .map((x) => new URL(x.url).searchParams.get('date_from'))).toEqual(['2026-07-25', '2026-07-25', '2026-07-25'])
  })
})

describe('eb-disconnect', () => {
  test('the owner\'s token first; nobody else\'s connection; CORS for the app only', async () => {
    setup(renewalBank())
    expect((await disconnectAs(null)).status).toBe(401)
    expect((await disconnectAs(world.users.w, 'not-a-uuid')).status).toBe(400)
    const other = await disconnectAs(world.users.s)
    expect(other.status).toBe(404)
    expect(await other.json()).toEqual({ error: 'not_found' })
    expect(net.seen.filter((x) => x.url.startsWith(EB))).toEqual([])
    const pre = await disconnect(new Request(`${SUPABASE_URL}/functions/v1/eb-disconnect`, { method: 'OPTIONS', headers: { origin: APP_ORIGIN } }),
      envOf(keys))
    expect(pre.status).toBe(204)
    expect(pre.headers.get('access-control-allow-origin')).toBe(APP_ORIGIN)
  })

  test('a bank that cannot close the session changes nothing; try again later', async () => {
    setup(renewalBank({ failDeleteSession: { status: 503, body: { code: 503, message: 'Unavailable', error: 'ASPSP_UNAVAILABLE' } } }))
    const res = await disconnectAs(world.users.w)
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: 'ASPSP_UNAVAILABLE' })
    expect(await pg(`select status::text, session_id is not null as has_session from public.bank_connections where id = $1`, [connection]))
      .toEqual([{ status: 'active', has_session: true }])
  })

  test('closes the session at the bank, then revokes: feeds, mappings and history kept, alerts resolved', async () => {
    setup(renewalBank())
    const before = [...await register(current), ...await register(joint)]
    const res = await disconnectAs(world.users.w)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'revoked', bank_session: 'closed' })
    const deleted = net.seen.filter((x) => x.method === 'DELETE')
    expect(deleted.map((x) => x.url)).toEqual([`${EB}/sessions/5e55a0e0-0000-4000-8000-000000000003`])
    expect(deleted[0]!.headers.authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/)  // the application's JWT (the fake checks it)
    expect(Object.keys(deleted[0]!.headers).filter((h) => h.startsWith('psu-'))).toEqual([])
    expect(await pg(`select status::text, session_id, auth_state from public.bank_connections where id = $1`, [connection]))
      .toEqual([{ status: 'revoked', session_id: null, auth_state: null }])
    expect(await pg(`select count(*)::int as n, count(account_id)::int as linked from public.bank_accounts where connection_id = $1`,
      [connection])).toEqual([{ n: 3, linked: 2 }])
    expect([...await register(current), ...await register(joint)]).toEqual(before)
    expect(await pg(`select count(*)::int as n from public.alerts where resolved_at is null and user_id = $1 and budget_id is null
                     and right(dedupe_key, 36) in (select $2::text union select id::text from public.bank_accounts where connection_id = $2::uuid)`,
      [world.users.w, connection])).toEqual([{ n: 0 }])  // the history gap and the pocket's link request included
    expect(logs.join('\n')).not.toContain('5e55a0e0-0000-4000-8000-000000000003')
    // again: nothing left at the bank to close
    const again = await disconnectAs(world.users.w)
    expect(await again.json()).toEqual({ status: 'revoked', bank_session: 'none' })
    expect(net.seen.filter((x) => x.method === 'DELETE')).toHaveLength(1)
  })

  test('"Reconnect" renews a revoked connection; a session the bank already ended still disconnects', async () => {
    setup(renewalBank())
    expect((await renewAccess()).status).toBe(200)
    const out = await (await bankRedirect('mock-code-back')).json() as { run_id: string; renewed: boolean; history_gap: unknown }
    await bg.settle()
    expect(out).toMatchObject({ renewed: true, history_gap: null })  // access ended today, at the disconnect
    expect(await pg(`select job, status::text from public.sync_runs where id = $1`, [out.run_id])).toEqual([{ job: 'eb-reconsent', status: 'ok' }])
    expect(await pg(`select count(account_id)::int as linked from public.bank_accounts where connection_id = $1`, [connection]))
      .toEqual([{ linked: 2 }])

    setup(renewalBank({ failDeleteSession: { status: 404, body: fixture('error-session-does-not-exist.json') } }))
    expect(await (await disconnectAs(world.users.w)).json()).toEqual({ status: 'revoked', bank_session: 'already_closed' })
    expect(await pg(`select status::text, session_id from public.bank_connections where id = $1`, [connection]))
      .toEqual([{ status: 'revoked', session_id: null }])
  })

  test('a connection added by mistake, never connected, is deleted', async () => {
    setup(renewalBank())
    const [{ id }] = await asW<{ id: string }>(
      `insert into public.bank_connections (owner_user_id, eb_application_id, key_secret_name, aspsp_name)
       values ($1, '0a0a0a0a-1111-4222-8333-0000000000f1', 'EB_PRIVATE_KEY_1_B64', 'AIB') returning id`, [world.users.w])
    expect(await (await disconnectAs(world.users.w, id)).json()).toEqual({ status: 'deleted', bank_session: 'none' })
    expect(await pg(`select id from public.bank_connections where id = $1`, [id])).toEqual([])
    expect(net.seen.filter((x) => x.url.startsWith(EB))).toEqual([])
  })
})
