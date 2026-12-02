// Payee identity (docs/bank-sync.md §5 "Payee identity (2026-10-24)"; data-model.md §2 payee_keys
// and payee_merges, §4 merge_payees, keep_payees_apart, rebuild_payee_keys): the normaliser, the
// order in which an imported row finds its payee, the trigram thresholds, merging and keeping
// apart, the backlog, and who may do what. Every description and name here is invented.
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
const asS = <T>(sql: string, params: unknown[] = []) =>
  asUser(db, world.users.s, async (tx) => (await tx.query<T>(sql, params)).rows)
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
  payee_raw?: string
  status?: 'booked' | 'pending'
  counterparty_key?: string
}

let n = 0
async function account(budget: BudgetIds = W) {
  n += 1
  const [{ id }] = await asW<{ id: string }>(`select public.open_account($1, $2, 'checking', true, '2026-09-01', 0, null) as id`,
    [budget.budget, `Identity ${n}`])
  return id
}

async function upload(accountId: string, rows: Row[], commit = true) {
  const spec = { account_id: accountId, file_name: 'identity.csv', today: TODAY, rows: rows.map((r, i) => ({ line: i + 2, ...r })) }
  const [{ r }] = await asW<{ r: { new: number; matched: number; transfers: number } }>(
    `select public.import_rows(gen_random_uuid(), $1::jsonb, $2) as r`, [JSON.stringify(spec), commit])
  return r
}

interface Landed {
  payee: string | null
  payee_id: string | null
  how: string | null
  counterparty_key: string | null
}
async function landed(accountId: string): Promise<Landed[]> {
  return pg<Landed>(
    `select p.name as payee, t.payee_id, t.source_ref ->> 'payee_match' as how, t.counterparty_key
     from public.transactions t left join public.payees p on p.id = t.payee_id
     where t.account_id = $1 and t.kind = 'normal' and t.deleted_at is null
     order by t.date, t.created_at, (t.source_ref ->> 'line')::int`, [accountId])
}

const keysOf = (payeeId: string) =>
  pg<{ kind: string; key: string; source: string }>(
    `select kind, key, source from public.payee_keys where payee_id = $1 order by kind, key`, [payeeId])
const payeeId = async (budget: BudgetIds, name: string) =>
  (await pg<{ id: string }>(`select id from public.payees where budget_id = $1 and name = $2`, [budget.budget, name]))[0]?.id
const sim = async (a: string, b: string) =>
  (await pg<{ s: number }>(`select extensions.similarity(private.payee_key($1, 'csv'), private.payee_key($2, 'csv')) as s`, [a, b]))[0].s

const CP = (c: string) => c.repeat(16).slice(0, 16)  // a synthetic counterparty_key: 16 hex characters

describe('payee_key and payee_display', () => {
  // [raw bank text, source, key, display]
  const cases: [string, string | null, string | null, string | null][] = [
    // AIB
    ['VDP-SYNTHETIC GROCER 1234 DUBLIN', 'aib', 'SYNTHETIC GROCER', 'Synthetic Grocer'],
    ['VDC-FAKE BOOKS', 'aib', 'FAKE BOOKS', 'Fake Books'],
    ['VDA-CORNER ATM CORK', 'aib', 'CORNER ATM', 'Corner ATM'],
    ['D/D MADE UP ENERGY LTD', 'aib', 'MADE UP ENERGY', 'Made Up Energy'],
    ['SALARY INVENTED LIMITED', 'aib', 'SALARY INVENTED', 'Salary Invented'],
    ['INVENTED PAYROLL OCT', 'aib', 'INVENTED PAYROLL', 'Invented Payroll'],
    // Bank of Ireland
    ['POS12OCT SYNTHETIC SUPERMARKET', 'boi', 'SYNTHETIC SUPERMARKET', 'Synthetic Supermarket'],
    ['POS 07OCT EXAMPLE CAFE', 'boi', 'EXAMPLE CAFE', 'Example Cafe'],
    ['365 ONLINE FICTIONAL PERSON', 'boi', 'FICTIONAL PERSON', 'Fictional Person'],
    ['D/D MADE UP INSURANCE PLC', 'boi', 'MADE UP INSURANCE', 'Made Up Insurance'],
    // PTSB
    ['POS SYNTHETIC CHEMIST', 'ptsb', 'SYNTHETIC CHEMIST', 'Synthetic Chemist'],
    ['CNC INVENTED BAKERY DUBLIN 2', 'ptsb', 'INVENTED BAKERY', 'Invented Bakery'],
    ['DD MADE UP GYM', 'ptsb', 'MADE UP GYM', 'Made Up Gym'],
    ['ATM SYNTHETIC STREET', 'ptsb', 'SYNTHETIC STREET', 'Synthetic Street'],
    // Revolut: a transfer number differs every time, the counterparty does not
    ['To JOHN SMITH 4821733', 'revolut', 'JOHN SMITH', 'John Smith'],
    ['To JOHN SMITH 9902118', 'revolut', 'JOHN SMITH', 'John Smith'],
    ['Payment from Jane Example', 'revolut', 'JANE EXAMPLE', 'Jane Example'],
    ['Transfer to Savings Pot', 'revolut', 'SAVINGS POT', 'Savings Pot'],
    ['Top-Up by *0000', 'revolut', 'TOP UP', 'Top-Up'],
    ['Synthetic Coffee Co', 'revolut', 'SYNTHETIC COFFEE CO', 'Synthetic Coffee Co'],
    // outside PTSB's own text an ATM marker is what the row is
    ['ATM Synthetic Street', 'revolut', 'ATM SYNTHETIC STREET', 'ATM Synthetic Street'],
    ['ATM Synthetic Street', 'csv', 'ATM SYNTHETIC STREET', 'ATM Synthetic Street'],
    // brands as they write themselves, places, cards, references, dates, accents
    ['SUPERVALU SYNTH 2207 DUBLIN', 'csv', 'SUPERVALU SYNTH', 'SuperValu Synth'],
    ['LIDL IE 0042', 'csv', 'LIDL', 'Lidl'],
    ['IKEA DUBLIN', 'enable_banking', 'IKEA', 'IKEA'],
    ['EIR BILL REF 99812', 'csv', 'EIR BILL', 'Eir Bill'],
    ["MCDONALD'S 4512 GALWAY", 'csv', 'MCDONALDS', "McDonald's"],
    ['AMAZON.IE*2X4Y63FV5', 'csv', 'AMAZON', 'Amazon.ie'],
    ['CAFÉ LUNA 12/10/2026', 'csv', 'CAFE LUNA', 'Café Luna'],
    ['BANK OF IRELAND', 'csv', 'BANK OF IRELAND', 'Bank of Ireland'],
    ['ELECTRIC IRELAND', 'csv', 'ELECTRIC IRELAND', 'Electric Ireland'],
    ['CARD 4421 INVENTED TAXI', 'csv', 'INVENTED TAXI', 'Invented Taxi'],
    ['INVENTED SHOP XXXX1234 12 OCT 26', 'csv', 'INVENTED SHOP', 'Invented Shop'],
    ['TXN 9F3K2 MADE UP STORE 2026-10-12', 'csv', 'MADE UP STORE', 'Made Up Store'],
    ['CARD PAYMENT TO EXAMPLE CINEMA LIMERICK IRL', 'enable_banking', 'EXAMPLE CINEMA', 'Example Cinema'],
    ['M&S SYNTH', 'csv', 'M AND S SYNTH', 'M&S Synth'],
    ["O'BRIENS SANDWICH BAR", 'csv', 'OBRIENS SANDWICH BAR', "O'Briens Sandwich Bar"],
    ['MCCOBBLE HARDWARE GB', 'csv', 'MCCOBBLE HARDWARE', 'McCobble Hardware'],
    // nothing but a reference: the text as it came; nothing at all: null
    ['1234567', null, '1234567', '1234567'],
    ['   ', null, null, null],
  ]
  test.each(cases)('%s (%s)', async (raw, source, key, display) => {
    expect(await pg(`select private.payee_key($1, $2) as key, private.payee_display($1, $2) as display`, [raw, source]))
      .toEqual([{ key, display }])
  })

  test('a payee name and the bank text it came from meet on one key', async () => {
    expect(await pg(`select private.payee_key('Synthetic Grocer', 'app') = private.payee_key('VDP-SYNTHETIC GROCER 1234', 'aib') as same`))
      .toEqual([{ same: true }])
    // a payee's key follows its name
    const [{ id }] = await pg<{ id: string }>(`insert into public.payees (budget_id, name) values ($1, 'Payment to Ledgerly') returning id`, [W.budget])
    expect(await pg(`select key from public.payees where id = $1`, [id])).toEqual([{ key: 'LEDGERLY' }])
    await pg(`update public.payees set name = 'Ledgerly & Sons Ltd' where id = $1`, [id])
    expect(await pg(`select key from public.payees where id = $1`, [id])).toEqual([{ key: 'LEDGERLY AND SONS' }])
  })

  test('private: neither the app nor Claude calls the normaliser directly', async () => {
    await expect(asW(`select private.payee_key('X', null)`)).rejects.toThrow(/permission denied/)
    await expect(asClaude(db, 'claude_m1', (tx) => tx.query(`select private.payee_display('X', null)`)))
      .rejects.toThrow(/permission denied/)
  })
})

describe('resolution order', () => {
  test('the owner\'s example: Revolut transfers with a new number each time land on one payee', async () => {
    const acct = await account()
    expect(await upload(acct, [
      { date: '2026-10-02', amount: -4000, payee_raw: 'To QUENTIN ARBLE 4821733', counterparty_key: CP('a1') },
      { date: '2026-10-09', amount: -4000, payee_raw: 'To QUENTIN ARBLE 9902118', counterparty_key: CP('a1') },
      // the same person under another name on the bank's side: still the counterparty's payee
      { date: '2026-10-16', amount: -2500, payee_raw: 'To Q ARBLE', counterparty_key: CP('a1') },
    ])).toMatchObject({ new: 3 })
    const rows = await landed(acct)
    expect(rows.map((r) => [r.payee, r.how, r.counterparty_key])).toEqual([
      ['Quentin Arble', 'new', CP('a1')],
      ['Quentin Arble', 'counterparty', CP('a1')],
      ['Quentin Arble', 'counterparty', CP('a1')],
    ])
    // the counterparty, and the other name (no payee has that key), now mean the payee
    expect(await keysOf(rows[0].payee_id!)).toEqual([
      { kind: 'counterparty', key: CP('a1'), source: 'bank' },
      { kind: 'name', key: 'Q ARBLE', source: 'bank' },
    ])
    // a CSV row without a counterparty, in another account, finds it by that name
    const other = await account()
    await upload(other, [{ date: '2026-10-17', amount: -1000, payee_raw: 'Payment to Q ARBLE' }])
    expect((await landed(other)).map((r) => [r.payee, r.how])).toEqual([['Quentin Arble', 'name key']])
  })

  test('counterparty → name key → payee key: each before the next', async () => {
    const grocer = await payeeId(W, 'Shop')
    const acct = await account()
    // the seed gives counterparty 0123456789abcdef and the name key SEEDED SHOP to "Shop"
    await pg(`insert into public.payees (budget_id, name) values ($1, 'Seeded Shop')`, [W.budget])
    await upload(acct, [
      { date: '2026-10-03', amount: -100, payee_raw: 'Seeded Shop', counterparty_key: '0123456789abcdef' },
      { date: '2026-10-04', amount: -200, payee_raw: 'SEEDED SHOP 4417' },
    ])
    const rows = await landed(acct)
    expect(rows.map((r) => [r.payee_id, r.how])).toEqual([[grocer, 'counterparty'], [grocer, 'name key']])
    // with no name key, a payee whose own key it is
    const plain = await account()
    await upload(plain, [{ date: '2026-10-05', amount: -300, payee_raw: 'POS SEEDED SHOP' }])
    expect((await landed(plain)).map((r) => r.how)).toEqual(['name key'])
    await upload(plain, [{ date: '2026-10-06', amount: -300, payee_raw: 'VDP-SHOPS DUBLIN' }])
    expect((await landed(plain)).map((r) => [r.payee, r.how])).toEqual([['Shop', 'name key'], ['Shops', 'payee key']])
  })

  test('a person\'s payee rule still comes first, and teaches no key', async () => {
    const acct = await account()
    await asW(`select public.add_payee_alias($1, 'To ORRIN VALE', 'prefix', 'Orrin (rent)', $2, false)`, [W.budget, W.rent])
    await upload(acct, [{ date: '2026-10-07', amount: -90000, payee_raw: 'To ORRIN VALE 5550001', counterparty_key: CP('b2') }])
    const [row] = await landed(acct)
    expect(row).toMatchObject({ payee: 'Orrin (rent)', how: null, counterparty_key: CP('b2') })
    expect(await pg(`select count(*)::int as n from public.payee_keys where key = $1`, [CP('b2')])).toEqual([{ n: 0 }])
  })

  test('≥ 0.8 is the same payee and learns the key; 0.55–0.8 is a new payee and a merge item; below is just new', async () => {
    const acct = await account()
    await upload(acct, [
      { date: '2026-10-01', amount: -500, payee_raw: 'SANDPIPER GROCER' },
      { date: '2026-10-01', amount: -600, payee_raw: 'MARROWDALE PHARMACY' },
      { date: '2026-10-01', amount: -700, payee_raw: 'THISTLEDOWN' },
    ])
    expect(await sim('SANDPIPER GROCERS', 'SANDPIPER GROCER')).toBeGreaterThanOrEqual(0.8)
    const middle = await sim('MARROWDALE PHARMACIES', 'MARROWDALE PHARMACY')
    expect(middle).toBeGreaterThanOrEqual(0.55)
    expect(middle).toBeLessThan(0.8)
    expect(await sim('THISTLEDOWN GARDEN CENTRE', 'THISTLEDOWN')).toBeLessThan(0.55)

    await upload(acct, [
      { date: '2026-10-08', amount: -500, payee_raw: 'VDP-SANDPIPER GROCERS 2210' },
      { date: '2026-10-08', amount: -600, payee_raw: 'MARROWDALE PHARMACIES' },
      { date: '2026-10-08', amount: -700, payee_raw: 'THISTLEDOWN GARDEN CENTRE' },
    ])
    const rows = await landed(acct)
    expect(rows.slice(3).map((r) => [r.payee, r.how])).toEqual([
      ['Sandpiper Grocer', expect.stringMatching(/^similar 0\.(8|9)\d$/)],
      ['Marrowdale Pharmacies', 'new'],
      ['Thistledown Garden Centre', 'new'],
    ])
    expect(await keysOf(rows[0].payee_id!)).toEqual([{ kind: 'name', key: 'SANDPIPER GROCERS', source: 'match' }])
    // the next one goes straight to the payee by its learned key
    await upload(acct, [{ date: '2026-10-15', amount: -500, payee_raw: 'SANDPIPER GROCERS' }])
    expect((await landed(acct)).at(-1)).toMatchObject({ payee: 'Sandpiper Grocer', how: 'name key' })

    const items = await asW<Record<string, unknown>>(
      `select item, transaction_id, ref_id is not null as has_ref, date::text, payee_name, detail, payee_id, other_payee_id,
              similarity::float8 as similarity
       from public.v_review where budget_id = $1 and item = 'payee_merge' and payee_name like 'Marrowdale%'`, [W.budget])
    expect(items).toEqual([{
      item: 'payee_merge', transaction_id: null, has_ref: true, date: expect.any(String), payee_name: 'Marrowdale Pharmacies',
      detail: 'Marrowdale Pharmacy', payee_id: rows[4].payee_id, other_payee_id: rows[1].payee_id,
      similarity: Number(middle.toFixed(3)),
    }])
    expect(await pg(`select count(*)::int as n from public.payee_merges where $1 in (payee_id, into_payee_id)`, [rows[5].payee_id]))
      .toEqual([{ n: 0 }])
  })

  test('a learned name key counts for likeness too: the bank\'s text is nearer than the payee\'s name', async () => {
    const acct = await account()
    await upload(acct, [{ date: '2026-10-01', amount: -800, payee_raw: 'QUILLFEATHER BAKERS' }])
    const [{ payee_id: bakers }] = await landed(acct)
    // the person renamed the payee; its own key moved away, the bank's text stayed a name key
    await pg(`update public.payees set name = 'Our bakery' where id = $1`, [bakers])
    await pg(`insert into public.payee_keys (budget_id, kind, key, payee_id, source) values ($1, 'name', 'QUILLFEATHER BAKERS', $2, 'import')`,
      [W.budget, bakers])
    expect(await sim('QUILLFEATHER BAKERY', 'QUILLFEATHER BAKERS')).toBeGreaterThanOrEqual(0.8)
    await upload(acct, [{ date: '2026-10-08', amount: -800, payee_raw: 'QUILLFEATHER BAKERY' }])
    expect((await landed(acct)).at(-1)).toMatchObject({ payee_id: bakers, how: expect.stringMatching(/^similar 0\.8\d$/) })
  })

  test('a dry run finds the payees a commit would and writes none of them', async () => {
    const acct = await account()
    const before = await pg<{ p: number; k: number; m: number }>(
      `select (select count(*)::int from public.payees) as p, (select count(*)::int from public.payee_keys) as k,
              (select count(*)::int from public.payee_merges) as m`)
    expect(await upload(acct, [{ date: '2026-10-02', amount: -100, payee_raw: 'To WILLOWBY KESTREL 1', counterparty_key: CP('c3') },
                               { date: '2026-10-02', amount: -200, payee_raw: 'MARROWDALE PHARMACISTS' }], false))
      .toMatchObject({ new: 2 })
    expect(await pg(`select (select count(*)::int from public.payees) as p, (select count(*)::int from public.payee_keys) as k,
                            (select count(*)::int from public.payee_merges) as m`)).toEqual(before)
  })

  test('a counterparty that becomes a transfer keeps its key for the next row; a claimed twin takes the key', async () => {
    const from = await account()
    const to = await account()
    await upload(to, [{ date: '2026-10-10', amount: 7000, payee_raw: 'From Pot Holder' }])
    expect(await upload(from, [{ date: '2026-10-10', amount: -7000, payee_raw: 'To POT HOLDER 77100', counterparty_key: CP('d4') }]))
      .toMatchObject({ new: 1, transfers: 1 })
    const [side] = await landed(from)
    expect(side).toMatchObject({ payee: 'Pot Holder', counterparty_key: CP('d4') })
    await upload(from, [{ date: '2026-10-17', amount: -3000, payee_raw: 'To P HOLDER', counterparty_key: CP('d4') }])
    expect((await landed(from)).at(-1)).toMatchObject({ payee: 'Pot Holder', how: 'counterparty' })

    // a row typed by hand, then the bank's: the bank's row claims it and brings the key
    const hand = await account()
    await asW(`select public.add_transaction($1, '2026-10-12', -1500, 'Window cleaner', null, null, 'uncleared', false, null, null)`, [hand])
    expect(await upload(hand, [{ date: '2026-10-12', amount: -1500, payee_raw: 'To SQUEEGEE SERVICES', counterparty_key: CP('e5') }]))
      .toMatchObject({ new: 0, matched: 1 })
    expect(await landed(hand)).toMatchObject([{ payee: 'Window cleaner', counterparty_key: CP('e5') }])
  })

  test('a counterparty_key must be 16 hex characters', async () => {
    const acct = await account()
    const err = await failure(upload(acct, [{ date: '2026-10-02', amount: -100, payee_raw: 'X', counterparty_key: 'IE00MOCK0001' }]))
    expect(err.message).toMatch(/counterparty_key of 16 hex characters/)
  })

  test('the engine\'s own payees are never matched to bank text', async () => {
    const acct = await account()
    await upload(acct, [{ date: '2026-10-03', amount: -100, payee_raw: 'STARTING BALANCES' }])
    expect((await landed(acct)).map((r) => [r.payee, r.how])).toEqual([['Starting Balances', 'new']])
  })
})

describe('merge_payees and keep_payees_apart', () => {
  test('one payee becomes the other: rows, schedules, rules and keys move, the key stays learned, the item goes', async () => {
    const acct = await account()
    await upload(acct, [
      { date: '2026-10-01', amount: -100, payee_raw: 'TINDLEWICK BOOKS', counterparty_key: CP('f6') },
      { date: '2026-10-02', amount: -200, payee_raw: 'TINDLEWICK BOOKSHOP', counterparty_key: CP('f7') },
    ])
    const [books, shop] = (await landed(acct)).map((r) => r.payee_id!)
    expect(books).not.toBe(shop)
    const [{ id: item }] = await pg<{ id: string }>(`select id from public.payee_merges where payee_id = $1 and into_payee_id = $2`,
      [shop, books])
    // a deleted row, a schedule, a rule and a learned default on the payee that goes
    const [{ id: gone }] = await pg<{ id: string }>(
      `select id from public.transactions where account_id = $1 and payee_id = $2`, [acct, shop])
    await pg(`update public.transactions set deleted_at = now() where id = $1`, [gone])
    await upload(acct, [{ date: '2026-10-09', amount: -250, payee_raw: 'TINDLEWICK BOOKSHOP' }])
    await asW(`select public.save_scheduled($1, null, null, $2, '2099-01-01', 'monthly', -999, 'Tindlewick Bookshop', $3, null, null, null, false, null)`,
      [W.budget, acct, W.fun])
    await asW(`select public.add_payee_alias($1, 'TINDLEWICK BOOKSHOP ONLINE', 'exact', 'Tindlewick Bookshop', null, false)`, [W.budget])
    await pg(`update public.payees set default_category_id = $2, consistent_count = 2 where id = $1`, [shop, W.fun])

    expect((await asW<{ r: unknown }>(`select public.merge_payees($1, $2) as r`, [shop, books]))[0].r)
      .toEqual({ payee_id: books, transactions: 2, scheduled: 1, rules: 1, keys: 1 })
    expect(await pg(`select count(*)::int as n from public.payees where id = $1`, [shop])).toEqual([{ n: 0 }])
    expect(await pg(`select count(*)::int as n from public.transactions where payee_id = $1`, [books])).toEqual([{ n: 3 }])
    expect(await pg(`select default_category_id, consistent_count from public.payees where id = $1`, [books]))
      .toEqual([{ default_category_id: W.fun, consistent_count: 2 }])
    expect(await keysOf(books)).toEqual([
      { kind: 'counterparty', key: CP('f6'), source: 'bank' },
      { kind: 'counterparty', key: CP('f7'), source: 'bank' },
      { kind: 'name', key: 'TINDLEWICK BOOKSHOP', source: 'merge' },
    ])
    expect(await pg(`select count(*)::int as n from public.payee_merges where id = $1`, [item])).toEqual([{ n: 0 }])
    expect(await asW(`select count(*)::int as n from public.v_review where item = 'payee_merge' and ref_id = $1`, [item]))
      .toEqual([{ n: 0 }])
    // audited, in the merge's own transaction: the moved rows, schedule, rule and keys, the payees
    expect(await pg(`select table_name, action, count(*)::int as n from public.audit_log
                     where budget_id = $1 and xact = (select xact from public.audit_log where budget_id = $1 order by id desc limit 1)
                     group by 1, 2 order by 1, 2`, [W.budget])).toEqual([
      { table_name: 'payee_aliases', action: 'update', n: 1 },
      { table_name: 'payee_keys', action: 'insert', n: 1 },
      { table_name: 'payee_keys', action: 'update', n: 1 },
      { table_name: 'payee_merges', action: 'delete', n: 1 },
      { table_name: 'payees', action: 'delete', n: 1 },
      { table_name: 'payees', action: 'update', n: 1 },  // the learned default it took
      { table_name: 'scheduled_transactions', action: 'update', n: 1 },
      { table_name: 'transactions', action: 'update', n: 2 },
    ])
    // the bank's next row with the old key lands on the payee that stayed
    await upload(acct, [{ date: '2026-10-16', amount: -300, payee_raw: 'VDP-TINDLEWICK BOOKSHOP 9921' }])
    expect((await landed(acct)).at(-1)).toMatchObject({ payee_id: books, how: 'name key' })
  })

  test('an item of the merged payee follows it; an apart answer wins over an open item', async () => {
    const ids: Record<string, string> = {}
    for (const name of ['Larkspire One', 'Larkspire Two', 'Larkspire Three']) {
      ids[name] = (await pg<{ id: string }>(`insert into public.payees (budget_id, name) values ($1, $2) returning id`, [W.budget, name]))[0].id
    }
    const [a, b, c] = [ids['Larkspire One'], ids['Larkspire Two'], ids['Larkspire Three']]
    // One~Two and Three~Two are open; One and Three are kept apart; One goes into Two
    await pg(`insert into public.payee_merges (budget_id, payee_id, into_payee_id, similarity) values ($1, $2, $3, 0.7), ($1, $4, $3, 0.7)`,
      [W.budget, a, b, c])
    expect(await asW(`select public.keep_payees_apart($1, $2) as n`, [a, c])).toEqual([{ n: 1 }])
    expect(await asW(`select public.keep_payees_apart($1, $2) as n`, [c, a])).toEqual([{ n: 0 }])
    await asW(`select public.merge_payees($1, $2)`, [a, b])
    expect(await pg(`select payee_id, into_payee_id, status from public.payee_merges where $1 in (payee_id, into_payee_id)
                     or $2 in (payee_id, into_payee_id) or $3 in (payee_id, into_payee_id)`, [a, b, c]))
      .toEqual([{ payee_id: c, into_payee_id: b, status: 'apart' }])
  })

  test('kept apart: off the review list, never proposed again, by an import or the backlog', async () => {
    const acct = await account()
    await upload(acct, [{ date: '2026-10-01', amount: -100, payee_raw: 'OMBREVALE CAFE' }])
    await upload(acct, [{ date: '2026-10-02', amount: -100, payee_raw: 'OMBREVALE CAFE BAR' }])
    const [cafe, bar] = (await landed(acct)).map((r) => r.payee_id!)
    const open = () => asW<{ n: number }>(
      `select count(*)::int as n from public.v_review where item = 'payee_merge' and payee_id in ($1, $2)`, [cafe, bar])
    expect(await open()).toEqual([{ n: 1 }])
    expect(await asW(`select public.keep_payees_apart($1, $2) as n`, [bar, cafe])).toEqual([{ n: 1 }])
    expect(await open()).toEqual([{ n: 0 }])
    await asW(`select public.rebuild_payee_keys($1)`, [W.budget])
    expect(await open()).toEqual([{ n: 0 }])
    expect(await pg(`select status, decided_by like 'user:%' as by_user from public.payee_merges where $1 in (payee_id, into_payee_id)`, [cafe]))
      .toEqual([{ status: 'apart', by_user: true }])
  })

  test('refused: one payee twice, a payee of another budget, two budgets, a stranger; never Claude', async () => {
    const shop = await payeeId(W, 'Shop')
    const shops = await payeeId(W, 'Shops')
    const hShop = await payeeId(H, 'Shop')
    const sShop = await payeeId(S, 'Shop')
    expect((await failure(asW(`select public.merge_payees($1, $1)`, [shop]))).code).toBe('22023')
    expect((await failure(asW(`select public.merge_payees($1, $2)`, [sShop, shop]))).code).toBe('P0002')
    expect((await failure(asW(`select public.merge_payees($1, $2)`, [shop, sShop]))).code).toBe('P0002')
    expect((await failure(asW(`select public.merge_payees($1, $2)`, [hShop, shop]))).code).toBe('22023')
    expect((await failure(asW(`select public.keep_payees_apart($1, $2)`, [hShop, shop]))).code).toBe('22023')
    expect((await failure(asS(`select public.keep_payees_apart($1, $2)`, [shop, shops]))).code).toBe('P0002')
    expect((await failure(asS(`select public.rebuild_payee_keys($1)`, [W.budget]))).code).toBe('42501')
    for (const sql of [`select public.merge_payees($1, $2)`, `select public.keep_payees_apart($1, $2)`]) {
      await expect(asClaude(db, 'claude_m1', (tx) => tx.query(sql, [shops, shop]))).rejects.toThrow(/permission denied/)
    }
    await expect(asClaude(db, 'claude_m1', (tx) => tx.query(`select public.rebuild_payee_keys($1)`, [W.budget])))
      .rejects.toThrow(/permission denied/)
    // Claude reads what the budget knows of its payees
    expect(await asClaude(db, 'claude_m1', async (tx) =>
      (await tx.query(`select kind, key from public.payee_keys where budget_id = $1 and key = 'SEEDED SHOP'`, [W.budget])).rows))
      .toEqual([{ kind: 'name', key: 'SEEDED SHOP' }])
    expect(await asClaude(db, 'claude_m2', async (tx) =>
      (await tx.query(`select count(*)::int as n from public.payee_keys where budget_id = $1`, [W.budget])).rows)).toEqual([{ n: 0 }])
    // no app role writes the tables directly
    await expect(asW(`insert into public.payee_keys (budget_id, kind, key, payee_id, source) values ($1, 'name', 'SNEAKY', $2, 'import')`,
      [W.budget, shop])).rejects.toThrow(/permission denied/)
    await expect(asW(`update public.payee_merges set status = 'apart'`)).rejects.toThrow(/permission denied/)
  })
})

describe('rebuild_payee_keys', () => {
  test('recomputes every key, proposes look-alike pairs once (fewer rows into more), never merges, audited', async () => {
    const budget = H
    const acct = await account(budget)
    await upload(acct, [
      { date: '2026-10-01', amount: -100, payee_raw: 'WRENFIELD OPTICIAN' },
      { date: '2026-10-02', amount: -100, payee_raw: 'WRENFIELD OPTICIAN' },
    ])
    const optician = await payeeId(budget, 'Wrenfield Optician')
    // a payee typed long ago, before keys; and the engine's payees, which never pair
    const [{ id: typed }] = await pg<{ id: string }>(`insert into public.payees (budget_id, name) values ($1, 'Wrenfield Opticians') returning id`,
      [budget.budget])
    await pg(`insert into public.payees (budget_id, name) values ($1, 'Manual Balance Adjustment'), ($1, 'Reconciliation Balance Adjustment')`,
      [budget.budget])
    await pg(`select set_config('app.skip_audit', 'on', false)`)
    await pg(`update public.payees set key = null where id = $1`, [typed])
    await pg(`select set_config('app.skip_audit', '', false)`)
    const payees = (await pg<{ n: number }>(`select count(*)::int as n from public.payees where budget_id = $1`, [budget.budget]))[0].n

    const [{ r }] = await asW<{ r: Record<string, unknown> }>(`select public.rebuild_payee_keys($1) as r`, [budget.budget])
    expect(r).toMatchObject({ budget_id: budget.budget, payees, keys_changed: 1 })
    expect(r.proposed).toBeGreaterThanOrEqual(1)
    expect(await pg(`select key from public.payees where id = $1`, [typed])).toEqual([{ key: 'WRENFIELD OPTICIANS' }])
    expect(await pg(`select payee_id, into_payee_id, status from public.payee_merges where $1 in (payee_id, into_payee_id)`, [typed]))
      .toEqual([{ payee_id: typed, into_payee_id: optician, status: 'open' }])
    expect(await pg(`select count(*)::int as n from public.payee_merges m join public.payees p on p.id in (m.payee_id, m.into_payee_id)
                     where p.name like '%Balance Adjustment'`)).toEqual([{ n: 0 }])
    expect(await pg(`select count(*)::int as n from public.payees where budget_id = $1`, [budget.budget])).toEqual([{ n: payees }])
    expect(await pg(`select count(*)::int as n from public.audit_log where table_name = 'payee_merges' and action = 'insert'
                     and new ->> 'payee_id' = $1`, [typed])).toEqual([{ n: 1 }])
    // again: nothing new
    expect((await asW<{ r: Record<string, unknown> }>(`select public.rebuild_payee_keys($1) as r`, [budget.budget]))[0].r)
      .toMatchObject({ keys_changed: 0, proposed: 0 })
  })
})
