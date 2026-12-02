// Rows the app wrote meet the bank's (2026-10-26; docs/bank-sync.md §4 "Rows the app wrote meet the
// bank's", §12 "Matching (2026-10-26)"; data-model.md §4, §5): a pending row's own reference
// (a hold that becomes the final charge updates one row; a booked row takes its pending row by it),
// a pending row claiming a typed or scheduled row, step 3's 7 days, the "Same payment" question
// (resolve_possible_match), "Not the same payment" (unmatch_transaction), "Remove" on any pending
// row (dismiss_pending) and v_review's pending and match.
// Rows are invented; references use made-up identification hashes.
import { readFileSync } from 'node:fs'
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { asUser, freshDb, rpcAsService } from './harness'
import { seedWorld, type BudgetIds, type World } from './seed'

let db: PGlite
let world: World
let W: BudgetIds
beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
  W = world.budgets.W
})

const TODAY = '2026-10-22'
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
  raw?: Record<string, unknown>
}
type Counts = Record<string, number | boolean>

let nFeed = 0
/** A fresh account of W's linked to a fresh Mock ASPSP feed; page() is one eb-sync-worker page,
 *  fetch() an account's last call of a fetch (its whole pending list, with the fetch's window). */
async function feed() {
  nFeed += 1
  const hash = `h-sm-${nFeed}`
  const [{ id: connection }] = await pg<{ id: string }>(
    `insert into public.bank_connections (owner_user_id, eb_application_id, key_secret_name, aspsp_name)
     values ($1, gen_random_uuid(), 'EB_SANDBOX_KEY_B64', 'Mock ASPSP') returning id`, [world.users.w])
  const stored = await svc<{ run_id: string; state: { accounts: { id: string }[] } }>('eb_store_session', {
    p_connection: connection, p_session_id: `session-${hash}`, p_valid_until: '2027-04-20T00:00:00Z',
    p_accounts: [{ uid: `uid-${hash}`, identification_hash: hash, name: 'Feed', iban_masked: 'IE00…0001', currency: 'EUR' }],
    p_psu: { ip: '192.0.2.10', user_agent: 'Mozilla/5.0 (test)' },
  })
  const lease = (await svc<{ state: { lease: string } }>('eb_run_resume', { p_run: stored.run_id, p_state: stored.state })).state.lease
  const [{ id: acct }] = await asW<{ id: string }>(
    `select public.open_account($1, $2, 'checking', true, '2026-01-01', 0, null) as id`, [W.budget, `Feed ${nFeed}`])
  const bankAccount = stored.state.accounts[0]!.id
  await asW(`select public.map_bank_account($1, $2)`, [bankAccount, acct])
  const base = { p_run: stored.run_id, p_lease: lease, p_bank_account: bankAccount, p_today: TODAY }
  const page = (rows: Row[]) => svc<Counts>('eb_import_rows', { ...base, p_rows: rows })
  const fetch = (rows: Row[], windowFrom: string) => svc<Counts>('eb_import_rows',
    { ...base, p_rows: rows, p_replace_pending: true, p_fetch: { window_from: windowFrom, booked_through: TODAY } })
  const booked = (ref: string, date: string, amount: number, payee: string, extra: Partial<Row> = {}): Row => ({
    date, amount, status: 'booked', currency: 'EUR', payee_raw: payee, bank_reference: `eb:${hash}:${ref}`, entry_reference: ref,
    raw: { entry_reference: ref, status: 'BOOK' }, ...extra,
  })
  return { acct, hash, page, fetch, booked }
}

/** A pending bank row, with the bank's own reference when `ref` is given. */
const pending = (date: string, amount: number, payee: string, ref?: string): Row => ({
  date, transaction_date: date, amount, status: 'pending', currency: 'EUR', payee_raw: payee,
  ...(ref ? { entry_reference: ref } : {}), raw: { status: 'PDNG', ...(ref ? { entry_reference: ref } : {}) },
})

/** A row typed by hand (add_transaction), approved, as the register's form writes it. */
async function typed(acct: string, date: string, amount: number, payee: string, opts: { category?: string | null; memo?: string } = {}) {
  const [{ id }] = await asW<{ id: string }>(`select public.add_transaction($1, $2, $3, $4, $5, $6) as id`,
    [acct, date, amount, payee, opts.category === undefined ? W.fun : opts.category, opts.memo ?? null])
  return id
}

interface Txn {
  id: string; date: string; bank_date: string | null; amount: number; bank_status: string | null; bank_reference: string | null
  pending_key: string | null; import_source: string; category_id: string | null; memo: string | null; cleared: string
  approved: boolean; needs_review: string | null; version: number; deleted: boolean; ref: Record<string, unknown> | null
}
const COLS = `id, date::text, bank_date::text, amount::int, bank_status::text, bank_reference, pending_key, import_source::text,
              category_id, memo, cleared::text, approved, needs_review, version, deleted_at is not null as deleted, source_ref as ref`
const get = async (id: string) => (await pg<Txn>(`select ${COLS} from public.transactions where id = $1`, [id]))[0]!
const live = (acct: string) => pg<Txn>(
  `select ${COLS} from public.transactions where account_id = $1 and kind = 'normal' and deleted_at is null order by date, amount, id`,
  [acct])

describe('a pending row\'s own reference', () => {
  test('a hold that becomes the final charge updates one row in place; what the person set stays', async () => {
    const { acct, page, booked } = await feed()
    expect(await page([pending('2026-10-18', -3000, 'EV CHARGE CO', 'pre-1')])).toMatchObject({ new: 1, pending: 1 })
    const [hold] = await live(acct)
    expect(hold!.ref).toMatchObject({ pending_ref: 'pre-1' })
    await asW(`select public.set_category($1, $2)`, [hold!.id, W.fun])
    expect(await page([pending('2026-10-18', -720, 'EV CHARGE CO', 'pre-1')]))
      .toMatchObject({ new: 0, pending: 0, duplicate: 1, updated: 1 })
    const [charge, ...rest] = await live(acct)
    expect(rest).toEqual([])
    expect(charge).toMatchObject({ id: hold!.id, amount: -720, bank_status: 'pending', category_id: W.fun, deleted: false })
    expect(charge!.pending_key).toContain(':-720:')
    expect(charge!.ref).toMatchObject({ pending_key: hold!.pending_key })
    // the same fetch again changes nothing; the old amount listed again cannot bring the hold back
    expect(await page([pending('2026-10-18', -720, 'EV CHARGE CO', 'pre-1')])).toMatchObject({ new: 0, duplicate: 1, updated: 0 })
    expect(await page([pending('2026-10-18', -3000, 'EV CHARGE CO', 'pre-1')])).toMatchObject({ new: 0, duplicate: 1 })
    expect(await live(acct)).toHaveLength(1)
    // booked: the same row, by its amount (or its reference)
    expect(await page([booked('pre-1', '2026-10-20', -720, 'EV CHARGE CO')])).toMatchObject({ matched: 1, new: 0 })
    expect(await live(acct)).toEqual([expect.objectContaining({ id: hold!.id, bank_status: 'booked', amount: -720,
                                                                 bank_reference: expect.stringContaining(':pre-1') })])
  })

  test('a booked row takes its pending row by reference whatever the two amounts', async () => {
    const { acct, page, booked } = await feed()
    await page([pending('2026-10-10', -20000, 'HOTEL QUAYSIDE', 'ht-1')])
    const [hold] = await live(acct)
    expect(await page([booked('ht-1', '2026-10-14', -23450, 'HOTEL QUAYSIDE')])).toMatchObject({ matched: 1, new: 0 })
    expect(await live(acct)).toEqual([expect.objectContaining({ id: hold!.id, amount: -23450, bank_status: 'booked', cleared: 'cleared' })])
  })

  test('a booked row under another reference still takes a pending row of its amount, never one of another', async () => {
    const { acct, page, booked } = await feed()
    await page([pending('2026-10-10', -20000, 'HOTEL QUAYSIDE', 'ht-2')])
    expect(await page([booked('other-ref', '2026-10-12', -23450, 'HOTEL QUAYSIDE')])).toMatchObject({ matched: 0, new: 1 })
    expect(await live(acct)).toHaveLength(2)
  })

  test('a reference two pending rows of one fetch carry is used by neither', async () => {
    const { acct, page } = await feed()
    expect(await page([pending('2026-10-15', -100, 'KIOSK', 'dup'), pending('2026-10-15', -200, 'KIOSK', 'dup')]))
      .toMatchObject({ new: 2 })
    expect((await live(acct)).map((r) => r.ref?.pending_ref ?? null)).toEqual([null, null])
    expect(await page([pending('2026-10-15', -150, 'KIOSK', 'dup')])).toMatchObject({ new: 1, updated: 0 })
  })

  test('another payee or another direction under the same reference is a row of its own', async () => {
    const { acct, page } = await feed()
    await page([pending('2026-10-15', -900, 'CAFE ONE', 'same')])
    expect(await page([pending('2026-10-15', -950, 'BAKERY TWO', 'same')])).toMatchObject({ new: 1, updated: 0 })
    expect(await page([pending('2026-10-15', 950, 'BAKERY TWO', 'same')])).toMatchObject({ new: 1, updated: 0 })
    expect(await live(acct)).toHaveLength(3)
  })
})

describe('rows the app wrote', () => {
  test('a typed row meets the pending row and then the booked one: one row throughout', async () => {
    const { acct, page, booked } = await feed()
    const mine = await typed(acct, '2026-10-17', -6515, 'Grocer', { memo: 'weekly shop' })
    expect(await page([pending('2026-10-18', -6515, 'GROCER STORES 3021', 'g-1')])).toMatchObject({ matched: 1, new: 0, pending: 0 })
    let rows = await live(acct)
    expect(rows).toEqual([expect.objectContaining({ id: mine, import_source: 'manual', bank_status: 'pending', date: '2026-10-18',
                                                     bank_date: '2026-10-18', category_id: W.fun, memo: 'weekly shop',
                                                     approved: true, cleared: 'uncleared' })])
    expect(rows[0]!.ref).toMatchObject({ pending_ref: 'g-1', matched: { amount: -6515, date: '2026-10-17', cleared: 'uncleared',
                                                                        bank_amount: -6515, source: 'enable_banking', how: 'pending' } })
    // the fetch keeps listing it: nothing new
    expect(await page([pending('2026-10-18', -6515, 'GROCER STORES 3021', 'g-1')])).toMatchObject({ new: 0, duplicate: 1 })
    expect(await page([booked('g-1', '2026-10-20', -6515, 'GROCER STORES 3021')])).toMatchObject({ matched: 1, new: 0 })
    rows = await live(acct)
    expect(rows).toEqual([expect.objectContaining({ id: mine, bank_status: 'booked', cleared: 'cleared', approved: true,
                                                     bank_reference: expect.stringContaining(':g-1'), memo: 'weekly shop' })])
    // the first record stays
    expect(rows[0]!.ref).toMatchObject({ matched: { date: '2026-10-17', how: 'pending' } })
  })

  test('a scheduled row is met the same way', async () => {
    const { acct, page } = await feed()
    await pg(`insert into public.scheduled_transactions (budget_id, account_id, payee_id, category_id, amount, frequency, next_date)
              values ($1, $2, $3, $4, -1299, 'once', '2026-10-12')`, [W.budget, acct, W.payee, W.fun])
    await pg(`select private.run_scheduled('2026-10-12')`)
    expect(await page([pending('2026-10-13', -1299, 'STREAMFLIX', 's-1')])).toMatchObject({ matched: 1, new: 0 })
    expect(await live(acct)).toEqual([expect.objectContaining({ import_source: 'scheduled', bank_status: 'pending' })])
  })

  test('7 days either side: six days is met, eight is not', async () => {
    const { acct, page } = await feed()
    const near = await typed(acct, '2026-10-10', -4000, 'Shop')
    expect(await page([pending('2026-10-16', -4000, 'SHOP 1')])).toMatchObject({ matched: 1 })
    expect((await get(near)).bank_status).toBe('pending')
    const far = await typed(acct, '2026-10-02', -4100, 'Shop')
    expect(await page([pending('2026-10-10', -4100, 'SHOP 1')])).toMatchObject({ matched: 0, new: 1 })
    expect((await get(far)).bank_status).toBeNull()
  })

  test('two typed rows of one amount: the closest date is met, the other waits for its own payment', async () => {
    const { acct, page } = await feed()
    const mon = await typed(acct, '2026-10-12', -350, 'Coffee Cart')
    const tue = await typed(acct, '2026-10-13', -350, 'Coffee Cart')
    expect(await page([pending('2026-10-13', -350, 'COFFEE CART')])).toMatchObject({ matched: 1 })
    expect((await get(tue)).bank_status).toBe('pending')
    expect((await get(mon)).bank_status).toBeNull()
    expect(await page([pending('2026-10-13', -350, 'COFFEE CART'), pending('2026-10-12', -350, 'COFFEE CART')]))
      .toMatchObject({ matched: 1, duplicate: 1, new: 0 })
    expect((await get(mon)).bank_status).toBe('pending')
  })

  test('step 3: a booked row five days after a typed row meets it; a YNAB row keeps ±1 day', async () => {
    const { acct, page, booked } = await feed()
    const mine = await typed(acct, '2026-10-08', -2500, 'Garage')
    expect(await page([booked('b-1', '2026-10-13', -2500, 'GARAGE LTD')])).toMatchObject({ matched: 1, new: 0 })
    expect(await get(mine)).toMatchObject({ bank_status: 'booked', date: '2026-10-13' })
    expect((await get(mine)).ref).toMatchObject({ matched: { date: '2026-10-08', how: 'booked' } })
    await pg(`insert into public.transactions (budget_id, account_id, date, amount, approved, import_source, source_id)
              values ($1, $2, '2026-10-01', -2600, true, 'ynab', 'ynab:sm-1')`, [W.budget, acct])
    expect(await page([booked('b-2', '2026-10-04', -2600, 'GARAGE LTD')])).toMatchObject({ matched: 0, new: 1 })
  })

  test('a CSV row meets a typed row within 7 days, booked or pending', async () => {
    const { acct } = await feed()
    const a = await typed(acct, '2026-10-05', -1800, 'Chemist')
    const b = await typed(acct, '2026-10-06', -2200, 'Chemist')
    const [{ r }] = await asW<{ r: Counts }>(`select public.import_rows(gen_random_uuid(), $1::jsonb, true) as r`,
      [JSON.stringify({ account_id: acct, file_name: 'x.csv', today: TODAY, rows: [
        { line: 2, date: '2026-10-09', amount: -1800, payee_raw: 'CHEMIST 9' },
        { line: 3, date: '2026-10-07', amount: -2200, payee_raw: 'CHEMIST 9', status: 'pending' }] })])
    expect(r).toMatchObject({ matched: 2, new: 0 })
    expect(await get(a)).toMatchObject({ bank_status: 'booked' })
    expect(await get(b)).toMatchObject({ bank_status: 'pending' })
    expect((await get(b)).ref).toMatchObject({ matched: { source: 'csv' } })
  })

  test('the hold that becomes the final charge meets a typed row of the final amount', async () => {
    const { acct, page, booked } = await feed()
    const mine = await typed(acct, '2026-10-18', -720, 'EV Charge Co', { memo: 'car' })
    expect(await page([pending('2026-10-18', -3000, 'EV CHARGE CO', 'pre-2')])).toMatchObject({ new: 1, possible_match: 0 })
    const [, hold] = await pg<{ id: string }>(`select id from public.transactions where account_id = $1 order by created_at`, [acct])
    expect(await page([pending('2026-10-18', -720, 'EV CHARGE CO', 'pre-2')])).toMatchObject({ new: 0, updated: 1 })
    expect(await live(acct)).toEqual([expect.objectContaining({ id: mine, amount: -720, bank_status: 'pending', memo: 'car' })])
    expect(await get(hold!.id)).toMatchObject({ deleted: true, pending_key: null, ref: expect.objectContaining({ joined_into: mine }) })
    expect((await get(mine)).ref).toMatchObject({ pending_ref: 'pre-2', matched: { how: 'amount_update' } })
    expect(await page([booked('pre-2', '2026-10-20', -720, 'EV CHARGE CO')])).toMatchObject({ matched: 1, new: 0 })
    expect(await live(acct)).toEqual([expect.objectContaining({ id: mine, bank_status: 'booked' })])
  })

  test('a typed row a pending row met goes stale with the feed, and Remove gives it back', async () => {
    const { acct, page, fetch } = await feed()
    const mine = await typed(acct, '2026-10-14', -900, 'Taxi')
    await page([pending('2026-10-14', -900, 'TAXI 77')])
    await pg(`update public.transactions set last_seen_at = now() - interval '8 days' where id = $1`, [mine])
    // a fetch whose pending list no longer has it counts a miss
    expect(await fetch([], '2026-10-01')).toMatchObject({ rows: 0 })
    const stale = await asW<{ transaction_id: string; pending: boolean }>(
      `select transaction_id, pending from public.v_review where budget_id = $1 and item = 'pending_stale' and transaction_id = $2`,
      [W.budget, mine])
    expect(stale).toEqual([{ transaction_id: mine, pending: true }])
    const [{ n }] = await asW<{ n: number }>(`select public.dismiss_pending($1, $2) as n`, [mine, (await get(mine)).version])
    expect(n).toBe(1)
    // the person's row stays as typed; only the bank's part went
    expect(await get(mine)).toMatchObject({ deleted: false, bank_status: null, pending_key: null, date: '2026-10-14', amount: -900,
                                            approved: true })
    const gone = await pg<{ pending_key: string; reverted: string }>(
      `select pending_key, source_ref ->> 'reverted' as reverted from public.transactions
       where account_id = $1 and deleted_at is not null`, [acct])
    expect(gone).toEqual([{ pending_key: expect.stringContaining(':-900:'), reverted: 'dismissed on the review list' }])
    // the bank listing it again brings nothing back
    expect(await page([pending('2026-10-14', -900, 'TAXI 77')])).toMatchObject({ new: 0, matched: 0, duplicate: 1 })
  })
})

describe('the "Same payment" question', () => {
  test('a close amount with the same payee asks; Same payment keeps the person\'s row, category and memo', async () => {
    const { acct, page, booked } = await feed()
    const mine = await typed(acct, '2026-10-11', -5000, 'Corner Cafe', { memo: 'birthday dinner' })
    expect(await page([booked('t-1', '2026-10-13', -5500, 'Corner Cafe')])).toMatchObject({ new: 1, possible_match: 1, matched: 0 })
    const bank = (await live(acct)).find((r) => r.id !== mine)!
    expect(bank).toMatchObject({ needs_review: 'possible_match', ref: expect.objectContaining({ match_of: mine }) })
    const items = await asW<{ item: string; detail: string; pending: boolean; match: Record<string, unknown> }>(
      `select item, detail, pending, match from public.v_review where transaction_id = $1 order by item`, [bank.id])
    expect(items).toContainEqual({ item: 'needs_review', detail: 'possible_match', pending: false,
                                   match: { id: mine, date: '2026-10-11', amount: -5000, payee_name: 'Corner Cafe',
                                            memo: 'birthday dinner', category_name: expect.any(String) } })
    expect(await failure(asW(`select public.resolve_possible_match($1, true, $2)`, [bank.id, bank.version + 1])))
      .toHaveProperty('code', 'EE409')
    const [{ r }] = await asW<{ r: { id: string; version: number } }>(`select public.resolve_possible_match($1, true, $2) as r`,
      [bank.id, bank.version])
    expect(r.id).toBe(mine)
    expect(await live(acct)).toEqual([expect.objectContaining({ id: mine, amount: -5500, date: '2026-10-13', memo: 'birthday dinner',
                                                                 category_id: W.fun, approved: true, bank_status: 'booked',
                                                                 cleared: 'cleared', bank_reference: expect.stringContaining(':t-1'),
                                                                 needs_review: null })])
    expect(await get(bank.id)).toMatchObject({ deleted: true, bank_reference: null, ref: expect.objectContaining({ joined_into: mine }) })
    // later fetches find the person's row
    expect(await page([booked('t-1', '2026-10-13', -5500, 'Corner Cafe')])).toMatchObject({ new: 0, duplicate: 1 })
  })

  test('Separate payment clears the flag and both rows stay', async () => {
    const { acct, page, booked } = await feed()
    const mine = await typed(acct, '2026-10-11', -1000, 'Corner Cafe')
    await page([booked('t-2', '2026-10-12', -1150, 'Corner Cafe')])
    const bank = (await live(acct)).find((r) => r.id !== mine)!
    await asW(`select public.resolve_possible_match($1, false, $2)`, [bank.id, bank.version])
    expect(await get(bank.id)).toMatchObject({ needs_review: null, deleted: false })
    expect((await get(bank.id)).ref).not.toHaveProperty('match_of')
    expect(await get(mine)).toMatchObject({ bank_status: null, deleted: false })
    expect(await failure(asW(`select public.resolve_possible_match($1, true, $2)`, [bank.id, (await get(bank.id)).version])))
      .toHaveProperty('message', expect.stringMatching(/no "same payment\?" question/))
  })

  test('no question for another payee, an amount too far away, a split or a row the bank already met', async () => {
    const { acct, page, booked } = await feed()
    await typed(acct, '2026-10-11', -5000, 'Corner Cafe')
    expect(await page([booked('n-1', '2026-10-12', -5400, 'Other Place')])).toMatchObject({ possible_match: 0 })
    expect(await page([booked('n-2', '2026-10-12', -5600, 'Corner Cafe')])).toMatchObject({ possible_match: 0 }) // €6 > 10%
    const split = await typed(acct, '2026-10-11', -3000, 'Corner Cafe', { category: null })
    await asW(`select public.save_split($1, $2::jsonb)`, [split, JSON.stringify([{ amount: -2000, category_id: W.fun },
                                                                                 { amount: -1000, category_id: W.rent }])])
    expect(await page([booked('n-3', '2026-10-12', -3100, 'Corner Cafe')])).toMatchObject({ possible_match: 0 })
  })

  test('Same payment is refused once the person\'s row met another payment', async () => {
    const { acct, page, booked } = await feed()
    const mine = await typed(acct, '2026-10-11', -2000, 'Corner Cafe')
    await page([booked('m-1', '2026-10-12', -2100, 'Corner Cafe')])
    const bank = (await live(acct)).find((r) => r.id !== mine)!
    expect(await page([booked('m-2', '2026-10-12', -2000, 'Corner Cafe')])).toMatchObject({ matched: 1 })
    // the card shows no row to join any more
    expect(await asW(`select match from public.v_review where transaction_id = $1 and item = 'needs_review'`, [bank.id]))
      .toEqual([{ match: null }])
    expect(await failure(asW(`select public.resolve_possible_match($1, true, $2)`, [bank.id, bank.version])))
      .toHaveProperty('message', expect.stringMatching(/already met another bank payment/))
  })
})

describe('Not the same payment', () => {
  test('the person\'s row gets back what it was, the bank\'s part becomes a row of its own, and no fetch joins them again', async () => {
    const { acct, page, booked } = await feed()
    const mine = await typed(acct, '2026-10-09', -4200, 'Hardware', { memo: 'paint' })
    await page([booked('u-1', '2026-10-12', -4200, 'HARDWARE CO')])
    const met = await get(mine)
    expect(met).toMatchObject({ bank_status: 'booked', cleared: 'cleared', date: '2026-10-12' })
    const [{ r }] = await asW<{ r: { id: string; version: number; new_id: string } }>(
      `select public.unmatch_transaction($1, $2) as r`, [mine, met.version])
    expect(await get(mine)).toMatchObject({ amount: -4200, date: '2026-10-09', cleared: 'uncleared', bank_status: null,
                                            bank_reference: null, memo: 'paint', approved: true, category_id: W.fun })
    expect((await get(mine)).ref).toMatchObject({ kept_apart: expect.arrayContaining([expect.stringContaining(':u-1')]) })
    expect((await get(mine)).ref).not.toHaveProperty('matched')
    expect(await get(r.new_id)).toMatchObject({ amount: -4200, date: '2026-10-12', bank_status: 'booked', cleared: 'cleared',
                                                bank_reference: expect.stringContaining(':u-1'), import_source: 'enable_banking',
                                                approved: false, memo: null })
    expect(await page([booked('u-1', '2026-10-12', -4200, 'HARDWARE CO')])).toMatchObject({ new: 0, duplicate: 1, matched: 0 })
    expect(await live(acct)).toHaveLength(2)
  })

  test('refused on a row nothing joined, on a reconciled row, and on a stale version', async () => {
    const { acct, page, booked } = await feed()
    const plain = await typed(acct, '2026-10-09', -100, 'Kiosk')
    expect(await failure(asW(`select public.unmatch_transaction($1, $2)`, [plain, (await get(plain)).version])))
      .toHaveProperty('message', expect.stringMatching(/no bank payment joined/))
    const mine = await typed(acct, '2026-10-09', -4300, 'Hardware')
    await page([booked('u-2', '2026-10-10', -4300, 'HARDWARE CO')])
    expect(await failure(asW(`select public.unmatch_transaction($1, $2)`, [mine, (await get(mine)).version - 1])))
      .toHaveProperty('code', 'EE409')
    await pg(`update public.transactions set cleared = 'reconciled' where id = $1`, [mine])
    expect(await failure(asW(`select public.unmatch_transaction($1, $2)`, [mine, (await get(mine)).version])))
      .toHaveProperty('message', expect.stringMatching(/reconciled row stays/))
  })
})

describe('Remove and v_review', () => {
  test('any pending row can be removed, not only a stale one; the bank cannot bring it back', async () => {
    const { acct, page } = await feed()
    await page([pending('2026-10-20', -1500, 'PARKING')])
    const [row] = await live(acct)
    const items = await asW<{ item: string; pending: boolean; match: unknown }>(
      `select item, pending, match from public.v_review where transaction_id = $1`, [row!.id])
    expect(items.length).toBeGreaterThan(0)
    expect(items.every((i) => i.pending && i.match === null)).toBe(true)
    await asW(`select public.dismiss_pending($1, $2)`, [row!.id, row!.version])
    expect(await live(acct)).toEqual([])
    expect(await page([pending('2026-10-20', -1500, 'PARKING')])).toMatchObject({ new: 0, duplicate: 1 })
  })

  test('a booked row is not a pending one on v_review', async () => {
    const { acct, page, booked } = await feed()
    await page([booked('v-1', '2026-10-20', -1600, 'PARKING')])
    const [row] = await live(acct)
    const items = await asW<{ pending: boolean }>(`select pending from public.v_review where transaction_id = $1`, [row!.id])
    expect(items.length).toBeGreaterThan(0)
    expect(items.every((i) => i.pending === false)).toBe(true)
  })
})

/** One CSV upload into an account, committed. */
const csv = async (acct: string, rows: Record<string, unknown>[]) => (await asW<{ r: Counts }>(
  `select public.import_rows(gen_random_uuid(), $1::jsonb, true) as r`,
  [JSON.stringify({ account_id: acct, file_name: 'x.csv', today: TODAY, rows })]))[0]!.r
const bankRowOf = async (acct: string, mine: string) => (await live(acct)).find((r) => r.id !== mine)!

describe('a booking meets the row typed for it', () => {
  test('a hold that books under its reference at another amount: the row typed for the final amount takes its place', async () => {
    const { acct, page, booked } = await feed()
    const mine = await typed(acct, '2026-10-12', -23450, 'Hotel Quayside', { memo: 'trip' })
    expect(await page([pending('2026-10-12', -20000, 'HOTEL QUAYSIDE', 'ht-9')])).toMatchObject({ new: 1, possible_match: 0 })
    const hold = await bankRowOf(acct, mine)
    expect(await page([booked('ht-9', '2026-10-13', -23450, 'HOTEL QUAYSIDE')])).toMatchObject({ matched: 1, new: 0 })
    expect(await live(acct)).toEqual([expect.objectContaining({ id: mine, amount: -23450, bank_status: 'booked', cleared: 'cleared',
                                                                 memo: 'trip', approved: true,
                                                                 bank_reference: expect.stringContaining(':ht-9') })])
    expect(await get(hold.id)).toMatchObject({ deleted: true, ref: expect.objectContaining({ joined_into: mine }) })
    expect((await get(mine)).ref).toMatchObject({ matched: { amount: -23450, date: '2026-10-12', how: 'booked' } })
    // the next fetch finds the person's row by the reference
    expect(await page([booked('ht-9', '2026-10-13', -23450, 'HOTEL QUAYSIDE')])).toMatchObject({ new: 0, duplicate: 1 })
  })

  test('a row typed after its pending row arrived: the booking joins them', async () => {
    const { acct, page, booked } = await feed()
    expect(await page([pending('2026-10-14', -6515, 'GROCER STORES 3021')])).toMatchObject({ new: 1 })
    const mine = await typed(acct, '2026-10-14', -6515, 'Grocer', { memo: 'weekly shop' })
    expect(await page([booked('g-9', '2026-10-15', -6515, 'GROCER STORES 3021')])).toMatchObject({ matched: 1, new: 0 })
    expect(await live(acct)).toEqual([expect.objectContaining({ id: mine, bank_status: 'booked', memo: 'weekly shop',
                                                                 bank_reference: expect.stringContaining(':g-9') })])
  })

  test('in one file the booked line keeps the typed row it is closest to; the pending line becomes a row of its own', async () => {
    const { acct } = await feed()
    const mine = await typed(acct, '2026-10-12', -350, 'Coffee Cart')
    expect(await csv(acct, [
      { line: 2, date: '2026-10-12', amount: -350, payee_raw: 'COFFEE CART' },
      { line: 3, date: '2026-10-17', amount: -350, payee_raw: 'COFFEE CART', status: 'pending' }]))
      .toMatchObject({ matched: 1, new: 1, pending: 1 })
    expect(await get(mine)).toMatchObject({ bank_status: 'booked', date: '2026-10-12' })
    expect((await bankRowOf(acct, mine))).toMatchObject({ bank_status: 'pending', date: '2026-10-17' })
  })
})

describe('the person\'s answers hold', () => {
  test('Separate payment holds when the pending amount changes and when it books', async () => {
    const { acct, page, booked } = await feed()
    const mine = await typed(acct, '2026-10-11', -5000, 'Corner Cafe')
    expect(await page([pending('2026-10-12', -5500, 'Corner Cafe', 'sp-1')])).toMatchObject({ possible_match: 1 })
    const bank = await bankRowOf(acct, mine)
    await asW(`select public.resolve_possible_match($1, false, $2)`, [bank.id, bank.version])
    expect((await get(mine)).ref).toMatchObject({ kept_apart: expect.arrayContaining(['ref:sp-1', bank.pending_key]) })
    expect(await page([pending('2026-10-12', -5000, 'Corner Cafe', 'sp-1')])).toMatchObject({ updated: 1, matched: 0 })
    expect(await get(mine)).toMatchObject({ bank_status: null, deleted: false })
    expect(await page([booked('sp-1', '2026-10-13', -5000, 'Corner Cafe')])).toMatchObject({ matched: 1, new: 0 })
    expect(await get(mine)).toMatchObject({ bank_status: null, deleted: false })
    expect(await get(bank.id)).toMatchObject({ bank_status: 'booked', amount: -5000, deleted: false })
  })

  test('Not the same payment after an edit: the bank\'s row has the amount the bank sent', async () => {
    const { acct, page } = await feed()
    const mine = await typed(acct, '2026-10-15', -5000, 'Bistro')
    expect(await page([pending('2026-10-15', -5000, 'BISTRO 4')])).toMatchObject({ matched: 1 })
    await pg(`update public.transactions set amount = -5500 where id = $1`, [mine])
    const [{ r }] = await asW<{ r: { new_id: string } }>(`select public.unmatch_transaction($1, $2) as r`,
      [mine, (await get(mine)).version])
    expect(await get(r.new_id)).toMatchObject({ amount: -5000, bank_status: 'pending' })
    expect(await get(mine)).toMatchObject({ amount: -5000, bank_status: null })
  })

  test('a CSV reverted line gives the typed row back and removes only the bank\'s part', async () => {
    const { acct } = await feed()
    const mine = await typed(acct, '2026-10-12', -2200, 'Chemist', { memo: 'plasters' })
    expect(await csv(acct, [{ line: 2, date: '2026-10-13', amount: -2200, payee_raw: 'CHEMIST 9', status: 'pending' }]))
      .toMatchObject({ matched: 1 })
    expect(await csv(acct, [{ line: 2, date: '2026-10-13', amount: -2200, payee_raw: 'CHEMIST 9', status: 'reverted' }]))
      .toMatchObject({ reverted: 1 })
    expect(await get(mine)).toMatchObject({ deleted: false, bank_status: null, pending_key: null, amount: -2200, date: '2026-10-12',
                                            memo: 'plasters', category_id: W.fun, approved: true })
    expect(await pg(`select pending_key, source_ref ->> 'reverted' as reverted from public.transactions
                     where account_id = $1 and deleted_at is not null`, [acct]))
      .toEqual([{ pending_key: expect.stringContaining(':-2200:'), reverted: 'csv' }])
  })
})

describe('reconciled rows stay as they are', () => {
  test('no question for a reconciled typed row; one reconciled after the question cannot be joined', async () => {
    const { acct, page, booked } = await feed()
    const rec = await typed(acct, '2026-10-11', -5000, 'Corner Cafe')
    await pg(`update public.transactions set cleared = 'reconciled' where id = $1`, [rec])
    expect(await page([booked('rc-0', '2026-10-12', -5500, 'Corner Cafe')])).toMatchObject({ possible_match: 0, new: 1 })
    const later = await typed(acct, '2026-10-11', -3000, 'Corner Cafe')
    expect(await page([booked('rc-1', '2026-10-12', -3200, 'Corner Cafe')])).toMatchObject({ possible_match: 1 })
    const [bank] = await pg<Txn>(`select ${COLS} from public.transactions where source_ref ->> 'match_of' = $1`, [later])
    await pg(`update public.transactions set cleared = 'reconciled' where id = $1`, [later])
    expect(await asW(`select match from public.v_review where transaction_id = $1 and item = 'needs_review'`, [bank!.id]))
      .toEqual([{ match: null }])
    expect(await failure(asW(`select public.resolve_possible_match($1, true, $2)`, [bank!.id, bank!.version])))
      .toHaveProperty('message', expect.stringMatching(/reconciled/))
    expect(await get(later)).toMatchObject({ amount: -3000, bank_status: null })
  })

  test('a reconciled pending row keeps its amount when its reference brings another, and is flagged', async () => {
    const { acct, page, booked } = await feed()
    await page([pending('2026-10-10', -20000, 'HOTEL QUAYSIDE', 'rc-2')])
    const [hold] = await live(acct)
    await pg(`update public.transactions set cleared = 'reconciled' where id = $1`, [hold!.id])
    expect(await page([pending('2026-10-10', -21000, 'HOTEL QUAYSIDE', 'rc-2')])).toMatchObject({ updated: 1, new: 0 })
    expect(await get(hold!.id)).toMatchObject({ amount: -20000, needs_review: 'bank_amount_changed' })
    expect(await page([booked('rc-2', '2026-10-14', -23450, 'HOTEL QUAYSIDE')])).toMatchObject({ matched: 1, new: 0 })
    expect(await get(hold!.id)).toMatchObject({ amount: -20000, bank_status: 'booked', cleared: 'reconciled',
                                                needs_review: 'bank_amount_changed' })
  })
})

describe('transfers and closed accounts', () => {
  test('ending a transfer keeps a side the bank\'s pending payment joined', async () => {
    const { acct, page } = await feed()
    const [{ id: src }] = await asW<{ id: string }>(
      `select public.open_account($1, 'Transfer source', 'checking', true, '2026-01-01', 0, null) as id`, [W.budget])
    const [{ save_transfer: tr }] = await asW<{ save_transfer: string }>(
      `select public.save_transfer($1, null, '2026-10-20', $2, $3, 4000)`, [W.budget, src, acct])
    const [side] = await live(acct)
    expect(await page([pending('2026-10-20', 4000, 'FROM SOURCE')])).toMatchObject({ matched: 1, new: 0 })
    const [out] = await pg<{ id: string; version: number }>(
      `select id, version from public.transactions where transfer_id = $1 and account_id = $2`, [tr, src])
    const [{ r }] = await asW<{ r: { partner_deleted: boolean } }>(`select public.undo_transfer($1, $2) as r`, [out!.id, out!.version])
    expect(r.partner_deleted).toBe(false)
    expect(await get(side!.id)).toMatchObject({ deleted: false, bank_status: 'pending', amount: 4000 })
  })

  test('a new row the import links as a transfer asks no "Same payment" question', async () => {
    const a = await feed()
    const b = await feed()
    await typed(a.acct, '2026-10-15', -5000, 'Savings')
    await b.page([b.booked('tf-1', '2026-10-16', 5200, 'FROM FEED')])
    expect(await a.page([a.booked('tf-2', '2026-10-16', -5200, 'Savings')])).toMatchObject({ transfers: 1, possible_match: 0 })
    const [linked] = await pg<Txn>(`select ${COLS} from public.transactions where bank_reference = $1`, [`eb:${a.hash}:tf-2`])
    expect(linked).toMatchObject({ needs_review: null })
    expect(linked!.ref).not.toHaveProperty('match_of')
  })

  test('Not the same payment and Same payment are refused in a closed account', async () => {
    const { acct, page, booked } = await feed()
    const mine = await typed(acct, '2026-10-09', -4400, 'Hardware')
    await page([booked('cl-1', '2026-10-10', -4400, 'HARDWARE CO')])
    const other = await typed(acct, '2026-10-09', -1000, 'Corner Cafe')
    expect(await page([booked('cl-2', '2026-10-10', -1100, 'Corner Cafe')])).toMatchObject({ possible_match: 1 })
    const [bank] = await pg<Txn>(`select ${COLS} from public.transactions where source_ref ->> 'match_of' = $1`, [other])
    await typed(acct, '2026-10-01', 6500, 'Top-up')  // an account closes at zero
    await pg(`update public.accounts set closed_at = now() where id = $1`, [acct])
    expect(await failure(asW(`select public.unmatch_transaction($1, $2)`, [mine, (await get(mine)).version])))
      .toHaveProperty('message', expect.stringMatching(/closed account/))
    expect(await failure(asW(`select public.resolve_possible_match($1, true, $2)`, [bank!.id, bank!.version])))
      .toHaveProperty('message', expect.stringMatching(/closed account/))
  })
})

// Last: the migration's data step runs over the whole database.
describe('the migration\'s data step', () => {
  const sql = readFileSync(new URL('../../supabase/migrations/20261026120000_smooth_matching.sql', import.meta.url), 'utf8')
  const dataStep = sql.slice(sql.indexOf('-- 6. Data'), sql.indexOf('-- 7. Grants'))

  test('a hold the booked row carries goes, its category, memo and approval move; two pending rows of one batch stay', async () => {
    const { acct, page, booked } = await feed()
    await page([booked('dd-1', '2026-10-21', -649, 'EV CHARGE CO')])
    await page([pending('2026-10-20', -4000, 'EV CHARGE CO', 'dd-1')])
    await page([pending('2026-10-19', -100, 'KIOSK', 'twin'), pending('2026-10-19', -200, 'KIOSK', 'twin')])
    // as the rows were before the migration: no pending_ref, the person's edits on the hold
    await pg(`update public.transactions set source_ref = source_ref - 'pending_ref' where account_id = $1`, [acct])
    await pg(`update public.transactions set category_id = $2, memo = 'charger', approved = true
              where account_id = $1 and amount = -4000`, [acct, W.fun])
    await pg(`update public.transactions set category_id = null, approved = false where account_id = $1 and amount = -649`, [acct])
    await db.exec(dataStep)
    const rows = await live(acct)
    expect(rows.map((r) => [r.amount, r.bank_status])).toEqual([[-200, 'pending'], [-100, 'pending'], [-649, 'booked']])
    expect(rows[2]).toMatchObject({ category_id: W.fun, memo: 'charger', approved: true })
    const hold = (await pg<Txn>(`select ${COLS} from public.transactions where account_id = $1 and amount = -4000`, [acct]))[0]!
    expect(hold).toMatchObject({ deleted: true, ref: expect.objectContaining({ reverted: 'superseded', pending_ref: 'dd-1' }) })
  })
})
