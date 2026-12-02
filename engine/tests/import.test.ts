// The import pipeline of M1c (docs/bank-sync.md §4–§7, §12; data-model.md §4): import_rows()
// for CSV rows (hold, exact id, pending and unlinked twins, insert, payee rules,
// auto-categorisation, transfer matching), its dry run, apply_rules(), approve()'s learning,
// normalise_payee(), transfer_candidates() and the nightly month-cache function. Every row
// here is invented.
import { createHash } from 'node:crypto'
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { asClaude, asUser, freshDb } from './harness'
import { seedWorld, type BudgetIds, type World } from './seed'

let db: PGlite
let world: World
let W: BudgetIds
let H: BudgetIds
let S: BudgetIds
beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
  W = world.budgets.W
  H = world.budgets.H
  S = world.budgets.S
})

const TODAY = '2026-10-22'
const pg = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows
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
  line?: number
  date: string
  amount: number
  payee_raw?: string
  memo?: string
  status?: 'booked' | 'pending' | 'reverted'
  transaction_date?: string
  fee?: boolean
  currency?: string
}
interface Result {
  batch_id: string
  committed: boolean
  rows: number
  new: number
  pending: number
  duplicate: number
  matched: number
  reverted: number
  skipped: number
  held: number
  transfers: number
  ambiguous: number
  auto_approved: number
  held_rows: { line: number; date: string; amount: number; payee_raw: string | null; status: string; reason: string }[]
  /** the file's lines already in the register: duplicate and matched */
  duplicate_lines: number[]
}

/** A CSV row's id: account, date, amount, the payee tag (md5 of the payee text, whitespace runs one space) and n. */
const csvId = (acct: string, date: string, amount: number, payee: string, n = 1, fee = false) =>
  `csv:${acct}:${date}:${amount}:${createHash('md5').update(payee.replace(/[ \t\r\n]+/g, ' ').replace(/^ | $/g, '')).digest('hex').slice(0, 8)}:${n}${fee ? ':fee' : ''}`

let n = 0
/** A fresh account in budget W (or H) through open_account, so tests never share rows. */
async function account(opts: { budget?: BudgetIds; onBudget?: boolean; currency?: string; opened?: string } = {}) {
  n += 1
  const [{ id }] = await asW<{ id: string }>(
    `select public.open_account($1, $2, $3, $4, $5, 0, $6) as id`,
    [(opts.budget ?? W).budget, `Import ${n}`, opts.onBudget === false ? 'investment' : 'checking', opts.onBudget ?? true,
     opts.opened ?? '2026-09-01', opts.currency ?? null])
  return id
}

/** One upload as the app sends it: a new batch id, the account, today and the rows. */
async function upload(accountId: string, rows: Row[], commit = true, extra: Record<string, unknown> = {}) {
  const spec = { account_id: accountId, file_name: 'test.csv', today: TODAY, rows: rows.map((r, i) => ({ line: i + 2, ...r })), ...extra }
  const [{ r }] = await asW<{ r: Result }>(`select public.import_rows(gen_random_uuid(), $1::jsonb, $2) as r`,
    [JSON.stringify(spec), commit])
  return r
}

interface Txn {
  id: string
  date: string
  bank_date: string | null
  amount: number
  amount_budget: number
  payee: string | null
  category_id: string | null
  cleared: string
  approved: boolean
  bank_status: string | null
  import_source: string | null
  source_id: string | null
  pending_key: string | null
  transfer_id: string | null
  needs_review: string | null
  memo: string | null
  deleted: boolean
  version: number
}
async function rowsOf(accountId: string, withDeleted = false): Promise<Txn[]> {
  return pg<Txn>(
    `select t.id, t.date::text, t.bank_date::text, t.amount::int, t.amount_budget::int, p.name as payee, t.category_id,
            t.cleared::text, t.approved, t.bank_status::text, t.import_source::text, t.source_id, t.pending_key,
            t.transfer_id, t.needs_review, t.memo, t.deleted_at is not null as deleted, t.version
     from public.transactions t left join public.payees p on p.id = t.payee_id
     where t.account_id = $1 and t.kind = 'normal' and ($2 or t.deleted_at is null)
     order by t.date, t.created_at, (t.source_ref ->> 'line')::int nulls first, t.id`, [accountId, withDeleted])
}

describe('normalise_payee', () => {
  test.each([
    ['VDP-TESCO STORES 3456', 'Tesco Stores'],
    ['POS SPAR DUBLIN 12/10', 'Spar Dublin'],
    ['CARD PAYMENT TO CENTRA ON 05/10/26', 'Centra'],
    ['POS12OCT SUPERVALU', 'Supervalu'],
    ['VDC-AMAZON.IE*AB12CD34', 'Amazon.ie'],
    ['D/D ELECTRIC IRELAND', 'Electric Ireland'],
    ['SEPA DD BORD GAIS ENERGY 123456789', 'Bord Gais Energy'],
    ['ESB NETWORKS', 'ESB Networks'],
    ['KFC GRAFTON ST', 'KFC Grafton St'],
    ["MCDONALD'S 1234", "Mcdonald's"],
    ['BANK OF IRELAND', 'Bank of Ireland'],
    ['  Revolut   fee ', 'Revolut fee'],
    ['Top-Up by *1234', 'Top-Up by'],
    ['TESCO STORES 3456 DUBLIN 2 IE', 'Tesco Stores Dublin'],
    ['12345678', '12345678'],
  ])('%s → %s', async (raw, clean) => {
    expect(await pg(`select public.normalise_payee($1) as v`, [raw])).toEqual([{ v: clean }])
  })

  test('empty text has no payee; Claude may call it', async () => {
    expect(await pg(`select public.normalise_payee(null) as a, public.normalise_payee('   ') as b`)).toEqual([{ a: null, b: null }])
    expect(await asClaude(db, 'claude_m1', async (tx) =>
      (await tx.query(`select public.normalise_payee('POS LIDL 0042') as v`)).rows)).toEqual([{ v: 'Lidl' }])
  })
})

describe('import_rows: who may import', () => {
  test('refuses another budget\'s account and batch exactly like missing ones, Claude, and a JWT without sub', async () => {
    const missing = '00000000-0000-4000-8000-000000000000'
    const message = async (accountId: string) =>
      (await failure(upload(accountId, []))).message.replace(accountId, '<id>')
    expect(await message(S.current)).toBe(await message(missing))
    const [{ id: sBatch }] = await pg<{ id: string }>(`select id from public.import_batches where budget_id = $1`, [S.budget])
    expect((await failure(asW(`select public.import_rows($1, '[]', false)`, [sBatch]))).message).toMatch(/no import batch .* in your budgets/)
    await expect(asClaude(db, 'claude_m1', (tx) => tx.query(`select public.import_rows(gen_random_uuid(), '[]', false)`)))
      .rejects.toThrow(/permission denied|does not import/)
    await expect(asUser(db, world.users.w, (tx) => tx.query(`select public.import_rows(gen_random_uuid(), $1::jsonb, false)`,
      [JSON.stringify({ account_id: W.current, rows: [] })]), { sub: undefined })).rejects.toThrow(/signed-in user is required/)
  })

  test('the service role imports into an existing batch only with app.job, and the audit names the job', async () => {
    const acct = await account()
    const [{ id: batch }] = await pg<{ id: string }>(
      `insert into public.import_batches (budget_id, account_id, source) values ($1, $2, 'csv') returning id`, [W.budget, acct])
    const rows = JSON.stringify([{ date: '2026-10-10', amount: -500, payee_raw: 'POS LIDL', status: 'booked' }])
    const asService = (job: string | null) => db.transaction(async (tx) => {
      await tx.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ role: 'service_role' })])
      if (job) await tx.query(`select set_config('app.job', $1, true)`, [job])
      await tx.exec('set local role service_role')
      return (await tx.query<{ r: Result }>(`select public.import_rows($1, $2::jsonb, true) as r`, [batch, rows])).rows[0]!.r
    })
    await expect(asService(null)).rejects.toThrow(/app\.job/)
    expect((await asService('eb-sync')).new).toBe(1)
    expect(await pg(`select l.actor from public.audit_log l join public.transactions t on l.row_key ->> 'id' = t.id::text
                     where t.account_id = $1 and l.action = 'insert'`, [acct])).toEqual([{ actor: 'service:eb-sync' }])
    expect(await pg(`select status, row_count, rows_new from public.import_batches where id = $1`, [batch]))
      .toEqual([{ status: 'confirmed', row_count: 1, rows_new: 1 }])
  })

  test('refuses rows that are not normalised, rows in another currency and closed accounts', async () => {
    const acct = await account()
    await expect(upload(acct, [{ date: '10/10/2026', amount: -5 }])).rejects.toThrow(/row 2 is not a normalised row/)
    await expect(upload(acct, [{ date: '2026-10-10', amount: -5.5 }])).rejects.toThrow(/not a normalised row/)
    await expect(upload(acct, [{ date: '2026-10-10', amount: -5, currency: 'USD' }])).rejects.toThrow(/row 2 is in USD, the account in EUR/)
    const closed = await account()
    await asW(`select public.close_account($1, '2026-10-20')`, [closed])
    await expect(upload(closed, [{ date: '2026-10-10', amount: -5 }])).rejects.toThrow(/closed/)
  })
})

describe('import_rows: a CSV upload', () => {
  test('a dry run reports exactly what the commit then does, and writes nothing', async () => {
    const acct = await account()
    const rows: Row[] = [
      { date: '2026-10-05', amount: -1250, payee_raw: 'VDP-TESCO STORES 3456' },
      { date: '2026-10-06', amount: -300, payee_raw: 'POS CENTRA 1234' },
      { date: '2026-11-02', amount: -999, payee_raw: 'FUTURE SHOP' },
    ]
    const count = async () => (await pg<{ c: string }>(`select (
        (select count(*) from public.transactions) || '/' || (select count(*) from public.import_batches) || '/' ||
        (select count(*) from public.bank_rows) || '/' || (select count(*) from public.payees) || '/' ||
        (select count(*) from public.audit_log)) as c`))[0]!.c
    const before = await count()
    const dry = await upload(acct, rows, false)
    expect(await count()).toBe(before)
    expect(dry).toMatchObject({ committed: false, rows: 3, new: 2, duplicate: 0, held: 1 })
    expect(dry.held_rows).toEqual([
      { line: 4, date: '2026-11-02', amount: -999, payee_raw: 'FUTURE SHOP', status: 'booked', reason: 'future_date' },
    ])
    const done = await upload(acct, rows, true)
    expect({ ...done, batch_id: null, committed: null }).toEqual({ ...dry, batch_id: null, committed: null })
    const register = await rowsOf(acct)
    expect(register.map((r) => [r.date, r.amount, r.payee, r.cleared, r.approved, r.bank_status, r.import_source])).toEqual([
      ['2026-10-05', -1250, 'Tesco Stores', 'cleared', false, 'booked', 'csv'],
      ['2026-10-06', -300, 'Centra', 'cleared', false, 'booked', 'csv'],
    ])
    expect(register[0]!.source_id).toBe(csvId(acct, '2026-10-05', -1250, 'VDP-TESCO STORES 3456'))
    expect(await pg(`select status, row_count, rows_new, rows_dup, rows_held, file_name from public.import_batches where id = $1`,
      [done.batch_id])).toEqual([{ status: 'confirmed', row_count: 3, rows_new: 2, rows_dup: 0, rows_held: 1, file_name: 'test.csv' }])
    await expect(asW(`select public.import_rows($1, $2::jsonb, true)`, [done.batch_id, JSON.stringify([])]))
      .rejects.toThrow(/already confirmed/)
  })

  test('two identical rows in one file are two rows; re-uploading the same file changes nothing', async () => {
    const acct = await account()
    const rows: Row[] = [
      { date: '2026-10-07', amount: -350, payee_raw: 'Coffee Cart' },
      { date: '2026-10-07', amount: -350, payee_raw: 'Coffee Cart' },
      { date: '2026-10-08', amount: 200000, payee_raw: 'Salary Synthetic Ltd' },
      { date: '2026-10-09', amount: -2000, payee_raw: 'Pending Place', status: 'pending' },
      { date: '2026-12-01', amount: -100, payee_raw: 'Later' },
      { date: '2026-08-15', amount: -100, payee_raw: 'Before opening' },
    ]
    const first = await upload(acct, rows)
    expect(first).toMatchObject({ new: 4, pending: 1, duplicate: 0, held: 2, duplicate_lines: [] })
    const snapshot = async () => ({
      rows: await pg(`select * from public.transactions where account_id = $1 order by id`, [acct]),
      held: await pg(`select br.id, br.held_reason, br.transaction_id from public.bank_rows br
                      join public.import_batches ib on ib.id = br.import_batch_id where ib.account_id = $1 order by br.id`, [acct]),
      payees: await pg(`select count(*)::int as n from public.payees`),
    })
    const before = await snapshot()
    expect((await rowsOf(acct)).filter((r) => r.amount === -350).map((r) => r.source_id).sort()).toEqual([
      csvId(acct, '2026-10-07', -350, 'Coffee Cart', 1), csvId(acct, '2026-10-07', -350, 'Coffee Cart', 2),
    ])
    expect(before.held.map((h) => (h as { held_reason: string }).held_reason).sort()).toEqual(['before_opening', 'future_date'])

    // the dry run names the lines already here, as the commit does
    expect(await upload(acct, rows, false)).toMatchObject({ duplicate: 4, duplicate_lines: [2, 3, 4, 5] })
    const again = await upload(acct, rows)
    expect(again).toMatchObject({ new: 0, pending: 0, duplicate: 4, matched: 0, held: 2, duplicate_lines: [2, 3, 4, 5] })
    expect(await snapshot()).toEqual(before)
  })

  test('a CSV row matching a row entered by hand converts it and keeps what the person set', async () => {
    const acct = await account()
    const [{ id: manual }] = await asW<{ id: string }>(
      `select public.add_transaction($1, '2026-10-10', -2500, p_payee => 'Corner shop', p_category => $2, p_memo => 'milk') as id`,
      [acct, W.fun])
    const res = await upload(acct, [{ date: '2026-10-11', amount: -2500, payee_raw: 'POS CORNER SHOP 0042' }])
    expect(res).toMatchObject({ new: 0, matched: 1, duplicate_lines: [2] })
    const [only, ...rest] = await rowsOf(acct)
    expect(rest).toEqual([])
    expect(only).toMatchObject({
      id: manual, date: '2026-10-11', bank_date: '2026-10-11', amount: -2500, payee: 'Corner shop', category_id: W.fun,
      memo: 'milk', approved: true, cleared: 'cleared', bank_status: 'booked', import_source: 'manual',
      source_id: csvId(acct, '2026-10-11', -2500, 'POS CORNER SHOP 0042'),
    })
    expect((await upload(acct, [{ date: '2026-10-11', amount: -2500, payee_raw: 'POS CORNER SHOP 0042' }]))).toMatchObject({ duplicate: 1, matched: 0 })
  })

  test('the claim prefers the same payee, takes a row once, and never downgrades reconciled', async () => {
    const acct = await account()
    const add = async (date: string, payee: string, cleared = 'uncleared') => (await asW<{ id: string }>(
      `select public.add_transaction($1, $2, -1000, p_payee => $3, p_cleared => $4::public.cleared_state) as id`,
      [acct, date, payee, cleared]))[0]!.id
    const bakery = await add('2026-10-12', 'Bakery')
    const butcher = await add('2026-10-12', 'Butcher', 'cleared')
    await asW(`select public.reconcile_account($1, -2000, '2026-10-12')`, [acct])
    const res = await upload(acct, [
      { date: '2026-10-13', amount: -1000, payee_raw: 'POS BUTCHER' },
      { date: '2026-10-13', amount: -1000, payee_raw: 'POS BAKERY' },
      { date: '2026-10-13', amount: -1000, payee_raw: 'POS BAKERY' },
    ])
    expect(res).toMatchObject({ matched: 2, new: 1 })
    const rows = await rowsOf(acct)
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]))
    expect(byId[butcher]).toMatchObject({ cleared: 'reconciled', date: '2026-10-12', bank_date: '2026-10-13' })
    expect(byId[bakery]).toMatchObject({ cleared: 'cleared', date: '2026-10-13', payee: 'Bakery' })
    expect(rows.filter((r) => r.import_source === 'csv').map((r) => r.payee)).toEqual(['Bakery'])
  })

  test('a CSV row that the bank already delivered is a duplicate, never a conversion', async () => {
    const acct = await account()
    await pg(`insert into public.transactions (budget_id, account_id, date, bank_date, amount, bank_status, import_source,
                                               bank_reference, cleared)
              values ($1, $2, '2026-10-14', '2026-10-14', -4200, 'booked', 'enable_banking', 'eb:hash:ref-1', 'cleared')`,
      [W.budget, acct])
    expect(await upload(acct, [{ date: '2026-10-14', amount: -4200, payee_raw: 'Gym' }])).toMatchObject({ duplicate: 1, new: 0 })
    expect((await rowsOf(acct)).map((r) => [r.source_id, r.import_source])).toEqual([[null, 'enable_banking']])
  })

  test('Revolut: a pending row, then its completed version claims it; a REVERTED row deletes its pending twin', async () => {
    const acct = await account()
    expect(await upload(acct, [
      { date: '2026-10-15', amount: -1599, payee_raw: 'Cinema', status: 'pending' },
      { date: '2026-10-15', amount: -800, payee_raw: 'Taxi', status: 'pending' },
    ])).toMatchObject({ new: 2, pending: 2 })
    let rows = await rowsOf(acct)
    expect(rows.map((r) => [r.payee, r.bank_status, r.cleared, r.pending_key])).toEqual([
      ['Cinema', 'pending', 'uncleared', `p:${acct}:2026-10-15:-1599:Cinema:1`],
      ['Taxi', 'pending', 'uncleared', `p:${acct}:2026-10-15:-800:Taxi:1`],
    ])
    const cinema = rows[0]!.id
    await asW(`select public.set_category($1, $2)`, [cinema, W.fun])

    expect(await upload(acct, [
      { date: '2026-10-17', transaction_date: '2026-10-15', amount: -1599, payee_raw: 'Cinema' },
      { date: '2026-10-15', amount: -800, payee_raw: 'Taxi', status: 'reverted' },
    ])).toMatchObject({ new: 0, matched: 1, reverted: 1 })
    rows = await rowsOf(acct, true)
    expect(rows.map((r) => [r.payee, r.bank_status, r.cleared, r.date, r.pending_key, r.deleted])).toEqual([
      ['Taxi', 'pending', 'uncleared', '2026-10-15', `p:${acct}:2026-10-15:-800:Taxi:1`, true],
      ['Cinema', 'booked', 'cleared', '2026-10-17', null, false],
    ])
    expect(rows[1]).toMatchObject({ id: cinema, category_id: W.fun, source_id: csvId(acct, '2026-10-17', -1599, 'Cinema') })
    // the same pending file again re-creates neither
    expect(await upload(acct, [{ date: '2026-10-15', amount: -800, payee_raw: 'Taxi', status: 'pending' }]))
      .toMatchObject({ new: 0, duplicate: 1 })
  })

  test('a row the file still lists as pending is never claimed by a booked row of the same file', async () => {
    const acct = await account()
    await upload(acct, [
      { date: '2026-10-12', amount: -1011, payee_raw: 'LIDL', status: 'pending' },
      { date: '2026-10-12', amount: -361, payee_raw: 'Cafe', status: 'pending' },
    ])
    // booked rows first in the file: a different shop for the same amount, and a second coffee
    const res = await upload(acct, [
      { date: '2026-10-13', amount: -1011, payee_raw: 'ALDI' },
      { date: '2026-10-13', transaction_date: '2026-10-12', amount: -361, payee_raw: 'Cafe' },
      { date: '2026-10-12', amount: -1011, payee_raw: 'LIDL', status: 'pending' },
      { date: '2026-10-12', amount: -361, payee_raw: 'Cafe', status: 'pending' },
    ])
    expect(res).toMatchObject({ new: 2, duplicate: 2, matched: 0 })
    expect((await rowsOf(acct)).map((r) => [r.date, r.payee, r.bank_status])).toEqual([
      ['2026-10-12', 'Lidl', 'pending'], ['2026-10-12', 'Cafe', 'pending'],
      ['2026-10-13', 'Aldi', 'booked'], ['2026-10-13', 'Cafe', 'booked'],
    ])
  })

  test('a later export that lists a same-day, same-amount row first does not take the earlier row\'s id', async () => {
    const acct = await account()
    await upload(acct, [{ date: '2026-10-12', amount: -352, payee_raw: 'STARBUCKS' }])
    expect(await upload(acct, [
      { date: '2026-10-12', amount: -352, payee_raw: 'NEWSAGENT' },
      { date: '2026-10-12', amount: -352, payee_raw: 'STARBUCKS' },
    ])).toMatchObject({ new: 1, duplicate: 1 })
    expect((await rowsOf(acct)).map((r) => [r.payee, r.source_id])).toEqual([
      ['Starbucks', csvId(acct, '2026-10-12', -352, 'STARBUCKS')], ['Newsagent', csvId(acct, '2026-10-12', -352, 'NEWSAGENT')],
    ])
  })

  test('an older file that still lists a completed row as pending does not bring it back', async () => {
    const acct = await account()
    const older: Row[] = [{ date: '2026-10-15', amount: -1598, payee_raw: 'Cinema', status: 'pending' }]
    await upload(acct, older)
    expect(await upload(acct, [{ date: '2026-10-17', transaction_date: '2026-10-15', amount: -1598, payee_raw: 'Cinema' }]))
      .toMatchObject({ matched: 1 })
    expect(await upload(acct, older)).toMatchObject({ new: 0, duplicate: 1 })
    expect((await rowsOf(acct)).map((r) => [r.date, r.bank_status, r.pending_key])).toEqual([['2026-10-17', 'booked', null]])
  })

  test('Revolut Fee becomes a second row with its own id', async () => {
    const acct = await account()
    expect(await upload(acct, [
      { date: '2026-10-16', amount: -5000, payee_raw: 'ATM Synthetic Street' },
      { date: '2026-10-16', amount: -150, payee_raw: 'Revolut fee', fee: true },
    ])).toMatchObject({ new: 2 })
    expect((await rowsOf(acct)).map((r) => [r.amount, r.payee, r.source_id])).toEqual([
      [-5000, 'ATM Synthetic Street', csvId(acct, '2026-10-16', -5000, 'ATM Synthetic Street')],
      [-150, 'Revolut fee', csvId(acct, '2026-10-16', -150, 'Revolut fee', 1, true)],
    ])
  })

  test('held rows wait in bank_rows and show on the review list; a later upload imports them and resolves the hold', async () => {
    const acct = await account({ opened: '2026-10-01' })
    const res = await upload(acct, [
      { date: '2026-09-28', amount: -700, payee_raw: 'Old Row' },
      { date: '2026-10-25', amount: -900, payee_raw: 'Dated Ahead' },
    ])
    expect(res.held_rows.map((h) => [h.date, h.reason])).toEqual([['2026-09-28', 'before_opening'], ['2026-10-25', 'future_date']])
    const review = async () => asW<{ detail: string; amount: number; account_id: string }>(
      `select detail, amount::int, account_id from public.v_review where item = 'held_row' and account_id = $1 order by detail`, [acct])
    expect(await review()).toEqual([
      { detail: 'before_opening', amount: -700, account_id: acct }, { detail: 'future_date', amount: -900, account_id: acct },
    ])
    // after the 25th, the same row imports and its hold is resolved
    expect(await upload(acct, [{ date: '2026-10-25', amount: -900, payee_raw: 'Dated Ahead' }], true, { today: '2026-10-26' }))
      .toMatchObject({ new: 1, held: 0 })
    expect(await review()).toEqual([{ detail: 'before_opening', amount: -700, account_id: acct }])
  })

  test('rows in a foreign-currency account are priced from fx_rates for their date; no rate is an error', async () => {
    const usd = await account({ currency: 'USD', opened: '2026-08-01' })
    await upload(usd, [
      { date: '2026-10-10', amount: -1100, payee_raw: 'Diner', currency: 'USD' },
      { date: '2026-10-20', amount: -2160, payee_raw: 'Diner', currency: 'usd' },
    ])
    expect((await rowsOf(usd)).map((r) => [r.date, r.amount, r.amount_budget])).toEqual([
      ['2026-10-10', -1100, -1000], ['2026-10-20', -2160, -2000],
    ])
    await expect(upload(usd, [{ date: '2026-09-15', amount: -500, payee_raw: 'Too early' }], false))
      .rejects.toThrow(/no USD rate on or before 2026-09-15/)
  })
})

describe('import_rows: payees, categories and approval (§5–§6)', () => {
  test('aliases run exact, then prefix, then regex, by priority; they set payee, category and approval', async () => {
    const acct = await account()
    const alias = (pattern: string, kind: string, payee: string, category: string | null, auto = false) =>
      asW(`select public.add_payee_alias($1, $2, $3::public.match_kind, $4, $5, $6)`, [W.budget, pattern, kind, payee, category, auto])
    await alias('Netflix.com', 'exact', 'Netflix', W.fun, true)
    await alias('NETFLIX', 'prefix', 'Netflix (prefix)', W.rent)
    await alias('^tesco', 'regex', 'Tesco', W.rent)
    await alias('SPAR', 'prefix', 'Spar later', null)
    await alias('SP', 'prefix', 'Spar first', null)
    await pg(`update public.payee_aliases set priority = 10 where budget_id = $1 and pattern = 'SP'`, [W.budget])
    const res = await upload(acct, [
      { date: '2026-10-01', amount: -1199, payee_raw: '  netflix.com ' },
      { date: '2026-10-02', amount: -1199, payee_raw: 'NETFLIX INTERNATIONAL' },
      { date: '2026-10-03', amount: -4500, payee_raw: 'TESCO EXTRA 0099' },
      { date: '2026-10-04', amount: -200, payee_raw: 'SPAR 12' },
    ])
    expect(res).toMatchObject({ new: 4, auto_approved: 1 })
    expect((await rowsOf(acct)).map((r) => [r.payee, r.category_id, r.approved])).toEqual([
      ['Netflix', W.fun, true], ['Netflix (prefix)', W.rent, false], ['Tesco', W.rent, false], ['Spar first', null, false],
    ])
    expect(await pg(`select pattern, hits from public.payee_aliases where budget_id = $1 and pattern in ('Netflix.com', 'NETFLIX', '^tesco', 'SP') order by pattern`,
      [W.budget])).toEqual([
      { pattern: 'NETFLIX', hits: 1 }, { pattern: 'Netflix.com', hits: 1 }, { pattern: 'SP', hits: 1 }, { pattern: '^tesco', hits: 1 },
    ])
    expect(await asW(`select rule from public.v_review where item = 'unapproved' and account_id = $1 order by date`, [acct]))
      .toEqual([{ rule: 'rule "NETFLIX"' }, { rule: 'rule "^tesco"' }, { rule: null }])
  })

  test('approvals become the payee\'s history; three of one category auto-approve amounts within 3× the median', async () => {
    const acct = await account()
    const day = (d: number) => `2026-10-${String(d).padStart(2, '0')}`
    for (const d of [1, 2, 3]) {
      await upload(acct, [{ date: day(d), amount: -1000, payee_raw: 'POS LEARNED GROCER' }])
      const [row] = (await rowsOf(acct)).filter((r) => !r.approved)
      if (d === 1) await asW(`select public.set_category($1, $2)`, [row!.id, W.fun])
      else expect(row!.category_id).toBe(W.fun) // the payee's history (bank-sync.md §6 "Categories from history")
      await asW(`select public.approve(array[$1::uuid])`, [row!.id])
    }
    expect(await pg(`select default_category_id, consistent_count from public.payees where budget_id = $1 and name = 'Learned Grocer'`,
      [W.budget])).toEqual([{ default_category_id: W.fun, consistent_count: 3 }])
    const res = await upload(acct, [
      { date: day(4), amount: -2500, payee_raw: 'POS LEARNED GROCER' },
      { date: day(5), amount: -9000, payee_raw: 'POS LEARNED GROCER' },
      { date: day(6), amount: 1000, payee_raw: 'POS LEARNED GROCER' },
    ])
    expect(res.auto_approved).toBe(1)
    expect((await rowsOf(acct)).slice(3).map((r) => [r.amount, r.category_id, r.approved])).toEqual([
      [-2500, W.fun, true], [-9000, W.fun, false], [1000, W.fun, false],
    ])
    // the signal says why, with its confidence: the €10 back is a refund of an earlier €10 purchase
    expect(await asW(`select rule, confidence from public.v_review where item = 'unapproved' and account_id = $1 order by date`, [acct]))
      .toEqual([{ rule: 'history', confidence: '1.00' }, { rule: 'refund', confidence: '0.95' }])
  })

  test('Claude\'s approval clears only transfer_ambiguous; a person\'s clears any flag', async () => {
    const acct = await account()
    await upload(acct, [
      { date: '2026-10-11', amount: -2468, payee_raw: 'Flagged Shop' },
      { date: '2026-10-11', amount: -1357, payee_raw: 'Maybe Transfer' },
    ])
    const [a, b] = await rowsOf(acct)
    await pg(`update public.transactions set needs_review = 'bank_reverted' where id = $1`, [a!.id])
    await pg(`update public.transactions set needs_review = 'transfer_ambiguous' where id = $1`, [b!.id])
    const claude = (ids: string[]) => asClaude(db, 'claude_m1', async (tx) =>
      (await tx.query<{ n: number }>(`select public.approve($1::uuid[]) as n`, [ids])).rows)
    expect(await claude([a!.id, b!.id])).toEqual([{ n: 2 }])
    expect((await rowsOf(acct)).map((r) => [r.approved, r.needs_review])).toEqual([[true, 'bank_reverted'], [true, null]])
    expect(await claude([a!.id])).toEqual([{ n: 0 }])
    expect(await asW(`select public.approve(array[$1::uuid]) as n`, [a!.id])).toEqual([{ n: 1 }])
    expect((await rowsOf(acct))[0]).toMatchObject({ approved: true, needs_review: null })
  })

  test('a learned default is never Inflow: Ready to Assign; off-budget rows get no category', async () => {
    const acct = await account()
    await upload(acct, [{ date: '2026-10-01', amount: 5000, payee_raw: 'Refund Shop' }])
    const [row] = await rowsOf(acct)
    await asW(`select public.set_category($1, $2)`, [row!.id, W.inflow])
    await asW(`select public.approve(array[$1::uuid])`, [row!.id])
    await pg(`update public.payees set default_category_id = $2, consistent_count = 5 where budget_id = $1 and name = 'Refund Shop'`,
      [W.budget, W.inflow])
    await upload(acct, [{ date: '2026-10-02', amount: 5000, payee_raw: 'Refund Shop' }])
    expect((await rowsOf(acct))[1]).toMatchObject({ category_id: null, approved: false })

    const off = await account({ onBudget: false })
    await asW(`select public.add_payee_alias($1, 'Broker Fee', 'exact', 'Broker', $2, true)`, [W.budget, W.fun])
    await upload(off, [{ date: '2026-10-03', amount: -100, payee_raw: 'Broker Fee' }])
    expect(await rowsOf(off)).toMatchObject([{ payee: 'Broker', category_id: null, approved: false }])
  })

  test('apply_rules re-runs the rules over unapproved rows after a new alias', async () => {
    const acct = await account()
    await upload(acct, [
      { date: '2026-10-01', amount: -3000, payee_raw: 'POS GADGET HUT 77' },
      { date: '2026-10-02', amount: -3100, payee_raw: 'POS GADGET HUT 78' },
    ])
    const rows = await rowsOf(acct)
    await asW(`select public.approve(array[$1::uuid])`, [rows[1]!.id])
    await asW(`select public.add_payee_alias($1, 'POS GADGET', 'prefix', 'Gadget Hut', $2, true)`, [W.budget, W.fun])
    expect(await asW(`select public.apply_rules($1) as n`, [W.budget])).toEqual([{ n: 1 }])
    expect((await rowsOf(acct)).map((r) => [r.payee, r.category_id, r.approved])).toEqual([
      ['Gadget Hut', W.fun, true], ['Gadget Hut', null, true],
    ])
    expect(await asClaude(db, 'claude_m1', async (tx) =>
      (await tx.query(`select public.apply_rules($1) as n`, [W.budget])).rows)).toEqual([{ n: 0 }])
  })
})

describe('import_rows: transfer matching (§7)', () => {
  test('a transfer between two accounts of one budget is linked, dated the outflow leg, categories cleared', async () => {
    const current = await account()
    const savings = await account()
    await asW(`select public.add_payee_alias($1, 'To Savings Pot', 'exact', 'Savings', $2, true)`, [W.budget, W.fun])
    expect(await upload(current, [{ date: '2026-10-05', amount: -10000, payee_raw: 'To Savings Pot' }]))
      .toMatchObject({ new: 1, transfers: 0 })
    const res = await upload(savings, [{ date: '2026-10-06', amount: 10000, payee_raw: 'From Current' }])
    expect(res).toMatchObject({ new: 1, transfers: 1 })
    const [out] = await rowsOf(current)
    const [into] = await rowsOf(savings)
    expect(out!.transfer_id).not.toBeNull()
    expect(into).toMatchObject({ transfer_id: out!.transfer_id, date: '2026-10-05', bank_date: '2026-10-06',
                                 category_id: null, approved: true, memo: '(dated 2026-10-06)' })
    expect(out).toMatchObject({ date: '2026-10-05', category_id: null, approved: true })
    expect(await pg(`select date::text from public.transfers where id = $1`, [out!.transfer_id])).toEqual([{ date: '2026-10-05' }])
  })

  test('the same amounts in two different budgets are never linked', async () => {
    const mine = await account({ budget: W })
    const ours = await account({ budget: H })
    await upload(mine, [{ date: '2026-10-07', amount: -7777, payee_raw: 'To joint' }])
    expect(await upload(ours, [{ date: '2026-10-07', amount: 7777, payee_raw: 'From Alice' }])).toMatchObject({ transfers: 0, ambiguous: 0 })
    expect((await rowsOf(ours))[0]!.transfer_id).toBeNull()
    expect((await rowsOf(mine))[0]!.transfer_id).toBeNull()
  })

  test('several candidates: the row is flagged, the review screen offers them, linking one clears the flag', async () => {
    const a = await account()
    const b = await account()
    const c = await account()
    await upload(b, [{ date: '2026-10-08', amount: 4321, payee_raw: 'In B' }])
    await upload(c, [{ date: '2026-10-09', amount: 4321, payee_raw: 'In C' }])
    // pending rows and rows outside ±3 days are never candidates
    await upload(c, [{ date: '2026-10-08', amount: 4321, payee_raw: 'Pending C', status: 'pending' }])
    await upload(b, [{ date: '2026-10-20', amount: 4321, payee_raw: 'Late B' }])
    expect(await upload(a, [{ date: '2026-10-08', amount: -4321, payee_raw: 'Out A' }])).toMatchObject({ ambiguous: 1, transfers: 0 })
    const [out] = await rowsOf(a)
    expect(out!.needs_review).toBe('transfer_ambiguous')
    const candidates = await asW<{ account_id: string; date: string }>(
      `select account_id, date::text from public.transfer_candidates($1)`, [out!.id])
    expect(candidates).toEqual([{ account_id: b, date: '2026-10-08' }, { account_id: c, date: '2026-10-09' }])
    const pendingC = (await rowsOf(c)).find((r) => r.bank_status === 'pending')!
    expect(await asW(`select count(*)::int as n from public.transfer_candidates($1)`, [pendingC.id])).toEqual([{ n: 0 }])
    const [inC] = await rowsOf(c)
    await asW(`select public.link_transfer($1, $2)`, [out!.id, inC!.id])
    expect((await rowsOf(a))[0]).toMatchObject({ needs_review: null, transfer_id: expect.any(String) })
    expect(await asW(`select count(*)::int as n from public.v_review where transaction_id = $1 and item = 'needs_review'`, [out!.id]))
      .toEqual([{ n: 0 }])
    await expect(asUser(db, world.users.s, (tx) => tx.query(`select * from public.transfer_candidates($1)`, [out!.id])))
      .rejects.toThrow(/no live transaction/)
  })

  test('a candidate that could pair with another row too is flagged, not linked', async () => {
    const ptsb = await account()
    const revolut = await account()
    await upload(ptsb, [{ date: '2026-10-12', amount: -5123, payee_raw: 'To Revolut' }])
    // a friend's payment and the top-up, the same amount on the same day: amounts and dates cannot tell them apart
    expect(await upload(revolut, [
      { date: '2026-10-12', amount: 5123, payee_raw: 'Payment from Friend' },
      { date: '2026-10-12', amount: 5123, payee_raw: 'Top-Up by PTSB' },
    ])).toMatchObject({ transfers: 0, ambiguous: 2 })
    expect((await rowsOf(revolut)).map((r) => [r.transfer_id, r.needs_review])).toEqual([
      [null, 'transfer_ambiguous'], [null, 'transfer_ambiguous'],
    ])
    const [out] = await rowsOf(ptsb)
    expect(await asW(`select count(*)::int as n from public.transfer_candidates($1)`, [out!.id])).toEqual([{ n: 2 }])
  })

  test('two accounts in one foreign currency pair by their own amounts and are priced at the transfer date', async () => {
    await pg(`insert into public.fx_rates (currency, date, rate_micro) values ('CHF', '2026-10-01', 1000000), ('CHF', '2026-10-12', 1000100)`)
    const out = await account({ currency: 'CHF', opened: '2026-10-01' })
    const into = await account({ currency: 'CHF', opened: '2026-10-01' })
    await upload(into, [
      { date: '2026-10-12', amount: 10001, payee_raw: 'Refund', currency: 'CHF' },  // EUR 100.00 at the 12th's rate
      { date: '2026-10-12', amount: 10000, payee_raw: 'From CHF current', currency: 'CHF' },  // EUR 99.99
    ])
    const rows: Row[] = [{ date: '2026-10-10', amount: -10000, payee_raw: 'To CHF savings', currency: 'CHF' }]
    const dry = await upload(out, rows, false)
    expect(dry).toMatchObject({ transfers: 1, ambiguous: 0 })
    expect(await upload(out, rows)).toMatchObject({ transfers: 1, ambiguous: 0 })
    expect((await rowsOf(into)).map((r) => [r.date, r.amount, r.amount_budget, r.transfer_id !== null])).toEqual([
      ['2026-10-10', 10000, 10000, true], ['2026-10-12', 10001, 10000, false],
    ])
    expect((await rowsOf(out)).map((r) => [r.date, r.amount_budget])).toEqual([['2026-10-10', -10000]])
  })

  test('an automatic link never moves a reconciled row; the new row is flagged instead', async () => {
    const current = await account()
    const savings = await account()
    await upload(savings, [{ date: '2026-10-12', amount: 6123, payee_raw: 'From Current' }])
    await asW(`select public.reconcile_account($1, 6123, '2026-10-12')`, [savings])
    expect(await upload(current, [{ date: '2026-10-10', amount: -6123, payee_raw: 'To Savings' }]))
      .toMatchObject({ transfers: 0, ambiguous: 1 })
    expect((await rowsOf(savings)).map((r) => [r.date, r.cleared, r.transfer_id])).toEqual([['2026-10-12', 'reconciled', null]])
    expect((await rowsOf(current))[0]).toMatchObject({ needs_review: 'transfer_ambiguous', transfer_id: null })
  })

  test('a dry run checks the deferred constraints and leaves them deferred for the rest of the transaction', async () => {
    const a = await account()
    const b = await account()
    await db.transaction(async (tx) => {
      await tx.query(`select public.import_rows(gen_random_uuid(), $1::jsonb, false)`, [JSON.stringify({
        account_id: a, today: TODAY, rows: [{ line: 2, date: '2026-10-10', amount: -104, payee_raw: 'Anything' }] })])
      // two inserts that only satisfy transfer_check together, at commit
      const [{ id }] = (await tx.query<{ id: string }>(
        `insert into public.transfers (budget_id, date) values ($1, '2026-10-10') returning id`, [W.budget])).rows
      for (const [acct, amount] of [[a, -104], [b, 104]] as const) {
        await tx.query(`insert into public.transactions (budget_id, account_id, date, amount, transfer_id)
                        values ($1, $2, '2026-10-10', $3, $4)`, [W.budget, acct, amount, id])
      }
    })
    expect((await rowsOf(a)).map((r) => [r.amount, r.transfer_id !== null])).toEqual([[-104, true]])
  })
})

describe('the review list and the month cache', () => {
  test('v_review carries the suggested category, approval and version for the review screen', async () => {
    const acct = await account()
    await asW(`select public.add_payee_alias($1, 'Book Nook', 'exact', 'Book Nook', $2, false)`, [W.budget, W.fun])
    await upload(acct, [{ date: '2026-10-10', amount: -1800, payee_raw: 'Book Nook' }])
    expect(await asW(`select item, payee_name, bank_payee_raw, category_name, approved, version, on_budget, rule
                      from public.v_review where account_id = $1`, [acct])).toEqual([
      { item: 'unapproved', payee_name: 'Book Nook', bank_payee_raw: 'Book Nook', category_name: 'Fun', approved: false,
        version: 1, on_budget: true, rule: 'rule "Book Nook"' },
    ])
    const [row] = await rowsOf(acct)
    expect(await asW(`select public.approve(array[$1::uuid]) as n`, [row!.id])).toEqual([{ n: 1 }])
    expect(await asW(`select count(*)::int as n from public.v_review where account_id = $1`, [acct])).toEqual([{ n: 0 }])
  })

  test('refresh_month_summary_cache() fills the cache for today in Dublin', async () => {
    await pg(`delete from public.month_summary_cache`)
    await pg(`select private.refresh_month_summary_cache()`)
    const [{ n }] = await pg<{ n: number }>(`select count(*)::int as n from public.month_summary_cache where budget_id = $1`, [W.budget])
    expect(n).toBeGreaterThanOrEqual(3)
  })
})
