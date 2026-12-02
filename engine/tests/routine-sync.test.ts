// Routine sync in the database (M3b; docs/bank-sync.md §4 steps 1 and 4, §8, §9; data-model.md
// §2, §4): the run lease and the reaper, eb_sync_begin() and eb_sync_now_begin(), eb_import_rows()
// with the fetch, PTSB's possible duplicates, stale pending rows, run_alerts_check() and
// sync_health(). Rows are invented; references use made-up identification hashes.
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { asClaude, asUser, freshDb, rpcAsService } from './harness'
import { seedWorld, type BudgetIds, type World } from './seed'

let db: PGlite
let world: World
let W: BudgetIds
let S: BudgetIds
let H: BudgetIds
let X: BudgetIds
beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
  ;({ W, S, H, X } = world.budgets)
})

const TODAY = '2026-10-22'
const pg = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows
const svc = <T = unknown>(name: string, args: Record<string, unknown>) => rpcAsService<T>(db, name, args)
const as = <T>(user: string, sql: string, params: unknown[] = []) =>
  asUser(db, user, async (tx) => (await tx.query<T>(sql, params)).rows)
const asW = <T>(sql: string, params: unknown[] = []) => as<T>(world.users.w, sql, params)
const failure = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    return e as Error & { code?: string }
  }
  throw new Error('expected a failure')
}

interface Row {
  date: string
  amount: number
  status: 'booked' | 'pending'
  currency?: string
  payee_raw?: string
  transaction_date?: string
  bank_reference?: string
  entry_reference?: string
  raw?: Record<string, unknown>
}
const booked = (hash: string, ref: string, date: string, amount: number, payee: string, extra: Partial<Row> = {}): Row => ({
  date, amount, status: 'booked', currency: 'EUR', payee_raw: payee, bank_reference: `eb:${hash}:${ref}`, entry_reference: ref,
  raw: { entry_reference: ref, status: 'BOOK' }, ...extra,
})
const pending = (date: string, amount: number, payee: string): Row => ({
  date, transaction_date: date, amount, status: 'pending', currency: 'EUR', payee_raw: payee, raw: { status: 'PDNG' },
})

let nConn = 0
/** A connection of w's with a live session, its bank accounts and its eb-initial run taken over (the lease). */
async function connect(accounts: { hash: string; name?: string }[], opts: { aspsp?: string; owner?: string } = {}) {
  nConn += 1
  const [{ id }] = await pg<{ id: string }>(
    `insert into public.bank_connections (owner_user_id, eb_application_id, key_secret_name, aspsp_name)
     values ($1, gen_random_uuid(), 'EB_SANDBOX_KEY_B64', $2) returning id`, [opts.owner ?? world.users.w, opts.aspsp ?? 'Mock ASPSP'])
  const stored = await svc<{ run_id: string; state: { accounts: { id: string }[] } }>('eb_store_session', {
    p_connection: id, p_session_id: `session-rs-${nConn}`, p_valid_until: '2027-04-20T00:00:00Z',
    p_accounts: accounts.map((a, i) => ({ uid: `uid-rs-${nConn}-${i}`, identification_hash: a.hash, name: a.name ?? `Feed ${i}`,
                                          currency: 'EUR' })),
    p_psu: { ip: '192.0.2.10', user_agent: 'Mozilla/5.0 (test)' },
  })
  const lease = (await svc<{ state: { lease: string } }>('eb_run_resume', { p_run: stored.run_id, p_state: stored.state })).state.lease
  return { connection: id, run: stored.run_id, lease, bankAccounts: stored.state.accounts.map((a) => a.id) }
}
/** Ends a connection's running run as ok, so a new one may start. */
async function idle(c: { run: string; lease: string }) {
  await svc('eb_run_finish', { p_run: c.run, p_lease: c.lease, p_status: 'ok', p_error_code: null, p_needs_reconsent: false })
}

let nAcct = 0
async function account(budget: BudgetIds = W, opened = '2026-01-01') {
  nAcct += 1
  const [{ id }] = await asW<{ id: string }>(`select public.open_account($1, $2, 'checking', true, $3, 0) as id`,
    [budget.budget, `RS ${nAcct}`, opened])
  return id
}

/** A connection with one bank account linked to a new account, and a page function under the run's lease. */
async function mapped(hash: string, opts: { aspsp?: string; budget?: BudgetIds } = {}) {
  const c = await connect([{ hash }], { aspsp: opts.aspsp })
  const acct = await account(opts.budget ?? W)
  await asW(`select public.map_bank_account($1, $2)`, [c.bankAccounts[0], acct])
  const page = (rows: Row[], fetch?: { window_from: string | null; booked_through?: string | null; last?: boolean }) =>
    svc<Record<string, unknown>>('eb_import_rows', {
      p_run: c.run, p_lease: c.lease, p_bank_account: c.bankAccounts[0], p_rows: rows, p_today: TODAY,
      p_replace_pending: fetch?.last ?? false,
      p_fetch: fetch ? { window_from: fetch.window_from, booked_through: fetch.booked_through ?? null } : null,
    })
  return { ...c, acct, ba: c.bankAccounts[0]!, page }
}

const openAlerts = (kind: string, budget?: string) => pg<{ user_id: string; dedupe_key: string; message: string; budget_id: string | null }>(
  `select user_id, dedupe_key, message, budget_id from public.alerts
   where resolved_at is null and kind = $1 and ($2::uuid is null or budget_id = $2) order by user_id`, [kind, budget ?? null])

describe('the run lease and the reaper', () => {
  test('a takeover and every leased write move the lease on', async () => {
    const c = await connect([{ hash: 'h-lease-1' }])
    const until = async () => (await pg<{ secs: number }>(
      `select extract(epoch from lease_expires_at - now())::float8 as secs from public.sync_runs where id = $1`, [c.run]))[0]!.secs
    expect(await until()).toBeGreaterThan(170)
    expect(await until()).toBeLessThanOrEqual(180)
    await pg(`update public.sync_runs set lease_expires_at = now() - interval '5 minutes' where id = $1`, [c.run])
    await svc('eb_store_balance', { p_run: c.run, p_lease: c.lease, p_bank_account: c.bankAccounts[0], p_amount: 1, p_type: 'CLBD',
                                    p_date: TODAY })
    expect(await until()).toBeGreaterThan(170)
    await pg(`update public.sync_runs set lease_expires_at = now() - interval '5 minutes' where id = $1`, [c.run])
    const [{ state }] = await pg<{ state: Record<string, unknown> }>(`select state from public.sync_runs where id = $1`, [c.run])
    await svc('eb_run_checkpoint', { p_run: c.run, p_state: state, p_handoff: false })
    expect(await until()).toBeGreaterThan(170)
    await idle(c)
  })

  test('reap_stale_runs ends the runs whose lease ended more than 10 minutes ago, and drops their PSU details', async () => {
    const { connection } = await connect([{ hash: 'h-reap' }])
    await pg(`update public.sync_runs set status = 'ok' where connection_id = $1`, [connection])
    const psu = JSON.stringify({ v: 1, psu: { ip: '192.0.2.10', user_agent: 'test' }, accounts: [] })
    const make = async (label: string, status: string, lease: string | null, started: string) => (await pg<{ id: string }>(
      `insert into public.sync_runs (job, connection_id, status, state, lease_expires_at, started_at, error_message)
       values ('eb-sync', $1, $2::public.run_status, $3::jsonb, now() - $4::interval, now() - $5::interval, $6) returning id`,
      [connection, status, psu, lease ?? '-100 years', started, label]))[0]!.id
    const ids = {
      expired: await make('expired', 'running', '11 minutes', '20 minutes'),
      recent: await make('recent', 'running', '9 minutes', '20 minutes'),
      done: await make('done', 'ok', '1 day', '1 day'),
    }
    // never taken over: the lease is started_at + 3 minutes
    const never = (await pg<{ id: string }>(`insert into public.sync_runs (job, connection_id, state, started_at)
      values ('eb-sync', $1, $2::jsonb, now() - interval '14 minutes') returning id`, [connection, psu]))[0]!.id
    const young = (await pg<{ id: string }>(`insert into public.sync_runs (job, connection_id, state, started_at)
      values ('eb-sync', $1, $2::jsonb, now() - interval '12 minutes') returning id`, [connection, psu]))[0]!.id
    await pg(`update public.sync_runs set lease_expires_at = null where id in ($1, $2)`, [never, young])

    expect(await svc('reap_stale_runs', {})).toBe(2)
    const rows = await pg<{ id: string; status: string; error_code: string | null; psu: boolean; done: boolean }>(
      `select id, status::text, error_code, coalesce(state ? 'psu', false) as psu, finished_at is not null as done
       from public.sync_runs where id in ($1, $2, $3, $4, $5)`, [ids.expired, ids.recent, ids.done, never, young])
    const by = Object.fromEntries(rows.map((r) => [r.id, r]))
    expect(by[ids.expired]).toMatchObject({ status: 'error', error_code: 'lease_expired', psu: false, done: true })
    expect(by[never]).toMatchObject({ status: 'error', error_code: 'lease_expired', psu: false })
    expect(by[ids.recent]).toMatchObject({ status: 'running', psu: true })
    expect(by[young]).toMatchObject({ status: 'running' })
    expect(by[ids.done]).toMatchObject({ status: 'ok', error_code: null })
    expect(await svc('reap_stale_runs', {})).toBe(0)
    await expect(asW(`select public.reap_stale_runs()`)).rejects.toThrow(/permission denied/)
    await pg(`update public.sync_runs set status = 'ok' where connection_id = $1 and status = 'running'`, [connection])
  })
})

describe('starting routine runs', () => {
  test('eb_sync_begin: a background run per active or expiring connection with a live session, date_from per account', async () => {
    const a = await connect([{ hash: 'h-begin-1', name: 'A current' }, { hash: 'h-begin-2', name: 'B savings' },
                             { hash: 'h-begin-3', name: 'C old' }, { hash: 'h-begin-4', name: 'D gone' }])
    await idle(a)
    const [b1, b2, b3, b4] = a.bankAccounts as [string, string, string, string]
    await pg(`update public.bank_accounts set last_booked_date = '2026-10-20' where id = $1`, [b1])
    await pg(`update public.bank_accounts set last_booked_date = '2026-05-01' where id = $1`, [b3])
    await pg(`update public.bank_accounts set eb_account_uid = null where id = $1`, [b4])  // the session no longer lists it
    const expiring = await connect([{ hash: 'h-begin-exp' }])
    await idle(expiring)
    await pg(`update public.bank_connections set status = 'expiring' where id = $1`, [expiring.connection])
    const lapsed = await connect([{ hash: 'h-begin-lapsed' }])
    await idle(lapsed)
    await pg(`update public.bank_connections set valid_until = now() - interval '1 hour' where id = $1`, [lapsed.connection])
    const renew = await connect([{ hash: 'h-begin-renew' }])
    await idle(renew)
    await pg(`update public.bank_connections set status = 'needs_reconsent' where id = $1`, [renew.connection])
    const busy = await connect([{ hash: 'h-begin-busy' }])  // its eb-initial run is still running

    const out = await svc<{ runs: { run_id: string; connection_id: string; state: Record<string, unknown> }[]; busy: number }>(
      'eb_sync_begin', { p_today: TODAY })
    const mine = new Map(out.runs.map((r) => [r.connection_id, r]))
    expect(mine.has(a.connection) && mine.has(expiring.connection)).toBe(true)
    for (const c of [lapsed, renew, busy]) expect(mine.has(c.connection)).toBe(false)
    expect(out.busy).toBeGreaterThanOrEqual(1)
    expect(mine.get(a.connection)!.state).toEqual({ v: 1, psu: null, accounts: [
      { id: b1, uid: expect.any(String), hash: 'h-begin-1', date_from: '2026-10-13' },  // last booked − 7
      { id: b2, uid: expect.any(String), hash: 'h-begin-2', date_from: '2026-07-25' },  // never booked: today − 89
      { id: b3, uid: expect.any(String), hash: 'h-begin-3', date_from: '2026-07-25' },  // long ago: capped at today − 89
    ] })
    const [run] = await pg<Record<string, unknown>>(
      `select job, status::text, triggered_by, state from public.sync_runs where id = $1`, [mine.get(a.connection)!.run_id])
    expect(run).toMatchObject({ job: 'eb-sync', status: 'running', triggered_by: null })
    expect(run!.state).toEqual(mine.get(a.connection)!.state)
    // the next slot finds it running
    const again = await svc<{ runs: { connection_id: string }[] }>('eb_sync_begin', { p_today: TODAY })
    expect(again.runs.map((r) => r.connection_id)).not.toContain(a.connection)
    await pg(`update public.sync_runs set status = 'ok' where status = 'running' and job = 'eb-sync'`)
    await expect(asW(`select public.eb_sync_begin()`)).rejects.toThrow(/permission denied/)
  })

  test('eb_sync_now_begin: the owner only, a live session, one per 10 minutes, never beside a running run', async () => {
    const c = await connect([{ hash: 'h-now-1' }])
    await idle(c)
    const psu = { ip: '198.51.100.7', user_agent: 'Mozilla/5.0 (iPhone; test)' }
    const begin = (user: string, connection = c.connection, p = psu) =>
      svc<Record<string, unknown>>('eb_sync_now_begin', { p_connection: connection, p_user: user, p_psu: p, p_today: TODAY })
    expect(await begin(world.users.s)).toEqual({ refused: 'not_owner' })
    expect(await begin(world.users.w, '00000000-0000-4000-8000-000000000000')).toEqual({ refused: 'not_owner' })
    expect(await failure(begin(world.users.w, c.connection, { ip: '', user_agent: 'x' })))
      .toHaveProperty('message', expect.stringMatching(/IP address and user agent/))

    const ok = await begin(world.users.w) as { run_id: string; state: Record<string, unknown> }
    expect(ok.state).toEqual({ v: 1, psu, accounts: [{ id: c.bankAccounts[0], uid: expect.any(String), hash: 'h-now-1',
                                                       date_from: '2026-07-25' }] })
    expect(await pg(`select job, triggered_by, status::text from public.sync_runs where id = $1`, [ok.run_id]))
      .toEqual([{ job: 'eb-sync-now', triggered_by: world.users.w, status: 'running' }])
    const cool = await begin(world.users.w)
    expect(cool).toMatchObject({ refused: 'cooldown' })
    expect(cool.retry_after as number).toBeGreaterThan(590)
    expect(cool.retry_after as number).toBeLessThanOrEqual(600)
    // ten minutes later, while that run still runs: busy, with the run to follow
    await pg(`update public.sync_runs set started_at = now() - interval '11 minutes' where id = $1`, [ok.run_id])
    expect(await begin(world.users.w)).toEqual({ refused: 'busy', run_id: ok.run_id })
    await pg(`update public.sync_runs set status = 'ok' where id = $1`, [ok.run_id])
    expect(await begin(world.users.w)).toMatchObject({ run_id: expect.any(String) })
    await pg(`update public.sync_runs set status = 'ok' where connection_id = $1 and status = 'running'`, [c.connection])

    await pg(`update public.bank_connections set status = 'needs_reconsent' where id = $1`, [c.connection])
    await pg(`update public.sync_runs set started_at = now() - interval '11 minutes' where connection_id = $1`, [c.connection])
    expect(await begin(world.users.w)).toEqual({ refused: 'not_active', status: 'needs_reconsent' })
  })
})

describe('eb_import_rows with the fetch', () => {
  test('pages leave last_booked_date alone; the account\'s last call moves it to booked_through', async () => {
    const h = 'h-through'
    const m = await mapped(h)
    const last = async () => (await pg<{ d: string | null }>(`select last_booked_date::text as d from public.bank_accounts where id = $1`, [m.ba]))[0]!.d
    await m.page([booked(h, 't-1', '2026-10-20', -100, 'SHOP')], { window_from: '2026-10-13', booked_through: '2026-10-20' })
    expect(await last()).toBe(null)
    await m.page([], { window_from: '2026-10-13', booked_through: '2026-10-20', last: true })
    expect(await last()).toBe('2026-10-20')
    await m.page([], { window_from: '2026-10-13', booked_through: '2026-10-11', last: true })
    expect(await last()).toBe('2026-10-20')  // never back
    // without the fetch (M3a's callers) every page still advances it
    await m.page([booked(h, 't-2', '2026-10-21', -100, 'SHOP')])
    expect(await last()).toBe('2026-10-21')
    expect(await failure(svc('eb_import_rows', { p_run: m.run, p_lease: m.lease, p_bank_account: m.ba, p_rows: [], p_fetch: [] })))
      .toHaveProperty('message', expect.stringMatching(/p_fetch must be/))
  })
})

describe('PTSB possible duplicates (bank-sync.md §4 step 1)', () => {
  const regs = (acct: string) => pg<{ id: string; ref: string; needs_review: string | null; amount: number }>(
    `select id, bank_reference as ref, needs_review, amount::int from public.transactions
     where account_id = $1 and deleted_at is null and kind = 'normal' order by created_at, id`, [acct])
  const waiting = (acct: string) => pg<{ key: string; duplicate_of: string; transaction_id: string | null }>(
    `select r.payload ->> 'key' as key, r.payload ->> 'duplicate_of' as duplicate_of, r.transaction_id
     from public.bank_rows r join public.import_batches b on b.id = r.import_batch_id
     where b.account_id = $1 and r.held_reason = 'possible_duplicate' order by r.fetched_at`, [acct])

  test('is_ptsb knows the bank by its names', async () => {
    const names = ['PTSB', 'Permanent TSB', 'permanent tsb plc', 'PTSB (Ireland)', 'Mock ASPSP', 'XPTSBX', 'Revolut']
    const rows = await pg<{ n: string; p: boolean }>(`select n, private.is_ptsb(n) as p from unnest($1::text[]) n`, [names])
    expect(rows.filter((r) => r.p).map((r) => r.n)).toEqual(['PTSB', 'Permanent TSB', 'permanent tsb plc', 'PTSB (Ireland)'])
  })

  test('an unseen reference repeating a row the fetch does not list waits, flags the row and alerts the members', async () => {
    const h = 'h-ptsb-1'
    const m = await mapped(h, { aspsp: 'PTSB', budget: H })
    expect(await m.page([booked(h, 'syn-A', '2026-10-20', -450, 'CAFE LUNA DUBLIN')])).toMatchObject({ new: 1 })
    const [a] = await regs(m.acct)
    // the next fetch lists the same payment under a new synthetic reference
    expect(await m.page([booked(h, 'syn-B', '2026-10-20', -450, 'CAFE LUNA DUBLIN')]))
      .toMatchObject({ new: 0, held: 1, possible_duplicate: 1 })
    expect(await regs(m.acct)).toEqual([{ id: a!.id, ref: `eb:${h}:syn-A`, needs_review: 'possible_duplicate', amount: -450 }])
    expect(await waiting(m.acct)).toEqual([{ key: `eb:${h}:syn-B`, duplicate_of: a!.id, transaction_id: null }])
    const alerts = await openAlerts('possible_duplicate', H.budget)
    expect(alerts.map((x) => x.user_id).sort()).toEqual([world.users.w, world.users.s].sort())
    expect(alerts[0]!.message).toMatch(/1 bank row in Budget H may repeat a row already imported/)
    expect(await asW(`select item, detail from public.v_review where transaction_id = $1 and item = 'needs_review'`, [a!.id]))
      .toEqual([{ item: 'needs_review', detail: 'possible_duplicate' }])
    // again: it waits once
    expect(await m.page([booked(h, 'syn-B', '2026-10-20', -450, 'CAFE LUNA DUBLIN')])).toMatchObject({ new: 0, possible_duplicate: 1 })
    expect(await waiting(m.acct)).toHaveLength(1)

    // the same payment: syn-B means that row from now on, and nothing waits
    const [{ r }] = await asW<{ r: Record<string, unknown> }>(`select public.resolve_possible_duplicate($1, true) as r`, [a!.id])
    expect(r).toEqual({ transaction_id: a!.id, same: true, rows: 1, imported: 0 })
    expect((await regs(m.acct)).map((t) => t.needs_review)).toEqual([null])
    expect(await openAlerts('possible_duplicate', H.budget)).toEqual([])
    expect(await m.page([booked(h, 'syn-B', '2026-10-20', -450, 'CAFE LUNA DUBLIN')])).toMatchObject({ new: 0, held: 0, duplicate: 1 })
    expect(await regs(m.acct)).toHaveLength(1)
    // sync_health shows the row with its two references
    const [{ s }] = await asW<{ s: { two_bank_ids: { transaction_id: string; references: string[] }[] } }>(
      `select public.sync_health($1) as s`, [H.budget])
    expect(s.two_bank_ids).toContainEqual({ transaction_id: a!.id, account_id: m.acct, references: [`eb:${h}:syn-A`, `eb:${h}:syn-B`] })
  })

  test('a separate payment is imported; a fetch listing both rows flags nothing; other banks never wait', async () => {
    const h = 'h-ptsb-2'
    const m = await mapped(h, { aspsp: 'Permanent TSB' })
    await m.page([booked(h, 'syn-C', '2026-10-21', -300, 'NEWSAGENT')])
    const [c] = await regs(m.acct)
    await m.page([booked(h, 'syn-D', '2026-10-21', -300, 'NEWSAGENT')])
    expect(await openAlerts('possible_duplicate', W.budget)).toHaveLength(1)
    await expect(asClaude(db, 'claude_m1', (tx) => tx.query(`select public.resolve_possible_duplicate($1, false)`, [c!.id])))
      .rejects.toThrow(/permission denied/)
    expect(await failure(as(world.users.s, `select public.resolve_possible_duplicate($1, false)`, [c!.id])))
      .toHaveProperty('message', expect.stringMatching(/no live transaction/))
    const [{ r }] = await asW<{ r: Record<string, unknown> }>(`select public.resolve_possible_duplicate($1, false) as r`, [c!.id])
    expect(r).toMatchObject({ same: false, rows: 1, imported: 1 })
    expect((await regs(m.acct)).map((t) => [t.ref, t.needs_review])).toEqual([[`eb:${h}:syn-C`, null], [`eb:${h}:syn-D`, null]])
    expect((await waiting(m.acct)).map((w) => w.transaction_id)).toEqual([expect.any(String)])
    expect(await openAlerts('possible_duplicate', W.budget)).toEqual([])
    // two coffees the bank lists together are two payments
    await m.page([booked(h, 'syn-E', '2026-10-22', -250, 'CAFE'), booked(h, 'syn-F', '2026-10-22', -250, 'CAFE')])
    // a later fetch that still lists the first one: the second is no duplicate of it
    await m.page([booked(h, 'syn-E', '2026-10-22', -250, 'CAFE'), booked(h, 'syn-G', '2026-10-22', -250, 'CAFE')])
    expect((await regs(m.acct)).filter((t) => t.amount === -250).map((t) => t.ref.split(':').at(-1)).sort()).toEqual(['syn-E', 'syn-F'])
    expect((await waiting(m.acct)).map((w) => w.key)).toEqual([`eb:${h}:syn-D`, `eb:${h}:syn-G`])

    const other = await mapped('h-not-ptsb')
    await other.page([booked('h-not-ptsb', 'n-1', '2026-10-21', -300, 'NEWSAGENT')])
    expect(await other.page([booked('h-not-ptsb', 'n-2', '2026-10-21', -300, 'NEWSAGENT')])).toMatchObject({ new: 1, possible_duplicate: 0 })
  })
})

describe('stale pending rows (bank-sync.md §4 step 4)', () => {
  const row = async (acct: string, amount: number) => (await pg<{ id: string; version: number; missed: boolean; deleted: boolean }>(
    `select id, version, pending_missed_at is not null as missed, deleted_at is not null as deleted
     from public.transactions where account_id = $1 and amount = $2`, [acct, amount]))[0]!
  const stale = (acct: string) => asW<{ amount: number }>(
    `select amount::int from public.v_review where item = 'pending_stale' and account_id = $1 order by amount`, [acct])

  test('only fetches whose window covered its date count, and a week of them makes it stale', async () => {
    const m = await mapped('h-stale')
    await m.page([pending('2026-10-15', -1000, 'HOTEL HOLD'), pending('2026-10-18', -2000, 'CAR HIRE HOLD')],
                 { window_from: '2026-10-10', last: true })
    expect((await row(m.acct, -1000)).missed).toBe(false)
    // a fetch from the 16th on does not cover the 15th: the hotel is not missed there; the car hire is
    await m.page([], { window_from: '2026-10-16', last: true })
    expect((await row(m.acct, -1000)).missed).toBe(false)
    expect((await row(m.acct, -2000)).missed).toBe(true)
    // a week after it was last seen, a covering fetch still does not list it: stale
    await pg(`update public.transactions set last_seen_at = now() - interval '8 days', pending_missed_at = null where account_id = $1`, [m.acct])
    expect(await stale(m.acct)).toEqual([])  // nothing has looked since
    await m.page([], { window_from: '2026-10-16', last: true })
    expect(await stale(m.acct)).toEqual([{ amount: -2000 }])
    expect(await openAlerts('pending_stale', W.budget)).toEqual([
      expect.objectContaining({ user_id: world.users.w, dedupe_key: `pending_stale:${W.budget}`,
                                message: expect.stringMatching(/^1 pending row in Budget W not seen at the bank for a week/) }),
    ])
    // the bank lists it again: not stale any more, and the alert resolves
    await m.page([pending('2026-10-18', -2000, 'CAR HIRE HOLD')], { window_from: '2026-10-16', last: true })
    expect((await row(m.acct, -2000)).missed).toBe(false)
    expect(await stale(m.acct)).toEqual([])
    expect(await openAlerts('pending_stale', W.budget)).toEqual([])
  })

  test('dismissed from the review list: soft-deleted as reverted, and the bank cannot bring it back', async () => {
    const m = await mapped('h-dismiss')
    await m.page([pending('2026-10-19', -1500, 'PETROL HOLD')], { window_from: null, last: true })
    await pg(`update public.transactions set last_seen_at = now() - interval '9 days' where account_id = $1`, [m.acct])
    await m.page([], { window_from: null, last: true })
    expect(await stale(m.acct)).toEqual([{ amount: -1500 }])
    const p = await row(m.acct, -1500)
    expect(await failure(asW(`select public.dismiss_pending($1, $2)`, [p.id, p.version - 1]))).toHaveProperty('code', 'EE409')
    expect(await failure(as(world.users.s, `select public.dismiss_pending($1, $2)`, [p.id, p.version])))
      .toHaveProperty('message', expect.stringMatching(/no live transaction/))
    await expect(asClaude(db, 'claude_m1', (tx) => tx.query(`select public.dismiss_pending($1, $2)`, [p.id, p.version])))
      .rejects.toThrow(/permission denied/)
    expect(await asW(`select public.dismiss_pending($1, $2) as n`, [p.id, p.version])).toEqual([{ n: 1 }])
    expect(await pg(`select deleted_at is not null as deleted, source_ref ->> 'reverted' as reverted from public.transactions where id = $1`, [p.id]))
      .toEqual([{ deleted: true, reverted: 'dismissed on the review list' }])
    expect(await openAlerts('pending_stale', W.budget)).toEqual([])
    expect(await m.page([pending('2026-10-19', -1500, 'PETROL HOLD')], { window_from: null, last: true }))
      .toMatchObject({ new: 0, duplicate: 1 })
    // a booked row is not dismissed this way
    await m.page([booked('h-dismiss', 'd-1', '2026-10-20', -700, 'SHOP')])
    const b = await row(m.acct, -700)
    expect(await failure(asW(`select public.dismiss_pending($1, $2)`, [b.id, b.version])))
      .toHaveProperty('message', expect.stringMatching(/only a pending bank row/))
  })

  test('a CSV pending row keeps M1c\'s rule: not seen in an upload for 7 days', async () => {
    const acct = await account()
    await pg(`insert into public.transactions (budget_id, account_id, date, bank_date, amount, bank_status, import_source, last_seen_at)
              values ($1, $2, '2026-10-10', '2026-10-10', -333, 'pending', 'csv', now() - interval '8 days')`, [W.budget, acct])
    expect(await stale(acct)).toEqual([{ amount: -333 }])
  })
})

describe('run_alerts_check (bank-sync.md §9)', () => {
  const check = () => svc<Record<string, number | string>>('run_alerts_check', { p_today: TODAY })

  test('consents: expiring 14 days ahead, needs_reconsent once past, active again when renewed', async () => {
    const soon = await connect([{ hash: 'h-ac-soon' }])
    const past = await connect([{ hash: 'h-ac-past' }])
    const later = await connect([{ hash: 'h-ac-later' }])
    for (const c of [soon, past, later]) await idle(c)
    await pg(`update public.bank_connections set valid_until = now() + interval '10 days' where id = $1`, [soon.connection])
    await pg(`update public.bank_connections set valid_until = now() - interval '1 hour' where id = $1`, [past.connection])
    await pg(`update public.bank_connections set valid_until = now() + interval '100 days' where id = $1`, [later.connection])
    const out = await check()
    expect(out).toMatchObject({ run_id: expect.any(String), expiring: expect.any(Number), expired: expect.any(Number) })
    const status = async (id: string) => (await pg<{ status: string; code: string | null }>(
      `select status::text, last_error_code as code from public.bank_connections where id = $1`, [id]))[0]
    expect(await status(soon.connection)).toMatchObject({ status: 'expiring' })
    expect(await status(past.connection)).toEqual({ status: 'needs_reconsent', code: 'consent_expired' })
    expect(await status(later.connection)).toMatchObject({ status: 'active' })
    const keys = (await pg<{ kind: string; dedupe_key: string }>(
      `select kind, dedupe_key from public.alerts where resolved_at is null and right(dedupe_key, 36) in ($1, $2, $3) order by kind`,
      [soon.connection, past.connection, later.connection]))
    expect(keys).toEqual([
      { kind: 'consent_expiring', dedupe_key: `consent_expiring:${soon.connection}` },
      { kind: 'needs_reconsent', dedupe_key: `reconsent:${past.connection}` },
    ])
    expect(await pg(`select job, status::text from public.sync_runs where id = $1`, [out.run_id])).toEqual([{ job: 'alerts-check', status: 'ok' }])
    // the same day again raises nothing new
    expect(await check()).toMatchObject({ raised: 0 })

    // renewed: a new session with a later valid_until (eb_store_session sets it active)
    await svc('eb_store_session', { p_connection: soon.connection, p_session_id: 'session-renewed', p_valid_until: '2027-06-01T00:00:00Z',
                                    p_accounts: [{ uid: 'uid-renewed', identification_hash: 'h-ac-soon', currency: 'EUR' }], p_psu: null })
    await pg(`update public.sync_runs set status = 'ok' where connection_id = $1 and status = 'running'`, [soon.connection])
    await check()
    expect(await status(soon.connection)).toMatchObject({ status: 'active' })
    expect(await pg(`select count(*)::int as n from public.alerts where resolved_at is null and dedupe_key = $1`,
      [`consent_expiring:${soon.connection}`])).toEqual([{ n: 0 }])
  })

  test('sync_failed: two failed runs in a row, or nothing ok for 24 hours; one 429 slot raises nothing', async () => {
    const c = await connect([{ hash: 'h-ac-fail' }])
    await idle(c)
    const slot = async (status: 'ok' | 'partial' | 'error', code: string | null) => {
      const state = { v: 1, psu: null, accounts: [] }
      const [{ id }] = await pg<{ id: string }>(
        `insert into public.sync_runs (job, connection_id, state) values ('eb-sync', $1, $2::jsonb) returning id`, [c.connection, JSON.stringify(state)])
      const lease = (await svc<{ state: { lease: string } }>('eb_run_resume', { p_run: id, p_state: state })).state.lease
      await svc('eb_run_finish', { p_run: id, p_lease: lease, p_status: status, p_error_code: code, p_needs_reconsent: false })
    }
    const failing = () => pg(`select message from public.alerts where resolved_at is null and dedupe_key = $1`, [`sync_failed:${c.connection}`])
    await slot('partial', 'ASPSP_RATE_LIMIT_EXCEEDED')
    expect(await failing()).toEqual([])
    await slot('partial', 'ASPSP_RATE_LIMIT_EXCEEDED')
    expect(await failing()).toEqual([{ message: expect.stringMatching(/^Bank sync for Mock ASPSP has not worked since .*\(ASPSP_RATE_LIMIT_EXCEEDED\)\.$/) }])
    await slot('ok', null)
    expect(await failing()).toEqual([])
    // a day without success, whatever the runs say
    await pg(`update public.bank_connections set last_success_at = now() - interval '25 hours' where id = $1`, [c.connection])
    await pg(`update public.sync_runs set finished_at = now() - interval '25 hours' where connection_id = $1`, [c.connection])
    await check()
    expect(await failing()).toHaveLength(1)
    // a connection that needs renewing has that alert instead
    await pg(`update public.bank_connections set status = 'needs_reconsent' where id = $1`, [c.connection])
    await check()
    expect(await failing()).toEqual([])
  })

  test('review_pile, held_rows and over_assigned: per budget, to each member, resolved when they clear', async () => {
    // 20 rows waiting more than a week in S
    await pg(`insert into public.transactions (budget_id, account_id, date, amount, created_at)
              select $1, $2, '2026-10-10', -100 - g, now() - interval '8 days' from generate_series(1, 19) g`, [S.budget, S.current])
    await check()
    expect(await openAlerts('review_pile', S.budget)).toEqual([])
    await pg(`insert into public.transactions (budget_id, account_id, date, amount, created_at)
              values ($1, $2, '2026-10-10', -99, now() - interval '8 days')`, [S.budget, S.current])
    await check()
    expect(await openAlerts('review_pile', S.budget)).toEqual([expect.objectContaining({
      user_id: world.users.s, dedupe_key: `review_pile:${S.budget}`, message: '20 rows in Budget S have waited more than a week to be approved.' })])

    // the seed's held upload row in each budget: to its members (Household: both)
    expect((await openAlerts('held_rows', H.budget)).map((a) => a.user_id).sort()).toEqual([world.users.w, world.users.s].sort())
    expect(await openAlerts('held_rows', X.budget)).toEqual([expect.objectContaining({ user_id: world.users.x,
      message: '1 bank row waits outside the register of Budget X; see the review list.' })])

    // November over-assigned in X
    await pg(`insert into public.assignments (budget_id, category_id, month, amount) values ($1, $2, '2026-11-01', 500000)`, [X.budget, X.rent])
    await check()
    expect(await openAlerts('over_assigned', X.budget)).toEqual([expect.objectContaining({
      user_id: world.users.x, message: 'Ready to Assign in Budget X is negative in Nov 2026; assign less in later months.' })])

    // all three clear
    await pg(`update public.transactions set approved = true where budget_id = $1 and created_at < now() - interval '7 days'`, [S.budget])
    await pg(`update public.bank_rows r set held_reason = 'preview' from public.import_batches b where b.id = r.import_batch_id and b.budget_id = $1`, [X.budget])
    await pg(`delete from public.assignments where budget_id = $1 and month = '2026-11-01'`, [X.budget])
    const out = await check()
    expect(out.resolved).toBeGreaterThanOrEqual(3)
    for (const [kind, b] of [['review_pile', S], ['held_rows', X], ['over_assigned', X]] as const) {
      expect(await openAlerts(kind, b.budget)).toEqual([])
    }
    // a dismissed alert whose condition still holds comes back the next day
    const [held] = await openAlerts('held_rows', S.budget)
    await pg(`update public.alerts set resolved_at = now() where dedupe_key = $1`, [held!.dedupe_key])
    await check()
    expect(await openAlerts('held_rows', S.budget)).toHaveLength(1)
    // staging budgets raise nothing
    await pg(`update public.budgets set is_staging = true where id = $1`, [S.budget])
    await check()
    expect(await openAlerts('held_rows', S.budget)).toEqual([])
    await pg(`update public.budgets set is_staging = false where id = $1`, [S.budget])
  })
})

describe('sync_health()', () => {
  test('duplicate (account, date, amount) groups and rows with two bank ids, for the budget\'s members', async () => {
    const acct = await account(W)
    const ins = (amount: number, ref: string | null) => pg<{ id: string }>(
      `insert into public.transactions (budget_id, account_id, date, bank_date, amount, bank_reference, import_source)
       values ($1, $2, '2026-10-12', '2026-10-12', $3, $4, 'enable_banking') returning id`, [W.budget, acct, amount, ref])
    const [a] = await ins(-2000, 'eb:h-health:x-1')
    const [b] = await ins(-2000, 'eb:h-health:x-2')
    await ins(-2100, 'eb:h-health:x-3')
    const [{ s }] = await asW<{ s: { duplicates: Record<string, unknown>[]; duplicate_count: number; budget_name: string } }>(
      `select public.sync_health($1) as s`, [W.budget])
    expect(s.budget_name).toBe('Budget W')
    // two rows inserted within one clock tick share created_at, so their order is the ids'
    expect(s.duplicates.filter((d) => d.account_id === acct)
      .map((d) => ({ ...d, transaction_ids: [...(d.transaction_ids as string[])].sort() }))).toEqual([{ account_id: acct,
      account_name: expect.any(String), date: '2026-10-12', amount: -2000, count: 2, transaction_ids: [a!.id, b!.id].sort(),
      sources: ['enable_banking'] }])
    // Bob is not a member of W; Alice's Claude is
    expect(await failure(as(world.users.s, `select public.sync_health($1)`, [W.budget])))
      .toHaveProperty('message', expect.stringMatching(/not a member/))
    const viaClaude = await asClaude(db, 'claude_m1', async (tx) =>
      (await tx.query<{ n: number }>(`select (public.sync_health($1) ->> 'duplicate_count')::int as n`, [W.budget])).rows)
    expect(viaClaude[0]!.n).toBeGreaterThanOrEqual(1)
  })
})
