// Transfers in the payee field (2026-10-25; docs/bank-sync.md §7 "Transfers in the payee field",
// §4 step 3; budget-rules.md §5 "Ending a transfer", Example 51; data-model.md §4):
// transfer_partners(), set_transfer(), undo_transfer(), delete_transaction() keeping a side the
// bank confirmed (a bank or CSV row, pending too, or a YNAB row YNAB had from the bank), and
// import_rows() claiming a transfer side the app made, not yet confirmed, within ±4 days. Since
// 2026-10-26 (rules §6 "A transfer line ends like a transfer", Example 52) save_split() ends a
// transfer line it removes, turns into a category line or moves the same way.
// Bank rows are invented; a "bank row" here is a row with an eb: reference, as an import leaves it.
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

const pg = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows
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

let nAcct = 0
/** A fresh account in W, so tests never share rows. */
async function account(opts: { onBudget?: boolean; currency?: string } = {}) {
  nAcct += 1
  const [{ id }] = await asW<{ id: string }>(
    `select public.open_account($1, $2, $3, $4, '2026-01-01', 0, $5) as id`,
    [W.budget, `Account ${nAcct}`, opts.onBudget === false ? 'investment' : 'checking', opts.onBudget ?? true, opts.currency ?? null])
  return id
}
let nRef = 0
/** A plain row: typed by hand, or (bank) as an import leaves it, with a bank date and an eb: reference. */
async function row(accountId: string, date: string, amount: number, opts: { bank?: boolean; bankDate?: string; payee?: string;
  category?: string | null; pending?: boolean; cleared?: string; approved?: boolean; needsReview?: string } = {}) {
  nRef += 1
  const bank = opts.bank ?? false
  const [{ id }] = await pg<{ id: string }>(
    `insert into public.transactions (budget_id, account_id, date, amount, category_id, cleared, approved, import_source,
                                      bank_reference, bank_date, bank_status, bank_payee_raw, needs_review)
     values ($1, $2, $3, $4, $5, $6::public.cleared_state, $7, $8::public.import_source, $9, $10, $11, $12, $13) returning id`,
    [W.budget, accountId, date, amount, opts.category ?? null, opts.cleared ?? (bank ? 'cleared' : 'uncleared'), opts.approved ?? false,
     bank ? 'enable_banking' : 'manual', bank && !opts.pending ? `eb:h-tp:${nRef}` : null, bank ? (opts.bankDate ?? date) : null,
     bank ? (opts.pending ? 'pending' : 'booked') : null, opts.payee ?? null, opts.needsReview ?? null])
  return id
}
interface Got {
  id: string; account_id: string; date: string; amount: number; transfer_id: string | null; category_id: string | null
  memo: string | null; cleared: string; approved: boolean; import_source: string; deleted: boolean; version: number
  needs_review: string | null
}
const get = async (id: string) => (await pg<Got>(
  `select id, account_id, date::text, amount::int, transfer_id, category_id, memo, cleared::text, approved, import_source::text,
          deleted_at is not null as deleted, version, needs_review
   from public.transactions where id = $1`, [id]))[0]!
const sideIn = async (transferId: string, accountId: string) => (await pg<Got>(
  `select id, account_id, date::text, amount::int, transfer_id, category_id, memo, cleared::text, approved, import_source::text,
          deleted_at is not null as deleted, version, needs_review
   from public.transactions where transfer_id = $1 and account_id = $2`, [transferId, accountId]))[0]
const version = async (id: string) => (await get(id)).version

type SetResult = { transfer_id: string; partner_id: string; created: boolean; version: number }
const setTransfer = async (txn: string, accountId: string, opts: { partner?: string; category?: string | null; other?: number;
  version?: number } = {}) => (await asW<{ r: SetResult }>(
  `select public.set_transfer($1, $2, $3, $4, $5, $6) as r`,
  [txn, opts.version ?? await version(txn), accountId, opts.partner ?? null, opts.category ?? null, opts.other ?? null]))[0]!.r
type UndoResult = { version: number; date: string; partner_id: string; partner_deleted: boolean }
const undo = async (txn: string, v?: number) => (await asW<{ r: UndoResult }>(
  `select public.undo_transfer($1, $2) as r`, [txn, v ?? await version(txn)]))[0]!.r
type Ended = { partner_id: string; account_id: string; account_name: string; partner_deleted: boolean }
const saveSplit = async (txn: string, lines: Record<string, unknown>[]) => (await asW<{ r: { id: string; ended: Ended[] } }>(
  `select public.save_split($1, $2::jsonb) as r`, [txn, JSON.stringify(lines)]))[0]!.r
const linesOf = (txn: string) => pg<{ id: string; category_id: string | null; transfer_id: string | null }>(
  `select id, category_id, transfer_id from public.transaction_lines where transaction_id = $1 order by sort_order`, [txn])
/** The other side of a split's transfer line. */
const lineSide = async (transferId: string) =>
  (await pg<{ id: string }>(`select id from public.transactions where transfer_id = $1`, [transferId]))[0]!.id
const nameOf = async (accountId: string) =>
  (await pg<{ name: string }>(`select name from public.accounts where id = $1`, [accountId]))[0]!.name

describe('transfer_partners', () => {
  test('rows in the other open accounts: the opposite amount, ±4 days, booked, pending or typed by hand', async () => {
    const ptsb = await account()
    const revolut = await account()
    const closed = await account()
    const usd = await account({ currency: 'USD' })
    const top = await row(revolut, '2026-10-03', 15000, { bank: true, payee: 'Apple Pay Top-Up' })
    const near = await row(ptsb, '2026-10-06', -15000, { bank: true, payee: 'VPP REVOLUT', category: W.fun })
    const pendingOne = await row(ptsb, '2026-10-04', -15000, { bank: true, pending: true })
    const byHand = await row(ptsb, '2026-10-01', -15000)
    await row(ptsb, '2026-10-08', -15000, { bank: true }) // five days: out
    await row(ptsb, '2026-10-03', -14999, { bank: true }) // another amount: out
    await row(revolut, '2026-10-03', -15000, { bank: true }) // its own account: out
    await row(closed, '2026-10-03', -15000)
    await row(closed, '2026-09-01', 15000) // a closed account's balance is zero
    await pg(`update public.accounts set closed_at = now() where id = $1`, [closed])
    await row(usd, '2026-10-03', -15000, { bank: true }) // another currency: fx_transfer_candidates' instead
    const linked = await row(ptsb, '2026-10-03', -15000, { bank: true })
    await setTransfer(linked, await account())
    const got = await asW<Record<string, unknown>>(
      `select id, account_id, amount::int, category_name, pending, from_bank from public.transfer_partners($1)`, [top])
    expect(got).toEqual([
      { id: pendingOne, account_id: ptsb, amount: -15000, category_name: null, pending: true, from_bank: true },
      { id: byHand, account_id: ptsb, amount: -15000, category_name: null, pending: false, from_bank: false },
      { id: near, account_id: ptsb, amount: -15000, category_name: 'Fun', pending: false, from_bank: true },
    ])
  })

  test('with the edit form\'s amount and date in place of the saved ones', async () => {
    const a = await account()
    const b = await account()
    const r = await row(a, '2026-10-10', -4550)
    const fifty = await row(b, '2026-10-20', 5000, { bank: true })
    await row(b, '2026-10-10', 4550, { bank: true })
    const ids = async (sql: string, params: unknown[]) => (await asW<{ id: string }>(sql, params)).map((x) => x.id)
    expect(await ids(`select id from public.transfer_partners($1, $2, $3)`, [r, -5000, '2026-10-19'])).toEqual([fifty])
    expect(await ids(`select id from public.transfer_partners($1, $2)`, [r, -5000])).toEqual([])
  })

  test('a member reads it, and that person\'s Claude; another budget\'s row is refused', async () => {
    const a = await account()
    const id = await row(a, '2026-10-03', -500)
    expect(await asClaude(db, 'claude_m1', async (tx) => (await tx.query(`select * from public.transfer_partners($1)`, [id])).rows))
      .toEqual([])
    expect(await failure(asUser(db, world.users.s, (tx) => tx.query(`select * from public.transfer_partners($1)`, [id]))))
      .toHaveProperty('message', expect.stringMatching(/no live transaction/))
    expect(S.budget).not.toBe(W.budget)
  })
})

describe('set_transfer', () => {
  test('links a partner: the outflow\'s date wins, the other date goes in the memo, both approved, no categories', async () => {
    const ptsb = await account()
    const revolut = await account()
    const top = await row(revolut, '2026-10-03', 15000, { bank: true, category: W.fun, needsReview: 'transfer_ambiguous' })
    const card = await row(ptsb, '2026-10-06', -15000, { bank: true, category: W.rent })
    const r = await setTransfer(top, ptsb, { partner: card })
    expect(r).toMatchObject({ partner_id: card, created: false, version: await version(top) })
    expect(await get(top)).toMatchObject({ transfer_id: r.transfer_id, date: '2026-10-06', memo: '(dated 2026-10-03)',
                                           category_id: null, approved: true, needs_review: null })
    expect(await get(card)).toMatchObject({ transfer_id: r.transfer_id, date: '2026-10-06', memo: null, category_id: null, approved: true })
  })

  test('with no partner, creates the other side there: typed by hand, uncleared, the opposite amount, the row\'s date', async () => {
    const ptsb = await account()
    const cash = await account()
    const atm = await row(ptsb, '2026-10-10', -5000, { bank: true, category: W.fun })
    const r = await setTransfer(atm, cash)
    expect(r.created).toBe(true)
    expect(await get(r.partner_id)).toMatchObject({ account_id: cash, date: '2026-10-10', amount: 5000, transfer_id: r.transfer_id,
                                                    cleared: 'uncleared', approved: true, import_source: 'manual', category_id: null })
    expect(await get(atm)).toMatchObject({ transfer_id: r.transfer_id, category_id: null, approved: true })
  })

  test('to or from a tracking account: the category goes on the budget side, and only there', async () => {
    const ptsb = await account()
    const broker = await account({ onBudget: false })
    const buy = await row(ptsb, '2026-10-12', -20000, { bank: true })
    expect(await failure(setTransfer(buy, await account(), { category: W.fun })))
      .toHaveProperty('message', expect.stringMatching(/only a transfer between an on-budget and an off-budget account has a category/))
    const r = await setTransfer(buy, broker, { category: W.fun })
    expect(await get(buy)).toMatchObject({ category_id: W.fun })
    expect(await get(r.partner_id)).toMatchObject({ account_id: broker, amount: 20000, category_id: null })
    // from the tracking side: the category still lands on the budget side
    const sell = await row(broker, '2026-10-13', -3000)
    const r2 = await setTransfer(sell, ptsb, { category: W.rent })
    expect(await get(r2.partner_id)).toMatchObject({ account_id: ptsb, amount: 3000, category_id: W.rent })
    expect(await get(sell)).toMatchObject({ category_id: null })
  })

  test('across currencies: p_other_amount says what moves there', async () => {
    const eur = await account()
    const usd = await account({ currency: 'USD' })
    await pg(`insert into public.fx_rates (date, currency, rate_micro) values ('2026-10-14', 'USD', 1100000) on conflict do nothing`)
    const out = await row(eur, '2026-10-14', -10000)
    expect(await failure(setTransfer(out, usd))).toHaveProperty('message', expect.stringMatching(/say what moves in the USD account/))
    const r = await setTransfer(out, usd, { other: 10850 })
    expect(await get(r.partner_id)).toMatchObject({ account_id: usd, amount: 10850 })
    const [b] = await pg<{ out_b: number; in_b: number }>(
      `select (select amount_budget::int from public.transactions where id = $1) as out_b,
              (select amount_budget::int from public.transactions where id = $2) as in_b`, [out, r.partner_id])
    expect(b).toEqual({ out_b: -10000, in_b: 10000 })
  })

  test('refused: a stale version, its own account, a closed account, a partner elsewhere or of another amount', async () => {
    const a = await account()
    const b = await account()
    const c = await account()
    const id = await row(a, '2026-10-15', -700)
    expect(await failure(setTransfer(id, b, { version: 0 }))).toHaveProperty('code', 'EE409')
    expect(await failure(setTransfer(id, a))).toHaveProperty('message', expect.stringMatching(/never joins an account to itself/))
    const wrongAccount = await row(c, '2026-10-15', 700)
    expect(await failure(setTransfer(id, b, { partner: wrongAccount })))
      .toHaveProperty('message', expect.stringMatching(/not in the account chosen/))
    const wrongAmount = await row(b, '2026-10-15', 701)
    expect(await failure(setTransfer(id, b, { partner: wrongAmount }))).toHaveProperty('message', expect.stringMatching(/equal and opposite/))
    const shut = await account()
    await pg(`update public.accounts set closed_at = now() where id = $1`, [shut])
    expect(await failure(setTransfer(id, shut))).toHaveProperty('message', expect.stringMatching(/is closed/))
    expect(await failure(asClaude(db, 'claude_m1', (tx) => tx.query(`select public.set_transfer($1, 1, $2)`, [id, b]))))
      .toHaveProperty('message', expect.stringMatching(/permission denied/))
  })

  test('the same transfer again only takes the category; another account moves it there', async () => {
    const ptsb = await account()
    const revolut = await account()
    const broker = await account({ onBudget: false })
    const out = await row(ptsb, '2026-08-28', -27000, { bank: true })
    const first = await setTransfer(out, revolut)
    expect(await setTransfer(out, revolut)).toMatchObject({ transfer_id: first.transfer_id, partner_id: first.partner_id, created: false })
    // the money went to the broker instead: the made-up Revolut side goes, a broker side is made
    const moved = await setTransfer(out, broker, { category: W.fun })
    expect(await get(first.partner_id)).toMatchObject({ deleted: true })
    expect(moved.created).toBe(true)
    expect(await get(out)).toMatchObject({ transfer_id: moved.transfer_id, category_id: W.fun })
    expect(await sideIn(moved.transfer_id, broker)).toMatchObject({ amount: 27000 })
  })
})

describe('undo_transfer (rules §5 "Ending a transfer")', () => {
  test('from the bank\'s side: the side only the transfer made is deleted, the row is plain again', async () => {
    const ptsb = await account()
    const revolut = await account()
    const out = await row(ptsb, '2026-08-28', -27000, { bank: true })
    const r = await setTransfer(out, revolut)
    const u = await undo(out)
    expect(u).toMatchObject({ partner_id: r.partner_id, partner_deleted: true, date: '2026-08-28', version: await version(out) })
    expect(await get(out)).toMatchObject({ transfer_id: null, deleted: false, category_id: null })
    expect(await get(r.partner_id)).toMatchObject({ deleted: true })
    expect(await pg(`select 1 from public.transfers where id = $1`, [r.transfer_id])).toEqual([])
  })

  test('from the made-up side: the bank\'s row stays, plain, with its own date back and the memo note gone', async () => {
    const ptsb = await account()
    const revolut = await account()
    const top = await row(revolut, '2026-10-03', 15000, { bank: true })
    const card = await row(ptsb, '2026-10-06', -15000, { bank: true })
    const linked = await setTransfer(top, ptsb, { partner: card })
    expect(await get(top)).toMatchObject({ date: '2026-10-06', memo: '(dated 2026-10-03)' })
    // both came from the bank: ending it from either side keeps both
    expect(await undo(card)).toMatchObject({ partner_id: top, partner_deleted: false })
    expect(await get(top)).toMatchObject({ transfer_id: null, deleted: false, date: '2026-10-03', memo: null })
    expect(await get(card)).toMatchObject({ transfer_id: null, deleted: false, date: '2026-10-06' })
    expect(linked.transfer_id).toBeTruthy()
    // a side typed by hand and ended from itself stays too (it is the person's row); the bank's side stays
    const hand = await row(revolut, '2026-10-20', 900, { approved: true })
    const bankOut = await row(ptsb, '2026-10-18', -900, { bank: true, bankDate: '2026-10-18' })
    await setTransfer(hand, ptsb, { partner: bankOut })
    expect(await get(hand)).toMatchObject({ date: '2026-10-18', memo: '(dated 2026-10-20)' })
    expect(await undo(hand)).toMatchObject({ partner_deleted: false, date: '2026-10-20' })
    expect(await get(bankOut)).toMatchObject({ transfer_id: null, deleted: false, date: '2026-10-18' })
  })

  test('a reconciled side is kept and keeps its date; a CSV row counts as confirmed', async () => {
    const a = await account()
    const b = await account()
    const out = await row(a, '2026-09-01', -1000, { bank: true })
    const r = await setTransfer(out, b)
    await pg(`update public.transactions set cleared = 'reconciled' where id = $1`, [r.partner_id])
    expect(await undo(out)).toMatchObject({ partner_deleted: false })
    expect(await get(r.partner_id)).toMatchObject({ deleted: false, transfer_id: null, cleared: 'reconciled' })
    const csvOut = await row(a, '2026-09-02', -1100)
    const csvIn = await row(b, '2026-09-02', 1100)
    await pg(`update public.transactions set source_id = 'csv:' || account_id || ':2026-09-02:1100:x:1', import_source = 'csv'
              where id = $1`, [csvIn])
    await setTransfer(csvOut, b, { partner: csvIn })
    expect(await undo(csvOut)).toMatchObject({ partner_id: csvIn, partner_deleted: false })
  })

  test('confirmed also means: a pending bank or CSV row, and a YNAB row YNAB had from the bank (its import id)', async () => {
    const a = await account()
    const b = await account()
    const pendingIn = await row(b, '2026-10-20', 5000, { bank: true, pending: true })
    const out = await row(a, '2026-10-20', -5000)
    await setTransfer(out, b, { partner: pendingIn })
    expect(await undo(out)).toMatchObject({ partner_id: pendingIn, partner_deleted: false })
    expect(await get(pendingIn)).toMatchObject({ deleted: false, transfer_id: null })
    // migrated from YNAB: the side YNAB imported from the bank stays, the one YNAB made for the transfer goes
    const migrated = async (importId: string | null) => {
      const [{ id: t }] = await pg<{ id: string }>(
        `insert into public.transfers (budget_id, date) values ($1, '2025-03-03') returning id`, [W.budget])
      const [x, y] = await pg<{ id: string }>(
        `insert into public.transactions (budget_id, account_id, date, amount, transfer_id, cleared, approved, import_source,
                                          source_id, source_ref)
         values ($1, $2, '2025-03-03', -20000, $4, 'cleared', true, 'ynab', 'ynab:' || gen_random_uuid(),
                 '{"import_id": "YNAB:-20000:2025-03-03:1"}'),
                ($1, $3, '2025-03-03', 20000, $4, 'uncleared', true, 'ynab', 'ynab:' || gen_random_uuid(), $5::jsonb)
         returning id`, [W.budget, a, b, t, importId ? JSON.stringify({ import_id: importId }) : null])
      return { out: x!.id, in: y!.id }
    }
    const both = await migrated('YNAB:20000:2025-03-03:1')
    expect(await undo(both.in)).toMatchObject({ partner_id: both.out, partner_deleted: false })
    expect(await get(both.out)).toMatchObject({ deleted: false })
    const one = await migrated(null)
    expect(await undo(one.out)).toMatchObject({ partner_id: one.in, partner_deleted: true })
  })

  test('a date the person gave a row stays when the transfer ends; a closed account\'s side refuses', async () => {
    const a = await account()
    const b = await account()
    // a bank row moved to the month before by hand, then linked as the outflow (its date wins)
    const out = await row(a, '2026-11-02', -800, { bank: true })
    await pg(`update public.transactions set date = '2026-10-31' where id = $1`, [out])
    const inn = await row(b, '2026-10-31', 800)
    await setTransfer(out, b, { partner: inn })
    expect(await undo(inn)).toMatchObject({ partner_deleted: false })
    expect(await get(out)).toMatchObject({ date: '2026-10-31', transfer_id: null })
    // the other side's account is closed: its balance cannot change
    const c = await account()
    const d = await account()
    const side = await row(c, '2026-09-10', -1200)
    const r = await setTransfer(side, d)
    await row(d, '2026-09-11', -1200) // the closed account's balance is zero
    await pg(`update public.accounts set closed_at = now() where id = $1`, [d])
    expect(await failure(undo(side))).toHaveProperty('message', expect.stringMatching(/closed account/))
    expect(await get(r.partner_id)).toMatchObject({ deleted: false })
  })

  test('refused: not a transfer, a stale version, a split\'s transfer line, Claude', async () => {
    const a = await account()
    const b = await account()
    const plain = await row(a, '2026-09-05', -300)
    expect(await failure(undo(plain))).toHaveProperty('message', expect.stringMatching(/not a transfer/))
    const r = await setTransfer(plain, b)
    expect(await failure(undo(plain, 0))).toHaveProperty('code', 'EE409')
    expect(await failure(asClaude(db, 'claude_m1', (tx) => tx.query(`select public.undo_transfer($1, 1)`, [plain]))))
      .toHaveProperty('message', expect.stringMatching(/permission denied/))
    const split = await row(a, '2026-09-06', -1000)
    await asW(`select public.save_split($1, $2::jsonb)`, [split, JSON.stringify([
      { amount: -400, category_id: W.fun }, { amount: -600, transfer_account_id: b }])])
    const [lineSide] = await pg<{ id: string }>(
      `select t.id from public.transactions t join public.transaction_lines l on l.transfer_id = t.transfer_id
       where l.transaction_id = $1`, [split])
    expect(await failure(undo(lineSide!.id))).toHaveProperty('message', expect.stringMatching(/edit the split/))
    expect(r.created).toBe(true)
  })
})

describe('delete_transaction keeps a side the bank confirmed', () => {
  test('both typed by hand: both go (Example 18); the other side from the bank: it stays, plain', async () => {
    const a = await account()
    const b = await account()
    const [{ save_transfer: tr }] = await asW<{ save_transfer: string }>(
      `select public.save_transfer($1, null, '2026-10-20', $2, $3, 4000)`, [W.budget, a, b])
    const out = (await sideIn(tr, a))!
    expect(await asW(`select public.delete_transaction($1, $2) as n`, [out.id, out.version])).toEqual([{ n: 2 }])
    expect(await pg(`select count(*)::int as n from public.transactions where transfer_id = $1 and deleted_at is null`, [tr]))
      .toEqual([{ n: 0 }])
    // the bank's row on the other side stays when the made-up side is deleted
    const bankIn = await row(b, '2026-10-21', 2500, { bank: true })
    const r = await setTransfer(bankIn, a)
    const made = await get(r.partner_id)
    expect(await asW(`select public.delete_transaction($1, $2) as n`, [made.id, made.version])).toEqual([{ n: 1 }])
    expect(await get(bankIn)).toMatchObject({ deleted: false, transfer_id: null, category_id: null })
    expect(await get(made.id)).toMatchObject({ deleted: true })
  })
})

describe('save_split ends a transfer line like a transfer (rules §6, Example 52)', () => {
  test('a removed line: the side only the transfer made is deleted, the bank\'s stays as a plain row; the result says which', async () => {
    const a = await account()
    const b = await account()
    const c = await account()
    const split = await row(a, '2026-11-02', -10000, { bank: true })
    await saveSplit(split, [{ amount: -2000, category_id: W.fun }, { amount: -3000, transfer_account_id: b },
      { amount: -5000, transfer_account_id: c }])
    const [fun, toB, toC] = await linesOf(split)
    const made = await lineSide(toB!.transfer_id!)
    const fromBank = await lineSide(toC!.transfer_id!)
    await pg(`update public.transactions set bank_reference = 'eb:h-tp:split-c', bank_date = date, bank_status = 'booked',
              import_source = 'enable_banking', cleared = 'cleared' where id = $1`, [fromBank])
    const r = await saveSplit(split, [{ id: fun!.id, amount: -2000, category_id: W.fun }, { amount: -8000, category_id: W.rent }])
    expect(r).toEqual({ id: split, ended: [
      { partner_id: made, account_id: b, account_name: await nameOf(b), partner_deleted: true },
      { partner_id: fromBank, account_id: c, account_name: await nameOf(c), partner_deleted: false },
    ] })
    expect(await get(made)).toMatchObject({ deleted: true })
    expect(await get(fromBank)).toMatchObject({ deleted: false, transfer_id: null, category_id: null, amount: 5000, cleared: 'cleared' })
    expect(await pg(`select count(*)::int as n from public.transfers where id = any($1)`, [[toB!.transfer_id, toC!.transfer_id]]))
      .toEqual([{ n: 0 }])
    expect((await linesOf(split)).map((l) => l.transfer_id)).toEqual([null, null])
  })

  test('two lines to one account: each side goes or stays on its own', async () => {
    const a = await account()
    const b = await account()
    const split = await row(a, '2026-11-08', -6000)
    await saveSplit(split, [{ amount: -1000, category_id: W.fun }, { amount: -2000, transfer_account_id: b },
      { amount: -3000, transfer_account_id: b }])
    const [fun, first, second] = await linesOf(split)
    const made = await lineSide(first!.transfer_id!)
    const fromBank = await lineSide(second!.transfer_id!)
    await pg(`update public.transactions set bank_reference = 'eb:h-tp:split-two', bank_date = date, bank_status = 'booked',
              import_source = 'enable_banking' where id = $1`, [fromBank])
    const r = await saveSplit(split, [{ id: fun!.id, amount: -1000, category_id: W.fun }, { amount: -5000, category_id: W.rent }])
    expect(r.ended.map((e) => [e.partner_id, e.account_id, e.partner_deleted])).toEqual([[made, b, true], [fromBank, b, false]])
    expect(await get(made)).toMatchObject({ deleted: true })
    expect(await get(fromBank)).toMatchObject({ deleted: false, transfer_id: null, amount: 3000 })
  })

  test('a line that stops being a transfer, or the split undone, ends it the same way: a CSV or pending side stays', async () => {
    const a = await account()
    const b = await account()
    const split = await row(a, '2026-11-03', -10000)
    await saveSplit(split, [{ amount: -4000, category_id: W.fun }, { amount: -6000, transfer_account_id: b }])
    const [fun, xfer] = await linesOf(split)
    const csvSide = await lineSide(xfer!.transfer_id!)
    await pg(`update public.transactions set import_source = 'csv', source_id = 'csv:h-tp:1' where id = $1`, [csvSide])
    const r = await saveSplit(split, [{ id: fun!.id, amount: -4000, category_id: W.fun },
      { id: xfer!.id, amount: -6000, category_id: W.rent }])
    expect(r.ended).toEqual([expect.objectContaining({ partner_id: csvSide, partner_deleted: false })])
    expect(await linesOf(split)).toEqual([{ id: fun!.id, category_id: W.fun, transfer_id: null },
      { id: xfer!.id, category_id: W.rent, transfer_id: null }])
    expect(await get(csvSide)).toMatchObject({ deleted: false, transfer_id: null })

    const other = await row(a, '2026-11-04', -3000)
    await saveSplit(other, [{ amount: -1000, category_id: W.fun }, { amount: -2000, transfer_account_id: b }])
    const pendingSide = await lineSide((await linesOf(other))[1]!.transfer_id!)
    await pg(`update public.transactions set import_source = 'enable_banking', bank_status = 'pending' where id = $1`, [pendingSide])
    expect((await saveSplit(other, [])).ended).toEqual([expect.objectContaining({ partner_id: pendingSide, partner_deleted: false })])
    expect(await linesOf(other)).toEqual([])
    expect(await get(pendingSide)).toMatchObject({ deleted: false, transfer_id: null })
  })

  test('a line moved to another account: the old side goes or stays by the same rule, a new one is made there', async () => {
    const a = await account()
    const b = await account()
    const c = await account()
    const split = await row(a, '2026-11-05', -5000)
    await saveSplit(split, [{ amount: -1000, category_id: W.fun }, { amount: -4000, transfer_account_id: b }])
    const [fun, xfer] = await linesOf(split)
    const old = await lineSide(xfer!.transfer_id!)
    const r = await saveSplit(split, [{ id: fun!.id, amount: -1000, category_id: W.fun },
      { id: xfer!.id, amount: -4000, transfer_account_id: c }])
    expect(r.ended).toEqual([expect.objectContaining({ partner_id: old, account_id: b, partner_deleted: true })])
    const moved = (await linesOf(split))[1]!
    expect(moved.transfer_id).not.toBe(xfer!.transfer_id)
    expect(await get(await lineSide(moved.transfer_id!))).toMatchObject({ account_id: c, amount: 4000, import_source: 'manual' })
    // kept while it still goes to the same account, whoever made the other side
    expect((await saveSplit(split, [{ id: fun!.id, amount: -1000, category_id: W.fun },
      { id: xfer!.id, amount: -4000, transfer_account_id: c }])).ended).toEqual([])
  })

  test('refused while the other side is in a closed account; nothing changes', async () => {
    const a = await account()
    const d = await account()
    const e = await account()
    const split = await row(a, '2026-11-06', -5000)
    await saveSplit(split, [{ amount: -2000, category_id: W.fun }, { amount: -3000, transfer_account_id: d }])
    const [fun, xfer] = await linesOf(split)
    const side = await lineSide(xfer!.transfer_id!)
    await row(d, '2026-11-07', -3000) // the closed account's balance is zero
    await pg(`update public.accounts set closed_at = now() where id = $1`, [d])
    for (const lines of [[{ id: fun!.id, amount: -2000, category_id: W.fun }, { amount: -3000, category_id: W.rent }],
                         [{ id: fun!.id, amount: -2000, category_id: W.fun }, { id: xfer!.id, amount: -3000, transfer_account_id: e }],
                         []]) {
      expect(await failure(saveSplit(split, lines))).toHaveProperty('message', expect.stringMatching(/closed account/))
    }
    expect(await linesOf(split)).toEqual([{ id: fun!.id, category_id: W.fun, transfer_id: null },
      { id: xfer!.id, category_id: null, transfer_id: xfer!.transfer_id }])
    expect(await get(side)).toMatchObject({ deleted: false, transfer_id: xfer!.transfer_id })
  })
})

describe('import_rows claims a transfer side the app made within ±4 days', () => {
  const TODAY = '2026-10-22'
  const svc = <T = unknown>(name: string, args: Record<string, unknown>) => rpcAsService<T>(db, name, args)
  async function mapped(hash: string) {
    const [{ id: connection }] = await pg<{ id: string }>(
      `insert into public.bank_connections (owner_user_id, eb_application_id, key_secret_name, aspsp_name)
       values ($1, gen_random_uuid(), 'EB_SANDBOX_KEY_B64', 'Mock ASPSP') returning id`, [world.users.w])
    const stored = await svc<{ run_id: string; state: { accounts: { id: string }[] } }>('eb_store_session', {
      p_connection: connection, p_session_id: `session-${hash}`, p_valid_until: '2027-04-20T00:00:00Z',
      p_accounts: [{ uid: `uid-${hash}`, identification_hash: hash, name: 'Feed', iban_masked: 'IE00…0001', currency: 'EUR' }],
      p_psu: { ip: '192.0.2.10', user_agent: 'Mozilla/5.0 (test)' },
    })
    const lease = (await svc<{ state: { lease: string } }>('eb_run_resume', { p_run: stored.run_id, p_state: stored.state })).state.lease
    const acct = await account()
    const feed = stored.state.accounts[0]!.id
    await asW(`select public.map_bank_account($1, $2)`, [feed, acct])
    const page = (date: string, amount: number, ref: string, payee: string) => svc<Record<string, number>>('eb_import_rows', {
      p_run: stored.run_id, p_lease: lease, p_bank_account: feed, p_today: TODAY,
      p_rows: [{ date, amount, status: 'booked', currency: 'EUR', payee_raw: payee, bank_reference: `eb:${hash}:${ref}`,
                 entry_reference: ref, raw: { entry_reference: ref, status: 'BOOK' } }],
    })
    return { acct, page }
  }

  test('the bank books the other leg three days later: it takes the made side\'s place, nothing is inserted', async () => {
    const { acct: ptsb, page } = await mapped('h-claim-transfer')
    const revolut = await account()
    const top = await row(revolut, '2026-10-03', 15000, { bank: true })
    const r = await setTransfer(top, ptsb)
    expect(await page('2026-10-06', -15000, 'ct-1', 'VPP REVOLUT')).toMatchObject({ matched: 1, new: 0 })
    const live = await pg<{ id: string; date: string; bank_date: string; transfer_id: string; cleared: string; bank_reference: string }>(
      `select id, date::text, bank_date::text, transfer_id, cleared::text, bank_reference from public.transactions
       where account_id = $1 and deleted_at is null and kind = 'normal'`, [ptsb])
    expect(live).toEqual([{ id: r.partner_id, date: '2026-10-03', bank_date: '2026-10-06', transfer_id: r.transfer_id,
                            cleared: 'cleared', bank_reference: 'eb:h-claim-transfer:ct-1' }])
    // once the bank confirmed it, ending the transfer keeps it
    expect(await undo(top)).toMatchObject({ partner_deleted: false })
    // and it keeps the date it had: only a "(dated …)" note gives a side another date back
    expect(await get(r.partner_id)).toMatchObject({ deleted: false, date: '2026-10-03' })
  })

  test('a split line\'s other side the bank booked stays when the line is removed (Example 52)', async () => {
    const { acct: ptsb, page } = await mapped('h-claim-split')
    const revolut = await account()
    const split = await row(revolut, '2026-10-03', -20000, { bank: true })
    await saveSplit(split, [{ amount: -5000, category_id: W.fun }, { amount: -15000, transfer_account_id: ptsb }])
    const [fun, xfer] = await linesOf(split)
    const side = await lineSide(xfer!.transfer_id!)
    expect(await page('2026-10-05', 15000, 'cs-1', 'REVOLUT TOP-UP')).toMatchObject({ matched: 1, new: 0 })
    const r = await saveSplit(split, [{ id: fun!.id, amount: -5000, category_id: W.fun }, { amount: -15000, category_id: W.rent }])
    expect(r.ended).toEqual([expect.objectContaining({ partner_id: side, account_id: ptsb, partner_deleted: false })])
    expect(await get(side)).toMatchObject({ deleted: false, transfer_id: null, amount: 15000, date: '2026-10-03' })
  })

  test('a CSV row three days from a made side the bank already confirmed is a row of its own', async () => {
    const acct = await account()
    const other = await account()
    const src = await row(other, '2026-10-01', 7000)
    const r = await setTransfer(src, acct)
    await pg(`update public.transactions set bank_reference = 'eb:h-tp:confirmed', bank_date = '2026-10-01',
              bank_status = 'booked', cleared = 'cleared' where id = $1`, [r.partner_id])
    const [{ r: res }] = await asW<{ r: Record<string, number> }>(`select public.import_rows(gen_random_uuid(), $1::jsonb, true) as r`,
      [JSON.stringify({ account_id: acct, file_name: 'x.csv', today: TODAY,
                        rows: [{ line: 2, date: '2026-10-04', amount: -7000, payee_raw: 'CARD PAYMENT SHOP' }] })])
    expect(res).toMatchObject({ new: 1 })
  })

  test('since 2026-10-26 a typed row and a made side both have 7 days; eight days is out', async () => {
    const { acct, page } = await mapped('h-claim-window')
    await row(acct, '2026-10-10', -4000) // typed by hand, not a transfer
    expect(await page('2026-10-13', -4000, 'cw-1', 'SHOP 123')).toMatchObject({ matched: 1, new: 0 })
    await row(acct, '2026-10-02', -4100)
    expect(await page('2026-10-10', -4100, 'cw-3', 'SHOP 124')).toMatchObject({ matched: 0, new: 1 })
    const other = await account()
    const src = await row(other, '2026-10-01', 6000, { bank: true })
    await setTransfer(src, acct)
    expect(await page('2026-10-06', -6000, 'cw-2', 'TRANSFER')).toMatchObject({ matched: 1, new: 0 })
    const src2 = await row(other, '2026-10-01', 6100, { bank: true })
    await setTransfer(src2, acct)
    expect(await page('2026-10-09', -6100, 'cw-4', 'TRANSFER')).toMatchObject({ matched: 0, new: 1 })
  })
})
