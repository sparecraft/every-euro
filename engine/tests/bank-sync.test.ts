// Enable Banking in the database (M3a; docs/bank-sync.md §2–§4, §8; data-model.md §4): the
// service-role steps behind eb-auth-start, eb-callback and eb-sync-worker, import_rows() for
// bank rows, and the owner's map_bank_account(), apply_held_rows() and bank_account_summary().
// Rows are invented; references use made-up identification hashes.
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { asClaude, asUser, freshDb, rpcAsService } from './harness'
import { seedWorld, type BudgetIds, type World } from './seed'

let db: PGlite
let world: World
let W: BudgetIds
let S: BudgetIds
beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
  W = world.budgets.W
  S = world.budgets.S
})

const TODAY = '2026-10-22'
const NONCE = 'n'.repeat(43)
const pg = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows
const svc = <T = unknown>(name: string, args: Record<string, unknown>) => rpcAsService<T>(db, name, args)
const asW = <T>(sql: string, params: unknown[] = []) =>
  asUser(db, world.users.w, async (tx) => (await tx.query<T>(sql, params)).rows)
const failure = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    return e as Error
  }
  throw new Error('expected a failure')
}

interface Row {
  date: string
  amount: number
  status: 'booked' | 'pending'
  currency?: string
  payee_raw?: string
  memo?: string
  transaction_date?: string
  bank_reference?: string
  entry_reference?: string
  original_currency?: string
  raw?: Record<string, unknown>
}
const booked = (hash: string, ref: string, date: string, amount: number, payee: string, extra: Partial<Row> = {}): Row => ({
  date, amount, status: 'booked', currency: 'EUR', payee_raw: payee, bank_reference: `eb:${hash}:${ref}`, entry_reference: ref,
  raw: { entry_reference: ref, status: 'BOOK' }, ...extra,
})
const pending = (date: string, amount: number, payee: string, extra: Partial<Row> = {}): Row => ({
  date, transaction_date: date, amount, status: 'pending', currency: 'EUR', payee_raw: payee, raw: { status: 'PDNG' }, ...extra,
})

let nConn = 0
/** A fresh connection of w's (Mock ASPSP) with an active session and one run, and its bank accounts;
 * the run taken over (its lease) unless `take` is false. */
async function connect(accounts: { hash: string; name?: string; currency?: string }[], owner = world.users.w, take = true) {
  nConn += 1
  const [{ id }] = await pg<{ id: string }>(
    `insert into public.bank_connections (owner_user_id, eb_application_id, key_secret_name, aspsp_name)
     values ($1, gen_random_uuid(), 'EB_SANDBOX_KEY_B64', 'Mock ASPSP') returning id`, [owner])
  const stored = await svc<{ run_id: string; state: { accounts: { id: string; uid: string; hash: string }[] } }>('eb_store_session', {
    p_connection: id, p_session_id: `session-${nConn}`, p_valid_until: '2027-04-20T00:00:00Z',
    p_accounts: accounts.map((a, i) => ({ uid: `uid-${nConn}-${i}`, identification_hash: a.hash, name: a.name ?? `Feed ${i}`,
                                          iban_masked: 'IE00…0001', currency: a.currency ?? 'EUR' })),
    p_psu: { ip: '192.0.2.10', user_agent: 'Mozilla/5.0 (test)' },
  })
  const lease = take
    ? (await svc<{ state: { lease: string } }>('eb_run_resume', { p_run: stored.run_id, p_state: stored.state })).state.lease
    : null
  return { connection: id, run: stored.run_id, state: stored.state, lease, bankAccounts: stored.state.accounts.map((a) => a.id) }
}

let nAcct = 0
async function account(opts: { budget?: BudgetIds; currency?: string; opened?: string } = {}) {
  nAcct += 1
  const [{ id }] = await asW<{ id: string }>(
    `select public.open_account($1, $2, 'checking', true, $3, 0, $4) as id`,
    [(opts.budget ?? W).budget, `Bank ${nAcct}`, opts.opened ?? '2026-01-01', opts.currency ?? null])
  return id
}

interface Txn {
  id: string
  date: string
  bank_date: string
  amount: number
  bank_status: string
  bank_reference: string | null
  pending_key: string | null
  import_source: string
  category_id: string | null
  cleared: string
  version: number
  raw: Record<string, unknown> | null
}
const rowsOf = (accountId: string) => pg<Txn>(
  `select t.id, t.date::text, t.bank_date::text, t.amount::int, t.bank_status::text, t.bank_reference, t.pending_key,
          t.import_source::text, t.category_id, t.cleared::text, t.version, t.source_ref -> 'raw' as raw
   from public.transactions t where t.account_id = $1 and t.kind = 'normal' and t.deleted_at is null
   order by t.bank_date, t.amount`, [accountId])

describe('the connect steps', () => {
  test('eb_auth_begin: the owner only, a nonce of at least 32 characters, valid 15 minutes', async () => {
    const { connection } = await connect([])
    expect(await failure(svc('eb_auth_begin', { p_connection: connection, p_user: world.users.s, p_state: NONCE })))
      .toHaveProperty('message', expect.stringMatching(/no bank connection/))
    expect(await failure(svc('eb_auth_begin', { p_connection: connection, p_user: world.users.w, p_state: 'short' })))
      .toHaveProperty('message', expect.stringMatching(/at least 32/))
    const begun = await svc<Record<string, string>>('eb_auth_begin', { p_connection: connection, p_user: world.users.w, p_state: NONCE })
    expect(begun).toMatchObject({ connection_id: connection, key_secret_name: 'EB_SANDBOX_KEY_B64', aspsp_name: 'Mock ASPSP', aspsp_country: 'IE' })
    const [row] = await pg<{ ok: boolean }>(
      `select auth_state = $2 and auth_state_expires_at between now() + interval '14 minutes' and now() + interval '16 minutes' as ok
       from public.bank_connections where id = $1`, [connection, NONCE])
    expect(row!.ok).toBe(true)
  })

  test('eb_claim_state: a nonce works once and never after it expired', async () => {
    const { connection } = await connect([])
    const nonce = 'a'.repeat(43)
    await svc('eb_auth_begin', { p_connection: connection, p_user: world.users.w, p_state: nonce })
    expect(await svc('eb_claim_state', { p_state: 'b'.repeat(43) })).toBe(null)
    expect(await svc('eb_claim_state', { p_state: nonce })).toMatchObject({ connection_id: connection, owner_user_id: world.users.w })
    expect(await svc('eb_claim_state', { p_state: nonce })).toBe(null)
    await svc('eb_auth_begin', { p_connection: connection, p_user: world.users.w, p_state: nonce })
    await pg(`update public.bank_connections set auth_state_expires_at = now() - interval '1 second' where id = $1`, [connection])
    expect(await svc('eb_claim_state', { p_state: nonce })).toBe(null)
  })

  test('eb_store_session: active, accounts by identification_hash, a run with the PSU details, one alert per unmapped feed', async () => {
    const { connection, run, bankAccounts } = await connect([{ hash: 'h-store-1', name: 'Current' }, { hash: 'h-store-2', name: 'Joint (A & B)' }],
      world.users.w, false)
    const [conn] = await pg<{ status: string; session_id: string; valid_until: string }>(
      `select status::text, session_id, valid_until::text from public.bank_connections where id = $1`, [connection])
    expect(conn).toMatchObject({ status: 'active', session_id: expect.stringMatching(/^session-/) })
    const [r] = await pg<{ job: string; status: string; triggered_by: string; state: Record<string, unknown> }>(
      `select job, status::text, triggered_by, state from public.sync_runs where id = $1`, [run])
    expect(r).toMatchObject({ job: 'eb-initial', status: 'running', triggered_by: world.users.w })
    expect(r!.state).toEqual({
      v: 1, psu: { ip: '192.0.2.10', user_agent: 'Mozilla/5.0 (test)' },
      accounts: [{ id: bankAccounts[0], uid: expect.any(String), hash: 'h-store-1' }, { id: bankAccounts[1], uid: expect.any(String), hash: 'h-store-2' }],
    })
    const alerts = await pg<{ kind: string; dedupe_key: string }>(
      `select kind, dedupe_key from public.alerts where dedupe_key in ($1, $2) and resolved_at is null order by dedupe_key`,
      [`unmapped:${bankAccounts[0]}`, `unmapped:${bankAccounts[1]}`])
    expect(alerts.map((a) => a.kind)).toEqual(['unmapped_bank_account', 'unmapped_bank_account'])
    const [audit] = await pg<{ actor: string }>(
      `select actor from public.audit_log where table_name = 'bank_accounts' and row_key ->> 'id' = $1 limit 1`, [bankAccounts[0]])
    expect(audit!.actor).toBe('service:eb-callback')
  })

  test('re-consent: new uids, the same rows and mappings; a feed the session no longer lists has no uid; the old run ends', async () => {
    const { connection, run, bankAccounts } = await connect([{ hash: 'h-rc-1' }, { hash: 'h-rc-2' }])
    const acct = await account()
    await asW(`select public.map_bank_account($1, $2)`, [bankAccounts[0], acct])
    const again = await svc<{ run_id: string; state: { accounts: { id: string; uid: string }[] } }>('eb_store_session', {
      p_connection: connection, p_session_id: 'session-rc-2', p_valid_until: '2027-05-01T00:00:00Z',
      p_accounts: [{ uid: 'uid-rc-new', identification_hash: 'h-rc-1', name: null, currency: 'EUR' }], p_psu: null,
    })
    expect(again.state.accounts).toEqual([{ id: bankAccounts[0], uid: 'uid-rc-new', hash: 'h-rc-1' }])
    const rows = await pg<{ id: string; uid: string | null; account_id: string | null; name: string }>(
      `select id, eb_account_uid as uid, account_id, name from public.bank_accounts where connection_id = $1 order by identification_hash`, [connection])
    expect(rows).toEqual([
      { id: bankAccounts[0], uid: 'uid-rc-new', account_id: acct, name: 'Feed 0' },
      { id: bankAccounts[1], uid: null, account_id: null, name: 'Feed 1' },
    ])
    expect(await pg(`select status::text, error_code from public.sync_runs where id = $1`, [run]))
      .toEqual([{ status: 'error', error_code: 'superseded' }])
  })

  test('eb_run_resume takes a run over once per state; a checkpoint needs the lease; a hop past 20 ends the run', async () => {
    const { run, state } = await connect([{ hash: 'h-hop' }], world.users.w, false)
    expect(await svc('eb_run_resume', { p_run: run, p_state: { ...state, v: 2 } })).toBe(null)
    const taken = await svc<{ hop: number; state: { lease: string }; connection: Record<string, string> }>(
      'eb_run_resume', { p_run: run, p_state: state })
    expect(taken.hop).toBe(0)
    expect(taken.state.lease).toMatch(/^[0-9a-f-]{36}$/)
    expect(taken.connection).toMatchObject({ session_id: expect.stringMatching(/^session-/), key_secret_name: 'EB_SANDBOX_KEY_B64' })
    expect(await svc('eb_run_resume', { p_run: run, p_state: state })).toBe(null)  // the same request again
    expect(await failure(svc('eb_run_checkpoint', { p_run: run, p_state: { ...taken.state, lease: 'other' }, p_handoff: false })))
      .toHaveProperty('message', expect.stringMatching(/not running under this lease/))
    let last = { hop: 0, status: 'running' }
    for (let i = 0; i < 21; i++) last = await svc('eb_run_checkpoint', { p_run: run, p_state: taken.state, p_handoff: true })
    expect(last).toEqual({ hop: 21, status: 'error' })
    expect(await pg(`select status::text, error_code, finished_at is not null as done from public.sync_runs where id = $1`, [run]))
      .toEqual([{ status: 'error', error_code: 'too_many_hops', done: true }])
    expect(await pg(`select state ? 'psu' as psu from public.sync_runs where id = $1`, [run])).toEqual([{ psu: false }])
  })

  test('eb_run_finish: ok records success and drops the PSU details; a session error asks for re-consent', async () => {
    const a = await connect([{ hash: 'h-fin-1' }])
    expect(await svc('eb_run_finish', { p_run: a.run, p_lease: a.lease, p_status: 'ok', p_error_code: null, p_needs_reconsent: false }))
      .toMatchObject({ status: 'ok' })
    expect(await pg(`select c.last_success_at is not null as ok, c.status::text, r.state ? 'psu' as psu
                     from public.bank_connections c join public.sync_runs r on r.connection_id = c.id where r.id = $1`, [a.run]))
      .toEqual([{ ok: true, status: 'active', psu: false }])
    expect(await failure(svc('eb_run_finish', { p_run: a.run, p_lease: a.lease, p_status: 'ok', p_error_code: null, p_needs_reconsent: false })))
      .toHaveProperty('message', expect.stringMatching(/not running/))

    const b = await connect([{ hash: 'h-fin-2' }])
    await svc('eb_run_finish', { p_run: b.run, p_lease: b.lease, p_status: 'error', p_error_code: 'EXPIRED_SESSION', p_needs_reconsent: true })
    expect(await pg(`select status::text, last_error_code from public.bank_connections where id = $1`, [b.connection]))
      .toEqual([{ status: 'needs_reconsent', last_error_code: 'EXPIRED_SESSION' }])
    expect(await pg(`select kind from public.alerts where dedupe_key = $1 and resolved_at is null`, [`reconsent:${b.connection}`]))
      .toEqual([{ kind: 'needs_reconsent' }])
  })

  test('eb_store_balance keeps the balance and its type on the bank account', async () => {
    const { run, lease, bankAccounts } = await connect([{ hash: 'h-bal' }])
    await svc('eb_store_balance', { p_run: run, p_lease: lease, p_bank_account: bankAccounts[0], p_amount: 304590, p_type: 'CLBD', p_date: '2026-10-21' })
    expect(await pg(`select balance_amount::int, balance_type, balance_date::text, balance_fetched_at is not null as fetched
                     from public.bank_accounts where id = $1`, [bankAccounts[0]]))
      .toEqual([{ balance_amount: 304590, balance_type: 'CLBD', balance_date: '2026-10-21', fetched: true }])
  })
})

describe('rows of an unmapped bank account', () => {
  test('wait in bank_rows once per key, then go through import_rows() when the owner maps the account', async () => {
    const h = 'h-unmapped'
    const { connection, run, lease, bankAccounts } = await connect([{ hash: h, name: 'Current' }])
    const ba = bankAccounts[0]!
    const page = [
      booked(h, 'e-1', '2026-10-20', -2310, 'GROCER ONE DUBLIN', { transaction_date: '2026-10-19' }),
      booked(h, 'e-2', '2026-10-17', 250000, 'EXAMPLE EMPLOYER LTD'),
      booked(h, 'e-2', '2026-10-17', 250000, 'EXAMPLE EMPLOYER LTD'),  // the same row twice in a page
    ]
    const tail = [pending('2026-10-21', -450, 'CAFE LUNA'), pending('2026-10-21', -450, 'CAFE LUNA')]
    expect(await svc('eb_import_rows', { p_run: run, p_lease: lease, p_bank_account: ba, p_rows: page, p_today: TODAY }))
      .toMatchObject({ mapped: false, rows: 3, held: 2, duplicate: 1 })
    expect(await svc('eb_import_rows', { p_run: run, p_lease: lease, p_bank_account: ba, p_rows: tail, p_today: TODAY }))
      .toMatchObject({ mapped: false, held: 2 })
    // the same pages again (a retried page, or the next sync while still unmapped) add nothing
    expect(await svc('eb_import_rows', { p_run: run, p_lease: lease, p_bank_account: ba, p_rows: page, p_today: TODAY })).toMatchObject({ held: 0 })
    expect(await svc('eb_import_rows', { p_run: run, p_lease: lease, p_bank_account: ba, p_rows: tail, p_today: TODAY })).toMatchObject({ held: 0 })
    expect(await pg(`select rows_held from public.sync_runs where id = $1`, [run])).toEqual([{ rows_held: 4 }])
    const held = await pg<{ bank_status: string; held_reason: string; key: string }>(
      `select bank_status::text, held_reason, payload ->> 'key' as key from public.bank_rows where bank_account_id = $1 order by key`, [ba])
    expect(held.map((r) => r.key)).toEqual([`eb:${h}:e-1`, `eb:${h}:e-2`,
      expect.stringMatching(/^pending:2026-10-21:-450:[0-9a-f]{32}:1$/), expect.stringMatching(/^pending:2026-10-21:-450:[0-9a-f]{32}:2$/)])
    expect(new Set(held.map((r) => r.held_reason))).toEqual(new Set(['unmapped']))
    expect(await pg(`select last_booked_date::text from public.bank_accounts where id = $1`, [ba])).toEqual([{ last_booked_date: '2026-10-20' }])

    // the owner sees their bank account and the summary the mapping screen offers
    await svc('eb_store_balance', { p_run: run, p_lease: lease, p_bank_account: ba, p_amount: 300000, p_type: 'CLBD', p_date: '2026-10-21' })
    const [{ s }] = await asW<{ s: Record<string, unknown> }>(`select public.bank_account_summary($1) as s`, [ba])
    expect(s).toMatchObject({ held_rows: 4, booked_rows: 2, booked_sum: 247690, pending_sum: -900, earliest: '2026-10-17',
      latest: '2026-10-21', balance_amount: 300000, balance_type: 'CLBD', opening_balance: 52310, opened_on: '2026-10-17' })

    const acct = await account({ opened: '2026-10-17' })
    const [{ r }] = await asW<{ r: Record<string, unknown> }>(`select public.map_bank_account($1, $2) as r`, [ba, acct])
    expect(r).toMatchObject({ bank_account_id: ba, account_id: acct, applied: 4, remaining: 0, new: 4, pending: 2, held: 0 })
    expect(await pg(`select count(*)::int as n from public.bank_rows where bank_account_id = $1`, [ba])).toEqual([{ n: 0 }])
    const txns = await rowsOf(acct)
    expect(txns.map((t) => [t.bank_date, t.amount, t.bank_status, t.bank_reference, t.import_source])).toEqual([
      ['2026-10-17', 250000, 'booked', `eb:${h}:e-2`, 'enable_banking'],
      ['2026-10-20', -2310, 'booked', `eb:${h}:e-1`, 'enable_banking'],
      ['2026-10-21', -450, 'pending', null, 'enable_banking'],
      ['2026-10-21', -450, 'pending', null, 'enable_banking'],
    ])
    expect(txns[1]!.raw).toEqual({ entry_reference: 'e-1', status: 'BOOK' })
    expect(txns[2]!.pending_key).toMatch(new RegExp(`^p:${acct}:2026-10-21:-450:Cafe Luna:[12]$`))
    expect(await pg(`select count(*)::int as n from public.alerts where dedupe_key = $1 and resolved_at is null`, [`unmapped:${ba}`]))
      .toEqual([{ n: 0 }])
    // audited as the owner
    expect(await pg(`select distinct actor from public.audit_log where table_name = 'transactions' and row_key ->> 'id' = $1`, [txns[0]!.id]))
      .toEqual([{ actor: `user:${world.users.w}` }])

    // now mapped: a re-run of the same pages changes nothing
    const before = await pg(`select id, version, updated_at::text from public.transactions where account_id = $1 order by id`, [acct])
    for (const rows of [page, tail]) {
      expect(await svc('eb_import_rows', { p_run: run, p_lease: lease, p_bank_account: ba, p_rows: rows, p_today: TODAY }))
        .toMatchObject({ mapped: true, new: 0, matched: 0, held: 0 })
    }
    expect(await pg(`select id, version, updated_at::text from public.transactions where account_id = $1 order by id`, [acct])).toEqual(before)
    expect(await asW(`select public.apply_held_rows($1) as r`, [connection])).toEqual([{ r: { accounts: [], remaining: 0 } }])
  })

  test('mapping is the owner\'s, to an account of theirs in the same currency, one feed per account', async () => {
    const { bankAccounts } = await connect([{ hash: 'h-map-1' }, { hash: 'h-map-2' }, { hash: 'h-map-usd', currency: 'USD' }])
    const [ba1, ba2, baUsd] = bankAccounts as [string, string, string]
    const mine = await account()
    expect(await failure(asUser(db, world.users.s, (tx) => tx.query(`select public.map_bank_account($1, $2)`, [ba1, S.current]))))
      .toHaveProperty('message', expect.stringMatching(/no bank account/))
    expect(await failure(asW(`select public.map_bank_account($1, $2)`, [ba1, S.current])))
      .toHaveProperty('message', expect.stringMatching(/no account .* in your budgets/))
    expect(await failure(asW(`select public.map_bank_account($1, $2)`, [baUsd, mine])))
      .toHaveProperty('message', expect.stringMatching(/the bank account is in USD/))
    await asW(`select public.map_bank_account($1, $2)`, [ba1, mine])
    expect(await failure(asW(`select public.map_bank_account($1, $2)`, [ba2, mine])))
      .toHaveProperty('message', expect.stringMatching(/another bank account is already linked/))
    expect(await failure(asW(`select public.map_bank_account($1, $2)`, [ba1, await account()])))
      .toHaveProperty('message', expect.stringMatching(/already linked to another account/))
    // the Household account: Alice's connection, a budget she belongs to (AGENTS.md decision 2)
    await asW(`select public.map_bank_account($1, $2)`, [ba2, await account({ budget: world.budgets.H })])
    // Claude never maps, and nobody calls the service steps but the service role
    await expect(asClaude(db, 'claude_m1', (tx) => tx.query(`select public.map_bank_account($1, $2)`, [ba2, mine])))
      .rejects.toThrow(/permission denied/)
    await expect(asW(`select public.eb_claim_state($1)`, [NONCE])).rejects.toThrow(/permission denied/)
  })

  test('apply_held_rows takes the rest in chunks, booked rows oldest first, pending rows with the last ones', async () => {
    const h = 'h-chunks'
    const { connection, run, lease, bankAccounts } = await connect([{ hash: h }])
    const ba = bankAccounts[0]!
    const rows: Row[] = [
      pending('2026-10-21', -1000, 'SHOP X'),
      ...Array.from({ length: 5 }, (_, i) => booked(h, `c-${i}`, `2026-10-0${i + 1}`, -100 * (i + 1), `SHOP ${i}`)),
    ]
    await svc('eb_import_rows', { p_run: run, p_lease: lease, p_bank_account: ba, p_rows: rows, p_today: TODAY })
    const acct = await account()
    await pg(`update public.bank_accounts set account_id = $2 where id = $1`, [ba, acct])  // linked outside the writer
    const first = await asW<{ r: { accounts: Record<string, unknown>[]; remaining: number } }>(`select public.apply_held_rows($1, 2) as r`, [connection])
    expect(first[0]!.r).toMatchObject({ remaining: 4, accounts: [{ bank_account_id: ba, applied: 2, new: 2 }] })
    expect((await rowsOf(acct)).map((t) => t.bank_date)).toEqual(['2026-10-01', '2026-10-02'])
    // the last three booked rows and the pending one in one call: a call may pass the limit by the pending rows
    const second = await asW<{ r: { accounts: Record<string, unknown>[]; remaining: number } }>(`select public.apply_held_rows($1, 3) as r`, [connection])
    expect(second[0]!.r).toMatchObject({ remaining: 0, accounts: [{ bank_account_id: ba, applied: 4, new: 4, pending: 1 }] })
    expect((await rowsOf(acct)).map((t) => t.bank_status)).toEqual(['booked', 'booked', 'booked', 'booked', 'booked', 'pending'])
    expect(await asW(`select public.apply_held_rows($1, 3) as r`, [connection])).toEqual([{ r: { accounts: [], remaining: 0 } }])
    expect(await failure(asUser(db, world.users.s, (tx) => tx.query(`select public.apply_held_rows($1)`, [connection]))))
      .toHaveProperty('message', expect.stringMatching(/no bank connection/))
  })

  test('rows that cannot import yet leave the link in place and wait', async () => {
    const { run, lease, bankAccounts } = await connect([{ hash: 'h-usd', currency: 'USD' }])
    // a USD row dated before the oldest USD rate: import_rows() refuses to price it
    await svc('eb_import_rows', { p_run: run, p_lease: lease, p_bank_account: bankAccounts[0], p_today: TODAY,
      p_rows: [{ ...booked('h-usd', 'u-1', '2026-01-05', -1000, 'NY DINER'), currency: 'USD' }] })
    const usd = await account({ currency: 'USD', opened: '2026-01-01' })
    const [{ r }] = await asW<{ r: Record<string, unknown> }>(`select public.map_bank_account($1, $2) as r`, [bankAccounts[0], usd])
    expect(r).toMatchObject({ account_id: usd, applied: 0, remaining: 1, error: expect.stringMatching(/no USD rate/) })
    expect(await pg(`select account_id from public.bank_accounts where id = $1`, [bankAccounts[0]])).toEqual([{ account_id: usd }])
  })

  test('a later fetch\'s pending rows replace the held ones, so a pending row that has booked since waits once', async () => {
    const h = 'h-repl'
    const c = await connect([{ hash: h }])
    const ba = c.bankAccounts[0]!
    const call = (rows: Row[], replace: boolean) => svc<Record<string, unknown>>('eb_import_rows',
      { p_run: c.run, p_lease: c.lease, p_bank_account: ba, p_rows: rows, p_today: TODAY, p_replace_pending: replace })
    await call([pending('2026-10-20', -1200, 'CAFE LUNA'), pending('2026-10-20', -800, 'BAKERY')], true)
    // the next fetch, still unmapped: the coffee has booked, the bakery is gone, the newsagent is new
    await call([booked(h, 'rp-1', '2026-10-21', -1200, 'CAFE LUNA', { transaction_date: '2026-10-20' })], false)
    expect(await call([pending('2026-10-21', -300, 'NEWSAGENT')], true)).toMatchObject({ held: 1 })
    expect(await pg(`select bank_status::text, amount::int from public.bank_rows where bank_account_id = $1 order by amount`, [ba]))
      .toEqual([{ bank_status: 'booked', amount: -1200 }, { bank_status: 'pending', amount: -300 }])
    // a fetch with no pending rows at all clears them
    expect(await call([], true)).toMatchObject({ rows: 0 })
    const acct = await account()
    const [{ r }] = await asW<{ r: Record<string, unknown> }>(`select public.map_bank_account($1, $2) as r`, [ba, acct])
    expect(r).toMatchObject({ applied: 1, new: 1, remaining: 0 })
    expect((await rowsOf(acct)).map((t) => [t.amount, t.bank_status])).toEqual([[-1200, 'booked']])
  })

  test('an account\'s pending rows are never split across calls, so identical ones both arrive', async () => {
    const h = 'h-split'
    const c = await connect([{ hash: h }])
    const ba = c.bankAccounts[0]!
    await svc('eb_import_rows', { p_run: c.run, p_lease: c.lease, p_bank_account: ba, p_today: TODAY,
      p_rows: [booked(h, 's-1', '2026-10-01', -500, 'SHOP')] })
    await svc('eb_import_rows', { p_run: c.run, p_lease: c.lease, p_bank_account: ba, p_today: TODAY, p_replace_pending: true,
      p_rows: [pending('2026-10-21', -450, 'CAFE LUNA'), pending('2026-10-21', -450, 'CAFE LUNA')] })
    const acct = await account()
    await pg(`update public.bank_accounts set account_id = $2 where id = $1`, [ba, acct])
    const [{ r }] = await asW<{ r: Record<string, unknown> }>(`select public.apply_held_rows($1, 2) as r`, [c.connection])
    expect(r).toMatchObject({ remaining: 0, accounts: [{ bank_account_id: ba, applied: 3, new: 3, pending: 2 }] })
    expect((await rowsOf(acct)).filter((t) => t.bank_status === 'pending')).toHaveLength(2)
  })

  test('the opening balance subtracts only the rows up to the balance\'s own date', async () => {
    const h = 'h-open'
    const c = await connect([{ hash: h }])
    const ba = c.bankAccounts[0]!
    await svc('eb_import_rows', { p_run: c.run, p_lease: c.lease, p_bank_account: ba, p_today: TODAY,
      p_rows: [booked(h, 'o-1', '2026-10-20', 10000, 'EXAMPLE EMPLOYER LTD'), booked(h, 'o-2', '2026-10-22', -4000, 'GROCER ONE')] })
    await svc('eb_import_rows', { p_run: c.run, p_lease: c.lease, p_bank_account: ba, p_today: TODAY, p_replace_pending: true,
      p_rows: [pending('2026-10-22', -500, 'CAFE LUNA')] })
    const summary = async () => (await asW<{ s: Record<string, unknown> }>(`select public.bank_account_summary($1) as s`, [ba]))[0]!.s
    // a closing booked balance of the 21st: the 22nd's row is not in it yet
    await svc('eb_store_balance', { p_run: c.run, p_lease: c.lease, p_bank_account: ba, p_amount: 50000, p_type: 'CLBD', p_date: '2026-10-21' })
    expect(await summary()).toMatchObject({ booked_sum: 6000, opening_balance: 40000, opened_on: '2026-10-20' })
    // an interim available balance of the 22nd has every row in it, the pending one too
    await svc('eb_store_balance', { p_run: c.run, p_lease: c.lease, p_bank_account: ba, p_amount: 45500, p_type: 'ITAV', p_date: '2026-10-22' })
    expect(await summary()).toMatchObject({ opening_balance: 40000 })
  })

  test('a page the linked account cannot take yet waits with the reason, and the run goes on', async () => {
    const h = 'h-refused'
    const c = await connect([{ hash: h, currency: 'USD' }])
    const ba = c.bankAccounts[0]!
    const usd = await account({ currency: 'USD', opened: '2026-01-01' })
    await asW(`select public.map_bank_account($1, $2)`, [ba, usd])
    const page = [{ ...booked(h, 'rf-1', '2026-01-05', -1000, 'NY DINER'), currency: 'USD' }]
    const call = () => svc('eb_import_rows', { p_run: c.run, p_lease: c.lease, p_bank_account: ba, p_rows: page, p_today: TODAY })
    expect(await call()).toMatchObject({ mapped: true, new: 0, held: 1, error: expect.stringMatching(/no USD rate/) })
    expect(await call()).toMatchObject({ mapped: true, held: 0, duplicate: 1 })
    expect(await pg(`select status::text, rows_held from public.sync_runs where id = $1`, [c.run])).toEqual([{ status: 'running', rows_held: 1 }])
    expect(await pg(`select count(*)::int as n from public.import_batches where account_id = $1`, [usd])).toEqual([{ n: 0 }])
    // once the rate is there, apply_held_rows() brings it in
    await pg(`insert into public.fx_rates (currency, date, rate_micro) values ('USD', '2026-01-04', 1090000)`)
    try {
      const [{ r }] = await asW<{ r: Record<string, unknown> }>(`select public.apply_held_rows($1) as r`, [c.connection])
      expect(r).toMatchObject({ remaining: 0, accounts: [{ bank_account_id: ba, applied: 1, new: 1 }] })
      expect((await rowsOf(usd)).map((t) => t.amount)).toEqual([-1000])
    } finally {
      await pg(`delete from public.fx_rates where currency = 'USD' and date = '2026-01-04'`)
    }
  })
})

describe('the run\'s lease and the PSU details', () => {
  test('the worker\'s writes need the run\'s current lease; an invocation that lost the run cannot write or end it', async () => {
    const c = await connect([{ hash: 'h-lease' }])
    const ba = c.bankAccounts[0]!
    const row = booked('h-lease', 'l-1', '2026-10-20', -100, 'SHOP')
    for (const lease of [null, 'other']) {
      expect(await failure(svc('eb_import_rows', { p_run: c.run, p_lease: lease, p_bank_account: ba, p_rows: [row], p_today: TODAY })))
        .toHaveProperty('message', expect.stringMatching(/not running under this lease/))
    }
    // a handoff: the next invocation takes the run over with a new lease
    const [{ state }] = await pg<{ state: unknown }>(`select state from public.sync_runs where id = $1`, [c.run])
    const next = await svc<{ state: { lease: string } }>('eb_run_resume', { p_run: c.run, p_state: state })
    expect(next.state.lease).not.toBe(c.lease)
    for (const [name, args] of [
      ['eb_store_balance', { p_bank_account: ba, p_amount: 1, p_type: 'CLBD', p_date: TODAY }],
      ['eb_import_rows', { p_bank_account: ba, p_rows: [row], p_today: TODAY }],
      ['eb_run_finish', { p_status: 'error', p_error_code: 'handoff_failed', p_needs_reconsent: false }],
    ] as const) {
      expect(await failure(svc(name, { p_run: c.run, p_lease: c.lease, ...args })))
        .toHaveProperty('message', expect.stringMatching(/not running under this lease/))
    }
    expect(await svc('eb_import_rows', { p_run: c.run, p_lease: next.state.lease, p_bank_account: ba, p_rows: [row], p_today: TODAY }))
      .toMatchObject({ held: 1 })
    expect(await pg(`select status::text from public.sync_runs where id = $1`, [c.run])).toEqual([{ status: 'running' }])
  })

  test('the PSU details leave the state whenever a run stops: partial, error, superseded', async () => {
    const a = await connect([{ hash: 'h-psu-1' }])
    await svc('eb_run_finish', { p_run: a.run, p_lease: a.lease, p_status: 'partial', p_error_code: 'RATE_LIMIT', p_needs_reconsent: false })
    const b = await connect([{ hash: 'h-psu-2' }])
    await svc('eb_run_finish', { p_run: b.run, p_lease: b.lease, p_status: 'error', p_error_code: 'unexpected', p_needs_reconsent: false })
    const c = await connect([{ hash: 'h-psu-3' }])
    const again = await svc<{ run_id: string }>('eb_store_session', {
      p_connection: c.connection, p_session_id: 'session-psu-3', p_valid_until: '2027-05-01T00:00:00Z',
      p_accounts: [{ uid: 'uid-psu-3', identification_hash: 'h-psu-3', currency: 'EUR' }], p_psu: { ip: '192.0.2.12', user_agent: 'Mozilla/5.0 (test)' },
    })
    expect(await pg(`select status::text, error_code, state ? 'psu' as psu from public.sync_runs where id in ($1, $2, $3) order by status, error_code`,
      [a.run, b.run, c.run])).toEqual([
      { status: 'error', error_code: 'superseded', psu: false },
      { status: 'error', error_code: 'unexpected', psu: false },
      { status: 'partial', error_code: 'RATE_LIMIT', psu: false },
    ])
    // the new run has them while it runs
    expect(await pg(`select state ? 'psu' as psu from public.sync_runs where id = $1`, [again.run_id])).toEqual([{ psu: true }])
  })
})

describe('import_rows() with Enable Banking rows', () => {
  async function mapped(hash: string) {
    const c = await connect([{ hash }])
    const acct = await account({ opened: '2026-06-01' })
    await asW(`select public.map_bank_account($1, $2)`, [c.bankAccounts[0], acct])
    const page = (rows: Row[]) => svc<Record<string, number | boolean>>('eb_import_rows',
      { p_run: c.run, p_lease: c.lease, p_bank_account: c.bankAccounts[0], p_rows: rows, p_today: TODAY })
    return { ...c, acct, page }
  }

  test('a booked row needs an eb: reference and a pending row none', async () => {
    const { page, acct } = await mapped('h-valid')
    expect(await failure(page([{ ...booked('h-valid', 'x', '2026-10-01', -100, 'A'), bank_reference: 'x' }])))
      .toHaveProperty('message', expect.stringMatching(/not a normalised bank row/))
    expect(await failure(page([{ ...pending('2026-10-01', -100, 'A'), bank_reference: 'eb:h-valid:x' }])))
      .toHaveProperty('message', expect.stringMatching(/not a normalised bank row/))
    // import_rows() itself refuses them in an enable_banking batch, whoever calls it
    const [{ id: batch }] = await pg<{ id: string }>(
      `insert into public.import_batches (budget_id, account_id, source) values ($1, $2, 'enable_banking') returning id`, [W.budget, acct])
    expect(await failure(asW(`select public.import_rows($1, $2::jsonb, true)`,
      [batch, JSON.stringify([{ date: '2026-10-01', amount: -100, status: 'booked', bank_reference: 'csv-like' }])])))
      .toHaveProperty('message', expect.stringMatching(/needs an eb: reference when booked/))
  })

  test('a replayed fetch imports once: the same pages again change nothing', async () => {
    const h = 'h-replay'
    const { page, acct } = await mapped(h)
    const p1 = [booked(h, 'r-1', '2026-10-20', -2310, 'GROCER ONE DUBLIN'), booked(h, 'r-2', '2026-10-15', -1200, 'STREAMFLIX')]
    const p2 = [booked(h, 'r-2', '2026-10-15', -1200, 'STREAMFLIX', { raw: { transaction_id: 'changed' } }),
                booked(h, '2026-09-30:-200:1', '2026-09-30', -200, 'ATM FEE'), booked(h, '2026-09-30:-200:2', '2026-09-30', -200, 'ATM FEE')]
    expect(await page(p1)).toMatchObject({ mapped: true, new: 2 })
    expect(await page(p2)).toMatchObject({ new: 2, duplicate: 1 })
    const before = await pg(`select id, version, updated_at::text, source_ref::text from public.transactions where account_id = $1 order by id`, [acct])
    expect(before).toHaveLength(4)
    for (const p of [p1, p2]) expect(await page(p)).toMatchObject({ new: 0, matched: 0, held: 0, duplicate: p.length })
    expect(await pg(`select id, version, updated_at::text, source_ref::text from public.transactions where account_id = $1 order by id`, [acct]))
      .toEqual(before)
  })

  test('a pending row later booked converts in place and keeps what the person set', async () => {
    const h = 'h-convert'
    const { page, acct } = await mapped(h)
    await page([pending('2026-10-21', -450, 'CAFE LUNA')])
    const [p] = await rowsOf(acct)
    expect(p).toMatchObject({ bank_status: 'pending', cleared: 'uncleared', bank_reference: null })
    await asW(`select public.set_category($1, $2)`, [p!.id, W.fun])
    expect(await page([booked(h, 'r-5', '2026-10-22', -450, 'CAFE LUNA', { transaction_date: '2026-10-21' })]))
      .toMatchObject({ new: 0, matched: 1 })
    const [b] = await rowsOf(acct)
    expect(b).toMatchObject({ id: p!.id, bank_status: 'booked', bank_reference: `eb:${h}:r-5`, pending_key: null, cleared: 'cleared',
                              bank_date: '2026-10-22', date: '2026-10-22', category_id: W.fun, raw: { entry_reference: 'r-5', status: 'BOOK' } })
    // a fetch that still lists it as pending does not bring the pending row back
    expect(await page([pending('2026-10-21', -450, 'CAFE LUNA')])).toMatchObject({ new: 0, duplicate: 1 })
    expect(await rowsOf(acct)).toHaveLength(1)
  })

  test('±3% when the booked row shows another original currency; exact otherwise', async () => {
    const h = 'h-fx'
    const { page, acct } = await mapped(h)
    await page([pending('2026-10-20', -3000, 'LONDON BOOKSHOP'), pending('2026-10-20', -5000, 'PARIS HOTEL')])
    const ids = Object.fromEntries((await rowsOf(acct)).map((t) => [t.amount, t.id]))
    expect(await page([
      booked(h, 'fx-1', '2026-10-22', -3040, 'LONDON BOOKSHOP', { transaction_date: '2026-10-20', original_currency: 'GBP' }),
      booked(h, 'fx-2', '2026-10-22', -5100, 'PARIS HOTEL', { transaction_date: '2026-10-20' }),  // 2% off, but no original currency
    ])).toMatchObject({ matched: 1, new: 1 })
    const rows = await rowsOf(acct)
    expect(rows.find((t) => t.id === ids[-3000])).toMatchObject({ amount: -3040, bank_status: 'booked', bank_reference: `eb:${h}:fx-1` })
    expect(rows.find((t) => t.id === ids[-5000])).toMatchObject({ amount: -5000, bank_status: 'pending' })
    expect(rows.filter((t) => t.amount === -5100)).toHaveLength(1)
  })

  test('±3% takes the nearest amount and never re-prices a reconciled row', async () => {
    const h = 'h-fx-near'
    const { page, acct } = await mapped(h)
    await page([pending('2026-10-20', -3000, 'LONDON BOOKSHOP'), pending('2026-10-20', -3050, 'LONDON BOOKSHOP')])
    const ids = Object.fromEntries((await rowsOf(acct)).map((t) => [t.amount, t.id]))
    expect(await page([booked(h, 'fn-1', '2026-10-22', -3040, 'LONDON BOOKSHOP', { transaction_date: '2026-10-20', original_currency: 'GBP' })]))
      .toMatchObject({ matched: 1, new: 0 })
    let rows = await rowsOf(acct)
    expect(rows.find((t) => t.id === ids[-3050])).toMatchObject({ amount: -3040, bank_status: 'booked' })
    expect(rows.find((t) => t.id === ids[-3000])).toMatchObject({ amount: -3000, bank_status: 'pending' })

    await page([pending('2026-10-21', -2000, 'EDINBURGH CAFE')])
    const reconciled = (await rowsOf(acct)).find((t) => t.amount === -2000)!
    await pg(`update public.transactions set cleared = 'reconciled' where id = $1`, [reconciled.id])
    expect(await page([booked(h, 'fn-2', '2026-10-22', -2030, 'EDINBURGH CAFE', { transaction_date: '2026-10-21', original_currency: 'GBP' })]))
      .toMatchObject({ matched: 0, new: 1 })
    rows = await rowsOf(acct)
    expect(rows.find((t) => t.id === reconciled.id)).toMatchObject({ amount: -2000, cleared: 'reconciled', bank_status: 'pending' })
  })

  test('a booked bank row claims a migrated or CSV row instead of duplicating it', async () => {
    const h = 'h-claim'
    const { page, acct } = await mapped(h)
    await asW(`select public.import_rows(gen_random_uuid(), $1::jsonb, true)`, [JSON.stringify({
      account_id: acct, today: TODAY, rows: [{ line: 2, date: '2026-10-05', amount: -999, payee_raw: 'Book Shop', status: 'booked' }] })])
    const [csv] = await rowsOf(acct)
    expect(await page([booked(h, 'cl-1', '2026-10-06', -999, 'BOOK SHOP')])).toMatchObject({ matched: 1, new: 0 })
    expect(await rowsOf(acct)).toEqual([expect.objectContaining({ id: csv!.id, bank_reference: `eb:${h}:cl-1`, import_source: 'csv' })])
  })

  test('a booked bank row claims the row a schedule entered, as it claims a manual one (2026-10-23)', async () => {
    const h = 'h-scheduled'
    const { page, acct } = await mapped(h)
    const [{ id: sched }] = await pg<{ id: string }>(
      `insert into public.scheduled_transactions (budget_id, account_id, payee_id, category_id, amount, memo, frequency, next_date,
                                                  day_of_month)
       values ($1, $2, $3, $4, -110000, 'Flat 2', 'monthly', '2026-10-01', 1) returning id`, [W.budget, acct, W.payee, W.rent])
    await pg(`select private.run_scheduled('2026-10-01')`)
    const [entered] = await rowsOf(acct)
    expect(entered).toMatchObject({ import_source: 'scheduled', bank_reference: null, date: '2026-10-01', cleared: 'uncleared' })
    // the bank books it a day later: claimed, not inserted next to it
    expect(await page([booked(h, 'sc-1', '2026-10-02', -110000, 'LANDLORD LTD')])).toMatchObject({ matched: 1, new: 0 })
    const rows = await rowsOf(acct)
    expect(rows).toEqual([expect.objectContaining({ id: entered!.id, bank_reference: `eb:${h}:sc-1`, bank_status: 'booked',
                                                    bank_date: '2026-10-02', cleared: 'cleared', category_id: W.rent,
                                                    import_source: 'scheduled' })])
    expect(await pg(`select memo, approved, payee_id, source_ref ->> 'scheduled_id' as sched from public.transactions where id = $1`,
      [entered!.id])).toEqual([{ memo: 'Flat 2', approved: true, payee_id: W.payee, sched }])
    await pg(`delete from public.scheduled_transactions where id = $1`, [sched])
    // since 2026-10-26 a row the app wrote has 7 days: three days before the bank's row is claimed,
    // eight days is outside, so the bank's row is new (bank-sync.md §4 "Rows the app wrote meet the bank's")
    await pg(`insert into public.scheduled_transactions (budget_id, account_id, payee_id, amount, frequency, next_date)
              values ($1, $2, $3, -4000, 'once', '2026-10-10')`, [W.budget, acct, W.payee])
    await pg(`select private.run_scheduled('2026-10-10')`)
    expect(await page([booked(h, 'sc-2', '2026-10-13', -4000, 'SHOP 123')])).toMatchObject({ matched: 1, new: 0 })
    await pg(`insert into public.scheduled_transactions (budget_id, account_id, payee_id, amount, frequency, next_date)
              values ($1, $2, $3, -4100, 'once', '2026-10-05')`, [W.budget, acct, W.payee])
    await pg(`select private.run_scheduled('2026-10-05')`)
    expect(await page([booked(h, 'sc-3', '2026-10-13', -4100, 'SHOP 124')])).toMatchObject({ matched: 0, new: 1 })
  })
})
