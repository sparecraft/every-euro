// Migrated history and held rows (docs/bank-sync.md §4 "Migrated history and held rows", §12;
// data-model.md §4): steps 2 and 3 claim a split by its total, the ±1-day window for step 3,
// rows of amount 0 skipped, retry_held_rows() after a rule change, and the review list's
// resolve_held_row(): already in the budget, or import as new. Accounts open on the cutover date
// like the migrated ones; their history is inserted as the YNAB load writes it. Every row here
// is invented.
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { asClaude, asUser, freshDb, rpcAsService } from './harness'
import { seedWorld, type BudgetIds, type World } from './seed'

let db: PGlite
let world: World
let W: BudgetIds
let H: BudgetIds
beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
  W = world.budgets.W
  H = world.budgets.H
})

const TODAY = '2026-10-22'
const CUTOVER = '2026-10-22'
const pg = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows
const svc = <T = unknown>(name: string, args: Record<string, unknown>) => rpcAsService<T>(db, name, args)
const asW = <T>(sql: string, params: unknown[] = []) =>
  asUser(db, world.users.w, async (tx) => (await tx.query<T>(sql, params)).rows)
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
/** A fresh account of `budget` opened on `opened` (the cutover by default), linked to a new feed of
 * w's connection; `page` sends one page of the run through eb_import_rows like the worker. */
async function feed(opts: { budget?: BudgetIds; opened?: string; balance?: number } = {}) {
  nConn += 1
  const hash = `h-held-${nConn}`
  const [{ id: connection }] = await pg<{ id: string }>(
    `insert into public.bank_connections (owner_user_id, eb_application_id, key_secret_name, aspsp_name)
     values ($1, gen_random_uuid(), 'EB_SANDBOX_KEY_B64', 'Mock ASPSP') returning id`, [world.users.w])
  const stored = await svc<{ run_id: string; state: { accounts: { id: string }[] } }>('eb_store_session', {
    p_connection: connection, p_session_id: `session-held-${nConn}`, p_valid_until: '2027-04-20T00:00:00Z',
    p_accounts: [{ uid: `uid-held-${nConn}`, identification_hash: hash, name: 'Current', iban_masked: 'IE00…0001', currency: 'EUR' }],
    p_psu: { ip: '192.0.2.10', user_agent: 'Mozilla/5.0 (test)' },
  })
  const lease = (await svc<{ state: { lease: string } }>('eb_run_resume', { p_run: stored.run_id, p_state: stored.state })).state.lease
  const bankAccount = stored.state.accounts[0]!.id
  const [{ id: acct }] = await asW<{ id: string }>(`select public.open_account($1, $2, 'checking', true, $3, $4) as id`,
    [(opts.budget ?? W).budget, `Held ${nConn}`, opts.opened ?? CUTOVER, opts.balance ?? 0])
  await asW(`select public.map_bank_account($1, $2)`, [bankAccount, acct])
  const page = (rows: Row[]) => svc<Record<string, number | boolean>>('eb_import_rows',
    { p_run: stored.run_id, p_lease: lease, p_bank_account: bankAccount, p_rows: rows, p_today: TODAY })
  return { hash, acct, budget: opts.budget ?? W, page }
}

let nYnab = 0
/** A row as the YNAB load writes it: import_source ynab, its own id, cleared and approved; a split
 * gets its lines in the same transaction (the line-sum check is deferred). */
async function migrated(b: BudgetIds, acct: string, date: string, amount: number,
                        opts: { lines?: { amount: number; category: string | null }[]; cleared?: string; kind?: string;
                                category?: string | null } = {}) {
  nYnab += 1
  return db.transaction(async (tx) => {
    const { rows: [{ id }] } = await tx.query<{ id: string }>(
      `insert into public.transactions (budget_id, account_id, date, amount, category_id, is_split, cleared, approved, kind,
                                        import_source, source_id, memo)
       values ($1, $2, $3, $4, $5, $6, $7::public.cleared_state, true, $8::public.transaction_kind, 'ynab', $9, 'from YNAB')
       returning id`,
      [b.budget, acct, date, amount, opts.lines ? null : opts.category === undefined ? b.fun : opts.category, !!opts.lines,
       opts.cleared ?? 'cleared', opts.kind ?? 'normal', `ynab:held-${nYnab}`])
    for (const [i, l] of (opts.lines ?? []).entries()) {
      await tx.query(`insert into public.transaction_lines (transaction_id, budget_id, amount, amount_budget, category_id, sort_order)
                      values ($1, $2, $3, $3, $4, $5)`, [id, b.budget, l.amount, l.category, i])
    }
    return id
  })
}

interface Txn {
  id: string
  date: string
  bank_date: string | null
  amount: number
  is_split: boolean
  category_id: string | null
  cleared: string
  approved: boolean
  bank_status: string | null
  bank_reference: string | null
  import_source: string
  memo: string | null
}
const rowsOf = (acct: string) => pg<Txn>(
  `select id, date::text, bank_date::text, amount::int, is_split, category_id, cleared::text, approved, bank_status::text,
          bank_reference, import_source::text, memo
   from public.transactions where account_id = $1 and kind = 'normal' and deleted_at is null order by date, amount, id`, [acct])
const linesOf = (txn: string) => pg<{ amount: number; category_id: string | null }>(
  `select amount::int, category_id from public.transaction_lines where transaction_id = $1 order by sort_order`, [txn])
const held = (acct: string) => pg<{ id: string; date: string; amount: number; held_reason: string; file_name: string | null }>(
  `select br.id, br.payload ->> 'date' as date, br.amount::int, br.held_reason, ib.file_name
   from public.bank_rows br join public.import_batches ib on ib.id = br.import_batch_id
   where ib.account_id = $1 and br.transaction_id is null order by 2, 3`, [acct])
/** The M3b acceptance query: (account, date, amount) groups with more than one live row. */
const duplicates = (acct: string) => pg<{ n: number }>(
  `select count(*)::int as n from (select 1 from public.transactions where account_id = $1 and deleted_at is null
                                   group by date, amount having count(*) > 1) g`, [acct])
const heldAlert = async (b: BudgetIds) => (await pg<{ message: string }>(
  `select message from private.alert_conditions(array['held_rows'], $1, null, $2) where user_id = $3`,
  [b.budget, TODAY, world.users.w]))[0]?.message ?? null
const resolve = (row: string, imp: boolean) =>
  asW<{ r: Record<string, unknown> }>(`select public.resolve_held_row($1, $2) as r`, [row, imp]).then((x) => x[0]!.r)
const retry = (acct: string) =>
  asW<{ r: Record<string, unknown> }>(`select public.retry_held_rows($1) as r`, [acct]).then((x) => x[0]!.r)

describe('a split is one row of its total', () => {
  test('a bank row dated before the cutover claims a migrated split; the split keeps its lines, approval and date', async () => {
    const { hash, acct, page } = await feed()
    const split = await migrated(W, acct, '2026-09-10', -6000, { lines: [{ amount: -4500, category: W.fun }, { amount: -1500, category: W.rent }] })
    expect(await page([booked(hash, 's-1', '2026-09-11', -6000, 'DUNNES STORES')])).toMatchObject({ matched: 1, new: 0, held: 0 })
    expect(await rowsOf(acct)).toEqual([expect.objectContaining({
      id: split, date: '2026-09-10', bank_date: '2026-09-11', amount: -6000, is_split: true, category_id: null, approved: true,
      cleared: 'cleared', bank_status: 'booked', bank_reference: `eb:${hash}:s-1`, import_source: 'ynab', memo: 'from YNAB',
    })])
    expect(await linesOf(split)).toEqual([{ amount: -4500, category_id: W.fun }, { amount: -1500, category_id: W.rent }])
    expect(await held(acct)).toEqual([])
    // the next fetch finds it by its reference
    expect(await page([booked(hash, 's-1', '2026-09-11', -6000, 'DUNNES STORES')])).toMatchObject({ duplicate: 1, matched: 0 })
  })

  test('step 3 takes a plain row before a split at the same distance, and a reconciled split stays reconciled', async () => {
    const { hash, acct, page } = await feed()
    const split = await migrated(W, acct, '2026-09-12', -2000,
      { lines: [{ amount: -1000, category: W.fun }, { amount: -1000, category: W.rent }], cleared: 'reconciled' })
    const plain = await migrated(W, acct, '2026-09-12', -2000)
    expect(await page([booked(hash, 'p-1', '2026-09-12', -2000, 'MARKET')])).toMatchObject({ matched: 1 })
    expect((await rowsOf(acct)).find((t) => t.id === plain)).toMatchObject({ bank_reference: `eb:${hash}:p-1` })
    expect(await page([booked(hash, 'p-2', '2026-09-13', -2000, 'MARKET')])).toMatchObject({ matched: 1 })
    expect((await rowsOf(acct)).find((t) => t.id === split)).toMatchObject({
      bank_reference: `eb:${hash}:p-2`, cleared: 'reconciled', date: '2026-09-12', is_split: true })
    expect(await rowsOf(acct)).toHaveLength(2)
  })

  test('step 2 converts a pending split by its exact total, never by the ±3% of another currency', async () => {
    const { hash, acct, page } = await feed({ opened: '2026-06-01' })
    await page([pending('2026-10-20', -3000, 'TESCO'), pending('2026-10-20', -5000, 'PARIS HOTEL')])
    const [hotel, tesco] = await rowsOf(acct)
    for (const t of [tesco!, hotel!]) {
      await asW(`select public.save_split($1, $2::jsonb)`, [t.id, JSON.stringify([
        { amount: t.amount / 2, category_id: W.fun }, { amount: t.amount / 2, category_id: W.rent }])])
    }
    expect(await page([booked(hash, 'b-1', '2026-10-21', -3000, 'TESCO', { transaction_date: '2026-10-20' })]))
      .toMatchObject({ matched: 1, new: 0 })
    expect((await rowsOf(acct)).find((t) => t.id === tesco!.id)).toMatchObject({
      bank_status: 'booked', bank_reference: `eb:${hash}:b-1`, is_split: true, date: '2026-10-20', bank_date: '2026-10-21', amount: -3000 })
    expect(await linesOf(tesco!.id)).toEqual([{ amount: -1500, category_id: W.fun }, { amount: -1500, category_id: W.rent }])
    // a split's lines cannot follow a new amount: the foreign-currency booking comes in as its own row
    expect(await page([booked(hash, 'b-2', '2026-10-21', -5100, 'PARIS HOTEL', { transaction_date: '2026-10-20', original_currency: 'USD' })]))
      .toMatchObject({ matched: 0, new: 1 })
    expect((await rowsOf(acct)).find((t) => t.id === hotel!.id)).toMatchObject({ bank_status: 'pending', amount: -5000 })
  })
})

describe('the window and amount 0', () => {
  test('step 3 stays ±1 day: a migrated transfer side three days away is not claimed, the bank row waits', async () => {
    const { hash, acct, page } = await feed()
    const [{ id: transfer }] = await pg<{ id: string }>(
      `insert into public.transfers (budget_id, date) values ($1, '2026-09-01') returning id`, [W.budget])
    const [side] = await pg<{ id: string }>(
      `insert into public.transactions (budget_id, account_id, date, amount, transfer_id, cleared, approved, import_source, source_id)
       values ($1, $2, '2026-09-01', 7000, $4, 'cleared', true, 'ynab', 'ynab:held-in'),
              ($1, $3, '2026-09-01', -7000, $4, 'cleared', true, 'ynab', 'ynab:held-out') returning id`,
      [W.budget, acct, W.savings, transfer])
    expect(await page([booked(hash, 't-1', '2026-09-04', 7000, 'TOP-UP')])).toMatchObject({ matched: 0, new: 0, held: 1 })
    expect((await held(acct)).map((h) => [h.date, h.held_reason])).toEqual([['2026-09-04', 'before_opening']])
    expect((await rowsOf(acct)).find((t) => t.id === side!.id)).toMatchObject({ bank_reference: null })
    // one day away is claimed, transfer side or not
    expect(await page([booked(hash, 't-2', '2026-09-02', 7000, 'TOP-UP')])).toMatchObject({ matched: 1 })
    expect((await rowsOf(acct)).find((t) => t.id === side!.id)).toMatchObject({ bank_reference: `eb:${hash}:t-2`, date: '2026-09-01' })
  })

  test('a row of amount 0 is skipped from a fetch or a file: never held, never a row', async () => {
    const { hash, acct, page } = await feed()
    expect(await page([booked(hash, 'z-1', '2026-09-05', 0, 'CARD CHECK'), booked(hash, 'z-2', TODAY, 0, 'CARD CHECK'),
                       booked(hash, 'z-3', TODAY, -250, 'CAFE')]))
      .toMatchObject({ rows: 3, skipped: 2, new: 1, held: 0 })
    expect(await page([pending(TODAY, 0, 'CARD CHECK')])).toMatchObject({ skipped: 1, new: 0, pending: 0 })
    const [csv] = await asW<{ r: Record<string, unknown> }>(`select public.import_rows(gen_random_uuid(), $1::jsonb, true) as r`, [JSON.stringify({
      account_id: acct, file_name: 'statement.csv', today: TODAY,
      rows: [{ line: 2, date: TODAY, amount: 0, payee_raw: 'CARD CHECK' }, { line: 3, date: '2026-09-05', amount: 0, payee_raw: 'CARD CHECK' }] })])
    expect(csv!.r).toMatchObject({ skipped: 2, new: 0, held: 0, duplicate_lines: [] })
    expect((await rowsOf(acct)).map((t) => t.amount)).toEqual([-250])
    expect(await held(acct)).toEqual([])
  })
})

describe('retry_held_rows()', () => {
  test('rows held under the old rules claim, skip or wait again, and a re-try never inserts', async () => {
    const { hash, acct, page } = await feed()
    expect(await page([booked(hash, 'r-1', '2026-08-03', -4200, 'DUNNES STORES'), booked(hash, 'r-2', '2026-08-04', -999, 'BOOK SHOP'),
                       booked(hash, 'r-3', '2026-08-05', 1500, 'A FRIEND')]))
      .toMatchObject({ held: 3 })
    // what the old rules left: a split the bank row could not claim, and a held row of amount 0
    const split = await migrated(W, acct, '2026-08-03', -4200, { lines: [{ amount: -4000, category: W.fun }, { amount: -200, category: null }] })
    await migrated(W, acct, '2026-08-04', -999)
    await pg(`insert into public.bank_rows (import_batch_id, bank_status, booking_date, transaction_date, amount, currency, payee_raw,
                                           payload, held_reason)
              select br.import_batch_id, 'booked', '2026-08-06', '2026-08-06', 0, 'EUR', 'CARD CHECK',
                     jsonb_build_object('date', '2026-08-06', 'amount', 0, 'status', 'booked', 'currency', 'EUR', 'payee_raw', 'CARD CHECK',
                                        'bank_reference', $2::text, 'key', $2::text), 'before_opening'
              from public.bank_rows br join public.import_batches ib on ib.id = br.import_batch_id
              where ib.account_id = $1 limit 1`, [acct, `eb:${hash}:r-0`])
    const before = (await rowsOf(acct)).length
    expect(await heldAlert(W)).toMatch(/bank rows wait/)

    expect(await retry(acct)).toEqual({ account_id: acct, retried: 4, matched: 2, duplicate: 0, skipped: 1, held: 1 })
    expect((await rowsOf(acct)).length).toBe(before)
    expect((await rowsOf(acct)).find((t) => t.id === split)).toMatchObject({ bank_reference: `eb:${hash}:r-1`, is_split: true })
    expect(await held(acct)).toEqual([expect.objectContaining({ date: '2026-08-05', amount: 1500, held_reason: 'before_opening',
                                                                 file_name: 'held rows retried' })])
    expect(await duplicates(acct)).toEqual([{ n: 0 }])
    // again, as the database owner after a migration: the row still waits, nothing else moves
    const [{ r: again }] = await pg<{ r: Record<string, unknown> }>(`select public.retry_held_rows($1) as r`, [acct])
    expect(again).toMatchObject({ retried: 1, matched: 0, held: 1 })
    expect(await pg(`select distinct actor from public.audit_log where table_name = 'transactions' and row_key ->> 'id' = $1
                     and action = 'update'`, [split])).toEqual([{ actor: `user:${world.users.w}` }])
  })

  test('a row the opening date now lets in is left to apply_account_held_rows; strangers and Claude cannot re-try', async () => {
    const { hash, acct, page } = await feed()
    await page([booked(hash, 'o-1', '2026-10-10', -800, 'BAKERY')])
    await asW(`select public.update_account($1, 'Earlier', null, '2026-10-01')`, [acct])
    expect(await retry(acct)).toMatchObject({ retried: 0, held: 0 })
    expect(await held(acct)).toEqual([expect.objectContaining({ date: '2026-10-10', held_reason: 'before_opening' })])
    expect(await failure(asUser(db, world.users.x, (tx) => tx.query(`select public.retry_held_rows($1)`, [acct]))))
      .toHaveProperty('code', 'P0002')
    await expect(asClaude(db, 'claude_m1', (tx) => tx.query(`select public.retry_held_rows($1)`, [acct])))
      .rejects.toThrow(/permission denied/)
  })
})

describe('resolve_held_row()', () => {
  test('already in the budget: the row leaves the list and the alert, and the bank sending it again changes nothing', async () => {
    const { hash, acct, budget, page } = await feed({ budget: H })
    await page([booked(hash, 'd-1', '2026-09-20', -3300, 'CINEMA'), booked(hash, 'd-2', '2026-09-21', -1100, 'KIOSK')])
    const [first, second] = await held(acct)
    const review = () => asW<{ ref_id: string }>(
      `select ref_id from public.v_review where budget_id = $1 and item = 'held_row' and account_id = $2 order by date`, [budget.budget, acct])
    expect((await review()).map((r) => r.ref_id)).toEqual([first!.id, second!.id])
    const alertBefore = await heldAlert(budget)

    expect(await resolve(first!.id, false)).toEqual({ row_id: first!.id, dismissed: true, new: 0, matched: 0, duplicate: 0, held: 0 })
    expect((await review()).map((r) => r.ref_id)).toEqual([second!.id])
    expect(await heldAlert(budget)).not.toEqual(alertBefore)
    const [stored] = await pg<{ held_reason: string; dismissed: Record<string, string> }>(
      `select held_reason, payload -> 'dismissed' as dismissed from public.bank_rows where id = $1`, [first!.id])
    // resolve_held_row() has no p_today: it stamps the Dublin date of the clock, so read the same clock
    const [{ d: dublinToday }] = await pg<{ d: string }>(`select (pg_catalog.now() at time zone 'Europe/Dublin')::date::text as d`)
    expect(stored).toEqual({ held_reason: 'dismissed', dismissed: { on: dublinToday, by: `user:${world.users.w}` } })
    // a re-consent's 89 days or the routine overlap list it again: a duplicate, not held, not a row
    expect(await page([booked(hash, 'd-1', '2026-09-20', -3300, 'CINEMA')])).toMatchObject({ duplicate: 1, held: 0, new: 0 })
    expect(await pg(`select count(*)::int as n from public.bank_rows br join public.import_batches ib on ib.id = br.import_batch_id
                     where ib.account_id = $1`, [acct])).toEqual([{ n: 2 }])
    expect(await rowsOf(acct)).toEqual([])
    expect(await failure(resolve(first!.id, true))).toHaveProperty('message', expect.stringMatching(/only a row held because/))
  })

  test('import as new: past step 0 at its bank date, unapproved; a twin that appeared since is claimed instead', async () => {
    const { hash, acct, page } = await feed()
    await page([booked(hash, 'i-1', '2026-09-15', -2500, 'HARDWARE STORE'), booked(hash, 'i-2', '2026-09-16', -1234, 'PHARMACY')])
    const [one, two] = await held(acct)
    expect(await resolve(one!.id, true)).toMatchObject({ dismissed: false, new: 1, matched: 0, held: 0 })
    expect(await rowsOf(acct)).toEqual([expect.objectContaining({
      date: '2026-09-15', amount: -2500, approved: false, bank_reference: `eb:${hash}:i-1`, import_source: 'enable_banking' })])
    // the person typed the other one in since: claimed, not inserted
    const typed = await migrated(W, acct, '2026-09-16', -1234)
    expect(await resolve(two!.id, true)).toMatchObject({ new: 0, matched: 1 })
    expect((await rowsOf(acct)).find((t) => t.id === typed)).toMatchObject({ bank_reference: `eb:${hash}:i-2` })
    expect(await held(acct)).toEqual([])
    expect(await page([booked(hash, 'i-1', '2026-09-15', -2500, 'HARDWARE STORE')])).toMatchObject({ duplicate: 1, new: 0 })
    expect(await duplicates(acct)).toEqual([{ n: 0 }])
  })

  test('a row older than the starting balance is refused; only before_opening rows, members only, not Claude', async () => {
    const { hash, acct, page } = await feed()
    await migrated(W, acct, '2026-08-01', 90000, { kind: 'starting_balance', category: W.inflow })
    await page([booked(hash, 'sb-1', '2026-07-15', -700, 'OLD SHOP'), booked(hash, 'sb-2', '2026-08-01', -300, 'SAME DAY')])
    const [old, sameDay] = await held(acct)
    const e = await failure(resolve(old!.id, true))
    expect([e.code, e.message]).toEqual(['22023', 'this row is older than the account\'s starting balance of 2026-08-01, which already counts it'])
    expect(await held(acct)).toHaveLength(2)
    expect(await resolve(sameDay!.id, true)).toMatchObject({ new: 1 })
    expect(await resolve(old!.id, false)).toMatchObject({ dismissed: true })

    const { hash: h2, acct: a2, page: p2 } = await feed()
    await p2([booked(h2, 'f-1', '2026-11-30', -100, 'LATER')])
    const [future] = await held(a2)
    expect(future).toMatchObject({ held_reason: 'future_date' })
    expect(await failure(resolve(future!.id, false))).toHaveProperty('code', '22023')
    expect(await failure(asUser(db, world.users.s, (tx) => tx.query(`select public.resolve_held_row($1, false)`, [future!.id]))))
      .toHaveProperty('code', 'P0002')
    await expect(asClaude(db, 'claude_m1', (tx) => tx.query(`select public.resolve_held_row($1, false)`, [future!.id])))
      .rejects.toThrow(/permission denied/)
    expect(await failure(resolve(future!.id, null as unknown as boolean))).toHaveProperty('code', '22004')
  })
})

describe('the cutover stays the line (2026-10-24)', () => {
  const balanceOf = async (acct: string) => Number((await pg<{ b: string }>(
    `select coalesce(sum(amount), 0)::text as b from public.transactions where account_id = $1 and deleted_at is null`, [acct]))[0]!.b)
  const startingOf = (acct: string) => pg<{ amount: number; date: string }>(
    `select amount::int, date::text from public.transactions where account_id = $1 and kind = 'starting_balance' and deleted_at is null`, [acct])

  test('moving a migrated account\'s opening date back lets no row from before its cutover in; the review list settles them', async () => {
    const { hash, acct, page } = await feed()
    await pg(`update public.accounts set cutover_on = $2 where id = $1`, [acct, CUTOVER])  // as the YNAB load writes it
    await migrated(W, acct, '2022-11-18', -23597, { kind: 'starting_balance', category: W.inflow })
    const [{ id: transfer }] = await pg<{ id: string }>(
      `insert into public.transfers (budget_id, date) values ($1, '2026-06-02') returning id`, [W.budget])
    await pg(`insert into public.transactions (budget_id, account_id, date, amount, transfer_id, cleared, approved, import_source, source_id)
              values ($1, $2, '2026-06-02', -200000, $4, 'cleared', true, 'ynab', 'ynab:cut-out'),
                     ($1, $3, '2026-06-02', 200000, $4, 'cleared', true, 'ynab', 'ynab:cut-in')`, [W.budget, acct, W.savings, transfer])
    // the bank books the top-up two days after YNAB dated it, and has a payment YNAB never got
    const pull = [booked(hash, 'c-1', '2026-06-04', -200000, 'VPP REVO REVOLUT'), booked(hash, 'c-2', '2026-10-15', -76486, 'RENT')]
    expect(await page(pull)).toMatchObject({ matched: 0, new: 0, held: 2 })
    const before = await balanceOf(acct)

    // the settings sheet used to offer the earliest held row's date, then import them all
    const [{ r: saved }] = await asW<{ r: Record<string, unknown> }>(
      `select public.update_account($1, 'PTSB', null, '2025-11-18') as r`, [acct])
    expect(saved).toMatchObject({ opened_on: '2025-11-18', cutover_on: CUTOVER, held_ready: 0, held_waiting: 0,
                                  held_review: 2, held_review_from: '2026-06-04' })
    const [{ r: applied }] = await asW<{ r: Record<string, unknown> }>(`select public.apply_account_held_rows($1, true) as r`, [acct])
    expect(applied).toMatchObject({ applied: 0, new: 0, sum: 0, rebase: null, held_waiting: 0, held_review: 2 })
    expect(await startingOf(acct)).toEqual([{ amount: -23597, date: '2022-11-18' }])
    expect(await balanceOf(acct)).toBe(before)

    // the bank lists them again (a re-consent): still held, whatever the opening date says
    expect(await page(pull)).toMatchObject({ new: 0, held: 2 })
    expect(await retry(acct)).toMatchObject({ retried: 2, matched: 0, held: 2 })
    expect(await duplicates(acct)).toEqual([{ n: 0 }])

    // the review list answers each: the top-up is YNAB's transfer, the payment is new
    const [topUp, payment] = await held(acct)
    expect(await resolve(topUp!.id, false)).toMatchObject({ dismissed: true })
    expect(await resolve(payment!.id, true)).toMatchObject({ new: 1 })
    expect(await balanceOf(acct)).toBe(before - 76486)
    expect(await startingOf(acct)).toEqual([{ amount: -23597, date: '2022-11-18' }])
    expect((await held(acct)).map((h) => [h.date, h.held_reason])).toEqual([['2026-06-04', 'dismissed']])
  })

  test('an account opened in the app has no cutover: its opening date alone is the line', async () => {
    const { hash, acct, page } = await feed()
    await page([booked(hash, 'n-1', '2026-09-30', -4100, 'GARAGE')])
    const [{ r: saved }] = await asW<{ r: Record<string, unknown> }>(
      `select public.update_account($1, 'App account', null, '2026-09-01') as r`, [acct])
    expect(saved).toMatchObject({ cutover_on: null, held_ready: 1, held_review: 0, held_review_from: null })
    const [{ r: applied }] = await asW<{ r: Record<string, unknown> }>(`select public.apply_account_held_rows($1, false) as r`, [acct])
    expect(applied).toMatchObject({ applied: 1, new: 1, held_review: 0 })
  })
})
