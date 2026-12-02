// A connection's life in the database (M3c; docs/bank-sync.md §3, §9; data-model.md §2–§5): each
// person adds their own connections (row-level security, the allowed key names, one person per
// key and application), a renewal through eb_store_session() (eb-reconsent, the 89-day window,
// mappings kept, new feeds unmapped, the consent alerts resolved, history_gap), v_connection_health()
// and its owner-or-member filter, and disconnecting (eb_disconnect_begin/finish,
// disconnect_connection). Rows and identifiers are invented.
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { asClaude, asUser, createUser, freshDb, rpcAsService } from './harness'
import { seedWorld, type BudgetIds, type World } from './seed'

let db: PGlite
let world: World
let W: BudgetIds
let H: BudgetIds
beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
  ;({ W, H } = world.budgets)
})

const TODAY = '2026-10-22'
const APP_W = '0a0a0a0a-1111-4222-8333-0000000000a1'
const APP_S = '0a0a0a0a-1111-4222-8333-0000000000b2'
const pg = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows
const svc = <T = unknown>(name: string, args: Record<string, unknown>) => rpcAsService<T>(db, name, args)
const as = <T>(user: string, sql: string, params: unknown[] = []) =>
  asUser(db, user, async (tx) => (await tx.query<T>(sql, params)).rows)
const asW = <T>(sql: string, params: unknown[] = []) => as<T>(world.users.w, sql, params)
const asS = <T>(sql: string, params: unknown[] = []) => as<T>(world.users.s, sql, params)
const failure = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    return e as Error & { code?: string }
  }
  throw new Error('expected a failure')
}
const openAlerts = (key: string) => pg<{ kind: string; user_id: string; message: string }>(
  `select kind, user_id, message from public.alerts where resolved_at is null and dedupe_key = $1`, [key])

let n = 0
/** A connection of `owner`'s that has been through a first consent: its feeds, the eb-initial run ended ok. */
async function connected(feeds: { hash: string; name?: string }[], opts: { owner?: string; validUntil?: string } = {}) {
  n += 1
  const [{ id }] = await pg<{ id: string }>(
    `insert into public.bank_connections (owner_user_id, eb_application_id, key_secret_name, aspsp_name)
     values ($1, gen_random_uuid(), 'EB_SANDBOX_KEY_B64', 'Mock ASPSP') returning id`, [opts.owner ?? world.users.w])
  const stored = await svc<{ run_id: string; state: { accounts: { id: string; hash: string }[] } }>('eb_store_session', {
    p_connection: id, p_session_id: `session-cl-${n}`, p_valid_until: opts.validUntil ?? '2027-04-20T00:00:00Z',
    p_accounts: feeds.map((f, i) => ({ uid: `uid-cl-${n}-${i}`, identification_hash: f.hash, name: f.name ?? `Feed ${i}`, currency: 'EUR' })),
    p_psu: { ip: '192.0.2.10', user_agent: 'Mozilla/5.0 (test)' }, p_today: TODAY,
  })
  const taken = await svc<{ state: { lease: string } }>('eb_run_resume', { p_run: stored.run_id, p_state: stored.state })
  await svc('eb_run_finish', { p_run: stored.run_id, p_lease: taken.state.lease, p_status: 'ok', p_error_code: null, p_needs_reconsent: false })
  const feedIds = Object.fromEntries(stored.state.accounts.map((a) => [a.hash, a.id]))
  return { connection: id, run: stored.run_id, feeds: feedIds }
}

let nAcct = 0
async function account(budget: BudgetIds = W) {
  nAcct += 1
  const [{ id }] = await asW<{ id: string }>(`select public.open_account($1, $2, 'checking', true, '2026-01-01', 0) as id`,
    [budget.budget, `CL ${nAcct}`])
  return id
}

describe('each person adds their own connections', () => {
  const insert = (user: string, values: Record<string, unknown>) => {
    const cols = Object.keys(values)
    return as<{ id: string; status: string }>(user,
      `insert into public.bank_connections (${cols.join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')})
       returning id, status::text`, Object.values(values))
  }
  const mine = (user: string, app = APP_W, key = 'EB_PRIVATE_KEY_1_B64') =>
    ({ owner_user_id: user, eb_application_id: app, key_secret_name: key, aspsp_name: 'AIB', aspsp_country: 'IE' })
  let wConnection: string

  test('an owner inserts a pending connection for themselves, naming one of the two production keys', async () => {
    const [row] = await insert(world.users.w, mine(world.users.w))
    expect(row).toMatchObject({ status: 'pending' })
    wConnection = row!.id
    // the owner is the caller by default
    expect(await asW(`insert into public.bank_connections (eb_application_id, key_secret_name, aspsp_name, aspsp_country)
      values ($1, 'EB_PRIVATE_KEY_1_B64', 'Revolut', 'LT') returning owner_user_id`, [APP_W])).toEqual([{ owner_user_id: world.users.w }])
    // for someone else, with the sandbox key or a secret that is not a key: row-level security refuses
    expect((await failure(insert(world.users.w, mine(world.users.s, '0a0a0a0a-1111-4222-8333-0000000000c3', 'EB_PRIVATE_KEY_2_B64'))))
      .message).toMatch(/row-level security/)
    // (the sandbox key is also in other people's seeded connections, so the key check may answer first)
    expect((await failure(insert(world.users.w, mine(world.users.w, APP_W, 'EB_SANDBOX_KEY_B64')))).message)
      .toMatch(/row-level security|another person/)
    expect((await failure(insert(world.users.w, mine(world.users.w, APP_W, 'SUPABASE_SERVICE_ROLE_KEY')))).message)
      .toMatch(/row-level security|bank_connections_key_secret_name/)
    // the session, the nonce and the status are not the owner's to write
    for (const col of ['status', 'session_id', 'auth_state', 'valid_until', 'last_success_at']) {
      const values = { ...mine(world.users.w), [col]: col === 'status' ? 'active' : col === 'valid_until' || col === 'last_success_at' ? '2027-01-01' : 'x' }
      expect((await failure(insert(world.users.w, values))).message, col).toMatch(/permission denied/)
    }
    // Claude never adds one
    await expect(asClaude(db, 'claude_m1', (tx) => tx.query(
      `insert into public.bank_connections (owner_user_id, eb_application_id, key_secret_name, aspsp_name) values ($1, $2, 'EB_PRIVATE_KEY_1_B64', 'AIB')`,
      [world.users.w, APP_W]))).rejects.toThrow(/permission denied/)
  })

  test('the key names are a closed list, whoever writes', async () => {
    expect((await failure(pg(`insert into public.bank_connections (owner_user_id, eb_application_id, key_secret_name, aspsp_name)
      values ($1, gen_random_uuid(), 'CRON_SECRET', 'AIB')`, [world.users.w]))).message).toMatch(/bank_connections_key_secret_name/)
    expect((await failure(pg(`insert into public.bank_connections (owner_user_id, eb_application_id, key_secret_name, aspsp_name, aspsp_country)
      values ($1, gen_random_uuid(), 'EB_PRIVATE_KEY_1_B64', 'AIB', 'ie')`, [world.users.w]))).message).toMatch(/bank_connections_aspsp/)
  })

  test('a key or an application id belongs to one person', async () => {
    // Bob's own application with his key: fine, and he sees only his own connections
    const [own] = await insert(world.users.s, mine(world.users.s, APP_S, 'EB_PRIVATE_KEY_2_B64'))
    expect(own).toMatchObject({ status: 'pending' })
    const seen = await asS<{ id: string; owner_user_id: string }>(`select id, owner_user_id from public.bank_connections`)
    expect(seen.every((c) => c.owner_user_id === world.users.s)).toBe(true)
    expect(seen.map((c) => c.id)).toContain(own!.id)
    // Alice's key, or her application id under his key: refused with a reason
    for (const values of [mine(world.users.s, APP_S, 'EB_PRIVATE_KEY_1_B64'), mine(world.users.s, APP_W, 'EB_PRIVATE_KEY_2_B64')]) {
      const e = await failure(insert(world.users.s, values))
      expect(e.message).toMatch(/belongs to another person/)
      expect(e.code).toBe('42501')
    }
    // and Alice cannot take his
    expect((await failure(insert(world.users.w, mine(world.users.w, APP_S, 'EB_PRIVATE_KEY_1_B64')))).message).toMatch(/another person/)
  })

  test('an owner may fix the application, key and bank of their own connection while it has never connected', async () => {
    const [fixed] = await asW<{ eb_application_id: string; aspsp_name: string }>(
      `update public.bank_connections set eb_application_id = $2, aspsp_name = 'Bank of Ireland' where id = $1
       returning eb_application_id, aspsp_name`, [wConnection, '0a0a0a0a-1111-4222-8333-0000000000a3'])
    expect(fixed).toEqual({ eb_application_id: '0a0a0a0a-1111-4222-8333-0000000000a3', aspsp_name: 'Bank of Ireland' })
    // not someone else's, not one that has connected, and not to a key the policy does not allow
    expect(await asS(`update public.bank_connections set aspsp_name = 'PTSB' where id = $1 returning id`, [wConnection])).toEqual([])
    const { connection: live } = await connected([{ hash: 'h-cl-fix' }])
    await pg(`update public.bank_connections set key_secret_name = 'EB_PRIVATE_KEY_1_B64' where id = $1`, [live])
    expect(await asW(`update public.bank_connections set aspsp_name = 'PTSB' where id = $1 returning id`, [live])).toEqual([])
    expect((await failure(asW(`update public.bank_connections set key_secret_name = 'EB_SANDBOX_KEY_B64' where id = $1`, [wConnection])))
      .message).toMatch(/row-level security|another person/)
    expect((await failure(asW(`update public.bank_connections set status = 'active' where id = $1`, [wConnection]))).message)
      .toMatch(/permission denied/)
  })
})

describe('re-consent', () => {
  test('a renewal keeps every mapping, fetches the last 89 days of known feeds and all of a new one, and clears the consent alerts', async () => {
    const c = await connected([{ hash: 'h-rn-cur', name: 'Current' }, { hash: 'h-rn-joint', name: 'Joint' }])
    const cur = await account(W)
    const joint = await account(H)
    await asW(`select public.map_bank_account($1, $2)`, [c.feeds['h-rn-cur'], cur])
    await asW(`select public.map_bank_account($1, $2)`, [c.feeds['h-rn-joint'], joint])
    await pg(`update public.bank_accounts set last_booked_date = '2026-10-20' where connection_id = $1`, [c.connection])
    // the consent nears its end, then the bank says the session is dead
    await pg(`update public.bank_connections set valid_until = now() + interval '5 days' where id = $1`, [c.connection])
    await svc('run_alerts_check', { p_today: TODAY })
    expect(await openAlerts(`consent_expiring:${c.connection}`)).toHaveLength(1)
    const [{ id: dead }] = await pg<{ id: string }>(
      `insert into public.sync_runs (job, connection_id, state) values ('eb-sync', $1, '{"v":1,"psu":null,"accounts":[],"lease":"l-dead"}')
       returning id`, [c.connection])
    await svc('eb_run_finish', { p_run: dead, p_lease: 'l-dead', p_status: 'error', p_error_code: 'EXPIRED_SESSION', p_needs_reconsent: true })
    expect(await pg(`select status::text from public.bank_connections where id = $1`, [c.connection])).toEqual([{ status: 'needs_reconsent' }])
    expect(await openAlerts(`reconsent:${c.connection}`)).toHaveLength(1)

    const renewed = await svc<{ run_id: string; renewed: boolean; history_gap: unknown; state: Record<string, unknown>;
                                accounts: { id: string; mapped: boolean }[] }>('eb_store_session', {
      p_connection: c.connection, p_session_id: 'session-rn-2', p_valid_until: '2027-04-21T00:00:00Z',
      p_accounts: [{ uid: 'uid-rn-new-0', identification_hash: 'h-rn-cur', name: 'Current', currency: 'EUR' },
                   { uid: 'uid-rn-new-1', identification_hash: 'h-rn-joint', name: 'Joint', currency: 'EUR' },
                   { uid: 'uid-rn-new-2', identification_hash: 'h-rn-pocket', name: 'Savings Pocket', currency: 'EUR' }],
      p_psu: { ip: '192.0.2.11', user_agent: 'Mozilla/5.0 (renewal)' }, p_today: TODAY,
    })
    expect(renewed).toMatchObject({ renewed: true, history_gap: null })
    const pocket = renewed.accounts.find((a) => !a.mapped)!.id
    expect(renewed.accounts.map((a) => a.mapped)).toEqual([true, true, false])
    // the 89-day window for the feeds fetched before (today − 89 = 25 Jul), the bank's full history for the new one
    expect(renewed.state).toEqual({
      v: 1, psu: { ip: '192.0.2.11', user_agent: 'Mozilla/5.0 (renewal)' },
      accounts: [
        { id: c.feeds['h-rn-cur'], uid: 'uid-rn-new-0', hash: 'h-rn-cur', date_from: '2026-07-25' },
        { id: c.feeds['h-rn-joint'], uid: 'uid-rn-new-1', hash: 'h-rn-joint', date_from: '2026-07-25' },
        { id: pocket, uid: 'uid-rn-new-2', hash: 'h-rn-pocket' },
      ],
    })
    expect(await pg(`select job, status::text, triggered_by from public.sync_runs where id = $1`, [renewed.run_id]))
      .toEqual([{ job: 'eb-reconsent', status: 'running', triggered_by: world.users.w }])
    expect(await pg(`select identification_hash as hash, eb_account_uid as uid, account_id from public.bank_accounts
                     where connection_id = $1 order by identification_hash`, [c.connection])).toEqual([
      { hash: 'h-rn-cur', uid: 'uid-rn-new-0', account_id: cur },
      { hash: 'h-rn-joint', uid: 'uid-rn-new-1', account_id: joint },
      { hash: 'h-rn-pocket', uid: 'uid-rn-new-2', account_id: null },
    ])
    expect(await pg(`select status::text, session_id, valid_until = '2027-04-21T00:00:00Z' as until from public.bank_connections where id = $1`,
      [c.connection])).toEqual([{ status: 'active', session_id: 'session-rn-2', until: true }])
    expect(await openAlerts(`consent_expiring:${c.connection}`)).toEqual([])
    expect(await openAlerts(`reconsent:${c.connection}`)).toEqual([])
    expect(await openAlerts(`unmapped:${pocket}`)).toEqual([expect.objectContaining({ kind: 'unmapped_bank_account' })])
    expect(await openAlerts(`history_gap:${c.connection}`)).toEqual([])
    // and the next daily check does not raise them again
    await svc('run_alerts_check', { p_today: TODAY })
    expect(await openAlerts(`consent_expiring:${c.connection}`)).toEqual([])
  })

  test('a consent that lapsed more than 89 days ago leaves a history gap, named for the owner, pointing at a CSV import', async () => {
    const c = await connected([{ hash: 'h-gap' }], { validUntil: '2026-07-01T10:00:00Z' })
    await pg(`update public.bank_accounts set last_booked_date = '2026-06-30' where connection_id = $1`, [c.connection])
    const renewed = await svc<{ renewed: boolean; history_gap: unknown; state: { accounts: Record<string, unknown>[] } }>('eb_store_session', {
      p_connection: c.connection, p_session_id: 'session-gap-2', p_valid_until: '2027-04-21T00:00:00Z',
      p_accounts: [{ uid: 'uid-gap-2', identification_hash: 'h-gap', currency: 'EUR' }], p_psu: null, p_today: TODAY,
    })
    expect(renewed).toMatchObject({ renewed: true, history_gap: { from: '2026-07-01', to: '2026-07-24' } })
    expect(renewed.state.accounts[0]).toMatchObject({ date_from: '2026-07-25' })
    const [gap] = await openAlerts(`history_gap:${c.connection}`)
    expect(gap).toMatchObject({ kind: 'history_gap', user_id: world.users.w })
    expect(gap!.message).toBe('Mock ASPSP: the bank no longer gives the rows from 1 Jul 2026 to 24 Jul 2026, because the consent '
      + 'had lapsed for more than 89 days. Import that period from the bank\'s CSV export into each linked account.')
    // only the owner sees it, on the connection (no budget)
    expect(await asS(`select id from public.alerts where dedupe_key = $1`, [`history_gap:${c.connection}`])).toEqual([])
    expect(await asW(`select budget_id from public.alerts where dedupe_key = $1 and resolved_at is null`, [`history_gap:${c.connection}`]))
      .toEqual([{ budget_id: null }])
    // the daily check leaves it alone; the owner dismisses it
    await svc('run_alerts_check', { p_today: TODAY })
    expect(await openAlerts(`history_gap:${c.connection}`)).toHaveLength(1)
    await asW(`update public.alerts set resolved_at = now() where dedupe_key = $1`, [`history_gap:${c.connection}`])
    expect(await openAlerts(`history_gap:${c.connection}`)).toEqual([])
  })

  test('no gap when the consent ended 89 days ago or less, nor for a first connection', async () => {
    const edge = await connected([{ hash: 'h-gap-edge' }], { validUntil: '2026-07-25T10:00:00Z' })
    expect(await svc('eb_store_session', {
      p_connection: edge.connection, p_session_id: 'session-gap-edge-2', p_valid_until: '2027-04-21T00:00:00Z',
      p_accounts: [{ uid: 'uid-gap-edge-2', identification_hash: 'h-gap-edge', currency: 'EUR' }], p_psu: null, p_today: TODAY,
    })).toMatchObject({ renewed: true, history_gap: null })
    expect(await openAlerts(`history_gap:${edge.connection}`)).toEqual([])
    const [{ id }] = await pg<{ id: string }>(
      `insert into public.bank_connections (owner_user_id, eb_application_id, key_secret_name, aspsp_name, valid_until)
       values ($1, gen_random_uuid(), 'EB_SANDBOX_KEY_B64', 'Mock ASPSP', '2026-01-01') returning id`, [world.users.w])
    const first = await svc<{ run_id: string; renewed: boolean; history_gap: unknown }>('eb_store_session', {
      p_connection: id, p_session_id: 'session-first', p_valid_until: '2027-04-21T00:00:00Z',
      p_accounts: [{ uid: 'uid-first', identification_hash: 'h-first', currency: 'EUR' }], p_psu: null, p_today: TODAY,
    })
    expect(first).toMatchObject({ renewed: false, history_gap: null })
    expect(await pg(`select job from public.sync_runs where id = $1`, [first.run_id])).toEqual([{ job: 'eb-initial' }])
  })
})

describe('v_connection_health()', () => {
  const health = (user: string) => as<Record<string, unknown>>(user,
    `select feed_name, owner_name, status::text, budget_id, account_id from public.v_connection_health($1)
     where connection_id in (select c.id from public.bank_connections c where c.aspsp_name = 'Mock ASPSP') order by feed_name`, [TODAY])
  const seeded = async (owner: string) => (await pg<{ id: string }>(
    `select ba.id from public.bank_accounts ba join public.bank_connections c on c.id = ba.connection_id
     where c.owner_user_id = $1 and c.session_id = 'session-secret' order by ba.name`, [owner])).map((r) => r.id)

  test('the owner sees every feed of theirs; a Household member the joint feed only; a stranger nothing of theirs', async () => {
    const wFeeds = await seeded(world.users.w)  // W.current, H.current, unmapped
    const sFeeds = await seeded(world.users.s)  // S.current, unmapped
    const ids = async (user: string) => (await as<{ id: string }>(user,
      `select bank_account_id as id from public.v_connection_health($1)`, [TODAY])).map((r) => r.id)
    const w = await ids(world.users.w)
    expect(wFeeds.every((f) => w.includes(f))).toBe(true)
    expect(sFeeds.some((f) => w.includes(f))).toBe(false)
    const s = await ids(world.users.s)
    expect(sFeeds.every((f) => s.includes(f))).toBe(true)
    expect(s.filter((f) => wFeeds.includes(f))).toEqual([wFeeds[1]])  // the feed linked into Household
    const x = await ids(world.users.x)
    expect(x.some((f) => wFeeds.includes(f) || sFeeds.includes(f))).toBe(false)
    expect(x.length).toBeGreaterThan(0)
    // somebody with no budget and no connection sees nothing at all
    const nobody = await createUser(db, 'nobody@example.test')
    expect(await ids(nobody)).toEqual([])
    // the row Bob sees names its owner and its Household account
    const [joint] = await as<Record<string, unknown>>(world.users.s,
      `select owner_name, account_id, budget_id, budget_name from public.v_connection_health($1) where bank_account_id = $2`, [TODAY, wFeeds[1]])
    expect(joint).toEqual({ owner_name: 'w', account_id: H.current, budget_id: H.budget, budget_name: 'Budget H' })
    // the Claude roles see what their person sees, whatever the JWT says
    const claude = await asClaude(db, 'claude_m2', async (tx) =>
      (await tx.query<{ id: string }>(`select bank_account_id as id from public.v_connection_health($1)`, [TODAY])).rows.map((r) => r.id),
    world.users.w)
    expect(claude.sort()).toEqual(s.sort())
    // a JWT that names no user sees nothing
    expect(await asUser(db, world.users.w, async (tx) => (await tx.query(`select * from public.v_connection_health()`)).rows,
      { sub: undefined })).toEqual([])
  })

  test('days to expiry, the last success, the last booked date, waiting rows and open alerts', async () => {
    const c = await connected([{ hash: 'h-health-1', name: 'Health Current' }, { hash: 'h-health-2', name: 'Health Pocket' }])
    const acct = await account(W)
    await asW(`select public.map_bank_account($1, $2)`, [c.feeds['h-health-1'], acct])
    await pg(`update public.bank_accounts set last_booked_date = '2026-10-19' where id = $1`, [c.feeds['h-health-1']])
    await pg(`insert into public.bank_rows (bank_account_id, bank_status, booking_date, amount, currency, payload, held_reason)
              values ($1, 'booked', '2026-10-18', -500, 'EUR', '{"key":"eb:h-health-2:r1"}', 'unmapped')`, [c.feeds['h-health-2']])
    // ten days left (today's own date: run_alerts_check compares valid_until with the clock), at
    // noon in Dublin ten Dublin days from today: now() + 10 days would straddle a Dublin midnight
    // when the clocks change in between (from 23:00 UTC in Irish summer time it gave 9)
    await pg(`update public.bank_connections
              set valid_until = (((now() at time zone 'Europe/Dublin')::date + 10) + time '12:00') at time zone 'Europe/Dublin'
              where id = $1`, [c.connection])
    await svc('run_alerts_check', { p_today: null })
    const rows = await asW<Record<string, unknown>>(
      `select feed_name, status::text, days_to_expiry, last_success_at is not null as synced, last_booked_date::text,
              account_name, budget_name, waiting_rows, open_alerts
       from public.v_connection_health() where connection_id = $1 order by feed_name`, [c.connection])
    expect(rows).toEqual([
      { feed_name: 'Health Current', status: 'expiring', days_to_expiry: 10, synced: true, last_booked_date: '2026-10-19',
        account_name: expect.stringMatching(/^CL /), budget_name: 'Budget W', waiting_rows: 0, open_alerts: 1 },  // consent_expiring
      { feed_name: 'Health Pocket', status: 'expiring', days_to_expiry: 10, synced: true, last_booked_date: null,
        account_name: null, budget_name: null, waiting_rows: 1, open_alerts: 2 },  // and its unmapped alert
    ])
    // no session ids or nonces in it
    const [{ cols }] = await pg<{ cols: string[] }>(
      `select array_agg(a) as cols from pg_proc p, unnest(p.proargnames) a where p.proname = 'v_connection_health' group by p.oid`)
    expect(cols.filter((x) => /session|state|nonce|secret/.test(x))).toEqual([])
  })
})

describe('disconnecting', () => {
  test('eb-disconnect\'s steps: the owner only; revoked, the session forgotten, runs ended, alerts resolved, history kept', async () => {
    const c = await connected([{ hash: 'h-dc-1', name: 'DC Current' }, { hash: 'h-dc-2', name: 'DC Pocket' }])
    const acct = await account(W)
    await asW(`select public.map_bank_account($1, $2)`, [c.feeds['h-dc-1'], acct])
    await asW(`select public.add_transaction($1, '2026-10-10', -1234)`, [acct])
    const rowsBefore = await pg(`select count(*)::int as n from public.transactions where account_id = $1 and deleted_at is null`, [acct])
    // a run still running, and an alert of each kind the connection has
    const [{ id: running }] = await pg<{ id: string }>(
      `insert into public.sync_runs (job, connection_id, state) values ('eb-sync', $1, '{"v":1,"psu":null,"accounts":[],"lease":"l-dc"}')
       returning id`, [c.connection])
    for (const [kind, key] of [['consent_expiring', 'consent_expiring'], ['needs_reconsent', 'reconsent'], ['sync_failed', 'sync_failed'],
                               ['history_gap', 'history_gap']]) {
      await pg(`insert into public.alerts (user_id, kind, message, dedupe_key) values ($1, $2, 'test', $3)`,
        [world.users.w, kind, `${key}:${c.connection}`])
    }
    expect(await openAlerts(`unmapped:${c.feeds['h-dc-2']}`)).toHaveLength(1)

    // another person, or a connection that is not theirs: no
    for (const user of [world.users.s, world.users.x]) {
      expect((await failure(svc('eb_disconnect_begin', { p_connection: c.connection, p_user: user }))).code).toBe('P0002')
      expect((await failure(svc('eb_disconnect_finish', { p_connection: c.connection, p_user: user }))).code).toBe('P0002')
    }
    expect(await svc('eb_disconnect_begin', { p_connection: c.connection, p_user: world.users.w })).toMatchObject({
      connection_id: c.connection, session_id: expect.stringMatching(/^session-cl-/), key_secret_name: 'EB_SANDBOX_KEY_B64',
      aspsp_name: 'Mock ASPSP', status: 'active',
    })
    // with a session, the app's own writer refuses: the bank session is closed through eb-disconnect first
    const refused = await failure(asW(`select public.disconnect_connection($1)`, [c.connection]))
    expect(refused.code).toBe('55000')

    const out = await svc<Record<string, unknown>>('eb_disconnect_finish', { p_connection: c.connection, p_user: world.users.w })
    expect(out).toEqual({ connection_id: c.connection, status: 'revoked', runs_ended: 1, alerts_resolved: 5 })
    const [conn] = await pg<Record<string, unknown>>(
      `select status::text, session_id, auth_state, valid_until > now() - interval '1 minute' and valid_until <= now() as ended_now
       from public.bank_connections where id = $1`, [c.connection])
    expect(conn).toEqual({ status: 'revoked', session_id: null, auth_state: null, ended_now: true })
    expect(await pg(`select status::text, error_code from public.sync_runs where id = $1`, [running]))
      .toEqual([{ status: 'error', error_code: 'disconnected' }])
    expect(await pg(`select count(*)::int as n from public.alerts where resolved_at is null and user_id = $1
                     and (right(dedupe_key, 36) = $2 or right(dedupe_key, 36) = $3)`, [world.users.w, c.connection, c.feeds['h-dc-2']]))
      .toEqual([{ n: 0 }])
    // the feeds, their link and the register stay
    expect(await pg(`select identification_hash as hash, account_id from public.bank_accounts where connection_id = $1 order by 1`,
      [c.connection])).toEqual([{ hash: 'h-dc-1', account_id: acct }, { hash: 'h-dc-2', account_id: null }])
    expect(await pg(`select count(*)::int as n from public.transactions where account_id = $1 and deleted_at is null`, [acct]))
      .toEqual(rowsBefore)
    // a revoked connection neither syncs nor answers Sync now
    const begun = await svc<{ runs: { connection_id: string }[] }>('eb_sync_begin', { p_today: TODAY })
    expect(begun.runs.map((r) => r.connection_id)).not.toContain(c.connection)
    expect(await svc('eb_sync_now_begin', { p_connection: c.connection, p_user: world.users.w,
      p_psu: { ip: '192.0.2.10', user_agent: 'test' }, p_today: TODAY })).toMatchObject({ refused: 'not_active', status: 'revoked' })
    // the cards show it, with the end of access as valid_until
    expect(await asW(`select distinct status::text, days_to_expiry from public.v_connection_health() where connection_id = $1`,
      [c.connection])).toEqual([{ status: 'revoked', days_to_expiry: 0 }])

    // "Reconnect" is a renewal: mappings kept, the 89-day window for the feed that had fetched, no gap (access ended today)
    await pg(`update public.bank_accounts set last_booked_date = '2026-10-10' where id = $1`, [c.feeds['h-dc-1']])
    const again = await svc<{ run_id: string; renewed: boolean; history_gap: unknown; state: { accounts: Record<string, unknown>[] } }>(
      'eb_store_session', {
        p_connection: c.connection, p_session_id: 'session-dc-2', p_valid_until: '2027-04-21T00:00:00Z',
        p_accounts: [{ uid: 'uid-dc-new-1', identification_hash: 'h-dc-1', currency: 'EUR' },
                     { uid: 'uid-dc-new-2', identification_hash: 'h-dc-2', currency: 'EUR' }], p_psu: null, p_today: TODAY,
      })
    expect(again).toMatchObject({ renewed: true, history_gap: null })
    expect(again.state.accounts.map((a) => a.date_from ?? null)).toEqual(['2026-07-25', null])
    expect(await pg(`select job from public.sync_runs where id = $1`, [again.run_id])).toEqual([{ job: 'eb-reconsent' }])
    expect(await pg(`select account_id from public.bank_accounts where id = $1`, [c.feeds['h-dc-1']])).toEqual([{ account_id: acct }])
    expect(await pg(`select status::text from public.bank_connections where id = $1`, [c.connection])).toEqual([{ status: 'active' }])
  })

  test('disconnect_connection: the owner\'s, for a connection without a session; one that never connected is deleted', async () => {
    const [{ id: never }] = await asW<{ id: string }>(
      `insert into public.bank_connections (owner_user_id, eb_application_id, key_secret_name, aspsp_name)
       values ($1, '0a0a0a0a-1111-4222-8333-0000000000a1', 'EB_PRIVATE_KEY_1_B64', 'PTSB') returning id`, [world.users.w])
    expect((await failure(asS(`select public.disconnect_connection($1)`, [never]))).code).toBe('P0002')
    expect((await failure(asClaude(db, 'claude_m1', (tx) => tx.query(`select public.disconnect_connection($1)`, [never]))))
      .message).toMatch(/permission denied/)
    const [{ r }] = await asW<{ r: Record<string, unknown> }>(`select public.disconnect_connection($1) as r`, [never])
    expect(r).toMatchObject({ connection_id: never, status: 'deleted' })
    expect(await pg(`select id from public.bank_connections where id = $1`, [never])).toEqual([])

    // a connection whose session was already forgotten but which has feeds: revoked, its feeds kept
    const c = await connected([{ hash: 'h-dc-forgot' }])
    await pg(`update public.bank_connections set session_id = null, status = 'needs_reconsent' where id = $1`, [c.connection])
    const [{ r: out }] = await asW<{ r: Record<string, unknown> }>(`select public.disconnect_connection($1) as r`, [c.connection])
    expect(out).toMatchObject({ status: 'revoked' })
    expect(await pg(`select count(*)::int as n from public.bank_accounts where connection_id = $1`, [c.connection])).toEqual([{ n: 1 }])
  })
})
