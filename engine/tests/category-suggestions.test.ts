// Categories from history (docs/bank-sync.md §6 "Categories from history (2026-10-24)";
// data-model.md §2 mcc_categories, category_corrections, budgets.auto_approve_from_history; §4
// suggest_category, import_rows, apply_rules, set_category, set_payee, update_transaction,
// suggest_for_backlog; §5 v_review): the signals and their thresholds, amount bands, the merchant
// category code map and its name matching, refunds, corrections and the two-corrections rule, the
// auto-approve switch, the backlog, and renames re-pointing learned payee keys. Every payee, amount
// and date here is invented.
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { asClaude, asService, asUser, freshDb } from './harness'
import { seedWorld, type World } from './seed'

let db: PGlite
let world: World
beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
})

const TODAY = '2026-10-22'
const pg = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows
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
/** The date n days before TODAY. */
const ago = (n: number) => {
  const d = new Date(`${TODAY}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() - n)
  return d.toISOString().slice(0, 10)
}

interface Budget { budget: string; inflow: string; groceries: string; eating: string; fun: string; rent: string; account: string }
let nBudget = 0
/** A budget of w's own (so no other test's history reaches it), with an on-budget account opened in 2025. */
async function freshBudget(extra: string[] = []): Promise<Budget & Record<string, string>> {
  nBudget += 1
  const [{ id: budget }] = await pg<{ id: string }>(`insert into public.budgets (name) values ($1) returning id`, [`Suggest ${nBudget}`])
  await pg(`insert into public.budget_members (budget_id, user_id) values ($1, $2)`, [budget, world.users.w])
  const cat = async (n: string, inflow = false) => (await pg<{ id: string }>(
    `insert into public.categories (budget_id, name, is_inflow) values ($1, $2, $3) returning id`, [budget, n, inflow]))[0]!.id
  const out: Record<string, string> = {
    budget, inflow: await cat('Inflow: Ready to Assign', true), groceries: await cat('Groceries'),
    eating: await cat('🍽 Éating-Out!'), fun: await cat('Fun'), rent: await cat('Rent'),
  }
  for (const n of extra) out[n] = await cat(n)
  out.account = await account(budget)
  return out as Budget & Record<string, string>
}
async function account(budget: string, onBudget = true) {
  const [{ id }] = await asW<{ id: string }>(
    `select public.open_account($1, $2, $3, $4, '2025-01-01', 0, null) as id`,
    [budget, `Account ${Math.random().toString(36).slice(2, 8)}`, onBudget ? 'checking' : 'investment', onBudget])
  return id
}
async function payee(budget: string, name: string) {
  return (await pg<{ id: string }>(
    `insert into public.payees (budget_id, name) values ($1, $2)
     on conflict (budget_id, name) do update set name = excluded.name returning id`, [budget, name]))[0]!.id
}
/** Approved, categorised rows of a payee: [days ago, amount, category]. Returns their ids. */
async function history(b: Budget, name: string, rows: [number, number, string][], acct = b.account) {
  const p = await payee(b.budget, name)
  const ids: string[] = []
  for (const [days, amount, category] of rows) {
    ids.push((await pg<{ id: string }>(
      `insert into public.transactions (budget_id, account_id, date, payee_id, amount, category_id, cleared, approved)
       values ($1, $2, $3, $4, $5, $6, 'cleared', true) returning id`, [b.budget, acct, ago(days), p, amount, category]))[0]!.id)
  }
  return { payee: p, ids }
}

interface Suggestion {
  category_id: string | null
  confidence: string | null
  reason: string | null
  runner_up: string | null
  approve: boolean
  suggestions: { category_id: string; confidence: number }[] | null
}
async function suggest(b: Budget, payeeId: string | null, amount: number, opts: { date?: string; mcc?: string; acct?: string } = {}) {
  return (await pg<Suggestion>(
    `select category_id, confidence::text, reason, runner_up, approve, suggestions
     from private.suggest_category($1, $2, $3, $4, $5, $6)`,
    [b.budget, payeeId, opts.acct ?? b.account, amount, opts.date ?? TODAY, opts.mcc ?? null]))[0]!
}
const none = { category_id: null, confidence: null, reason: null, runner_up: null, approve: false, suggestions: null }

interface Row { date: string; amount: number; payee_raw?: string; status?: string; merchant_category_code?: string; counterparty_key?: string }
async function upload(acct: string, rows: Row[], user = world.users.w) {
  const spec = { account_id: acct, file_name: 'suggest.csv', today: TODAY, rows: rows.map((r, i) => ({ line: i + 2, ...r })) }
  return (await as<{ r: Record<string, number> }>(user, `select public.import_rows(gen_random_uuid(), $1::jsonb, true) as r`,
    [JSON.stringify(spec)]))[0]!.r
}
interface Landed {
  id: string
  payee: string | null
  payee_id: string | null
  amount: number
  category_id: string | null
  approved: boolean
  version: number
  ref: Record<string, unknown>
}
const landed = (acct: string) => pg<Landed>(
  `select t.id, p.name as payee, t.payee_id, t.amount::int, t.category_id, t.approved, t.version, coalesce(t.source_ref, '{}') - 'line' as ref
   from public.transactions t left join public.payees p on p.id = t.payee_id
   where t.account_id = $1 and t.kind = 'normal' and t.deleted_at is null and t.import_source is not null
   order by t.date, t.created_at, (t.source_ref ->> 'line')::int`, [acct])

describe('suggest_category: payee history', () => {
  test('≥ 0.9 with three rows assigns and approves; with one or two rows it only assigns', async () => {
    const b = await freshBudget()
    const three = await history(b, 'Corner Grocer', [[10, -2000, b.groceries], [20, -2400, b.groceries], [30, -1800, b.groceries]])
    expect(await suggest(b, three.payee, -2500)).toEqual({
      category_id: b.groceries, confidence: '1.00', reason: 'history', runner_up: null, approve: true, suggestions: null })
    const two = await history(b, 'Second Grocer', [[10, -2000, b.groceries], [20, -2400, b.groceries]])
    expect(await suggest(b, two.payee, -2500)).toMatchObject({ category_id: b.groceries, confidence: '1.00', approve: false })
    // the guard of bank-sync.md §6: an amount far from the rows' median, or the other way, is not approved
    expect(await suggest(b, three.payee, -9000)).toMatchObject({ category_id: b.groceries, approve: false })
    expect(await suggest(b, three.payee, 2000)).toMatchObject({ category_id: b.groceries, approve: false })
  })

  test('0.6 to 0.9 assigns without approval and names the runner-up; under 0.6 the top two are suggestions', async () => {
    const b = await freshBudget()
    const mostly = await history(b, 'Mostly Groceries', [
      [5, -1000, b.groceries], [5, -1000, b.groceries], [5, -1000, b.groceries], [5, -1000, b.groceries], [5, -1000, b.fun]])
    expect(await suggest(b, mostly.payee, -1000, { date: ago(5) })).toEqual({
      category_id: b.groceries, confidence: '0.80', reason: 'history', runner_up: b.fun, approve: false, suggestions: null })
    const mixed = await history(b, 'Mixed Market', [
      [5, -1000, b.groceries], [5, -1000, b.groceries], [5, -1000, b.groceries], [5, -1000, b.fun], [5, -1000, b.fun],
      [5, -1000, b.rent]])
    expect(await suggest(b, mixed.payee, -1000, { date: ago(5) })).toEqual({
      category_id: null, confidence: '0.50', reason: 'history', runner_up: null, approve: false,
      suggestions: [{ category_id: b.groceries, confidence: 0.5 }, { category_id: b.fun, confidence: 0.33 }] })
  })

  test('a row\'s weight halves every 90 days; rows over 12 months old are not history; the newest 20 at most', async () => {
    const b = await freshBudget()
    // two Fun rows 270 days back weigh 0.125 each against one Groceries row today: Groceries at 0.8
    const decayed = await history(b, 'Decayed Shop', [[270, -1000, b.fun], [270, -1000, b.fun], [0, -1000, b.groceries]])
    expect(await suggest(b, decayed.payee, -1000)).toMatchObject({ category_id: b.groceries, confidence: '0.80', runner_up: b.fun })
    const old = await history(b, 'Old Shop', [[400, -1000, b.fun], [380, -1000, b.fun]])
    expect(await suggest(b, old.payee, -1000)).toEqual(none)
    // twenty Groceries rows in the last weeks hide five older Fun rows
    const many = await history(b, 'Busy Shop', [
      ...Array.from({ length: 20 }, (_, i): [number, number, string] => [i + 1, -1000, b.groceries]),
      ...Array.from({ length: 5 }, (_, i): [number, number, string] => [30 + i, -1000, b.fun])])
    expect(await suggest(b, many.payee, -1000)).toMatchObject({ category_id: b.groceries, confidence: '1.00', approve: true })
  })

  test('Inflow: Ready to Assign is only ever a suggestion; unapproved, deleted and split rows are not history', async () => {
    const b = await freshBudget()
    const employer = await history(b, 'Example Employer', [[30, 250000, b.inflow], [60, 250000, b.inflow], [90, 250000, b.inflow]])
    expect(await suggest(b, employer.payee, 250000)).toEqual({
      category_id: null, confidence: '1.00', reason: 'history', runner_up: null, approve: false,
      suggestions: [{ category_id: b.inflow, confidence: 1 }] })
    const shop = await history(b, 'Quiet Shop', [[3, -500, b.fun], [4, -500, b.fun], [5, -500, b.fun]])
    await pg(`update public.transactions set approved = false where id = $1`, [shop.ids[0]])
    await pg(`update public.transactions set deleted_at = now() where id = $1`, [shop.ids[1]])
    expect(await suggest(b, shop.payee, -500)).toMatchObject({ category_id: b.fun, confidence: '1.00', approve: false })
    // an off-budget account gets nothing
    expect(await suggest(b, shop.payee, -500, { acct: await account(b.budget, false) })).toEqual(none)
  })
})

describe('suggest_category: amount bands', () => {
  test('two categories of three rows or more whose ranges are apart: the band decides at 0.95 and approves', async () => {
    const b = await freshBudget()
    const store = await history(b, 'Gadget And Rent Co', [
      [2, -500, b.fun], [3, -700, b.fun], [4, -900, b.fun], [5, -600, b.fun], [6, -800, b.fun],
      [7, -50000, b.rent], [8, -52000, b.rent], [9, -51000, b.rent]])
    expect(await suggest(b, store.payee, -51500)).toEqual({
      category_id: b.rent, confidence: '0.95', reason: 'amount_band', runner_up: b.fun, approve: true, suggestions: null })
    expect(await suggest(b, store.payee, -650)).toMatchObject({ category_id: b.fun, reason: 'amount_band', runner_up: b.rent })
    // inside neither band: history decides (Fun has more weight), unapproved
    expect(await suggest(b, store.payee, -20000)).toMatchObject({ category_id: b.fun, reason: 'history', approve: false })
  })

  test('overlapping ranges, or a category of two rows, decide nothing by amount', async () => {
    const b = await freshBudget()
    const overlap = await history(b, 'Overlap Store', [
      [2, -500, b.fun], [3, -3000, b.fun], [4, -900, b.fun], [5, -2000, b.rent], [6, -6000, b.rent], [7, -5000, b.rent]])
    expect(await suggest(b, overlap.payee, -5500)).toMatchObject({ reason: 'history', category_id: null })
    const thin = await history(b, 'Thin Store', [
      [2, -500, b.fun], [3, -700, b.fun], [4, -900, b.fun], [5, -50000, b.rent], [6, -52000, b.rent]])
    expect(await suggest(b, thin.payee, -51000)).toMatchObject({ reason: 'history', category_id: b.fun, confidence: '0.60' })
  })
})

describe('suggest_category: merchant category codes', () => {
  test('the map holds the common codes, four digits each', async () => {
    const rows = await pg<{ mcc: string; category_name: string }>(`select mcc, category_name from public.mcc_categories order by mcc`)
    expect(rows.length).toBeGreaterThanOrEqual(40)
    expect(rows.every((r) => /^\d{4}$/.test(r.mcc))).toBe(true)
    expect(rows.find((r) => r.mcc === '5411')).toEqual({ mcc: '5411', category_name: 'Groceries' })
    expect(rows.find((r) => r.mcc === '5814')).toEqual({ mcc: '5814', category_name: 'Eating Out' })
  })

  test('a payee without history takes the category its code names, ignoring case, accents and punctuation', async () => {
    const b = await freshBudget()
    const fresh = await payee(b.budget, 'Brand New Bistro')
    // "🍽 Éating-Out!" is the budget's name for what the map calls Eating Out
    expect(await suggest(b, fresh, -1850, { mcc: '5812' })).toEqual({
      category_id: b.eating, confidence: '0.70', reason: 'mcc', runner_up: null, approve: false, suggestions: null })
    expect(await suggest(b, null, -1850, { mcc: '5411' })).toMatchObject({ category_id: b.groceries, reason: 'mcc' })
    // a code the budget has no category for, an unknown code, no code
    expect(await suggest(b, fresh, -1850, { mcc: '4511' })).toEqual(none)
    expect(await suggest(b, fresh, -1850, { mcc: '0001' })).toEqual(none)
    expect(await suggest(b, fresh, -1850)).toEqual(none)
    // history comes first
    const known = await history(b, 'Known Bistro', [[10, -1800, b.fun]])
    expect(await suggest(b, known.payee, -1850, { mcc: '5812' })).toMatchObject({ category_id: b.fun, reason: 'history' })
  })

  test('import: the code goes to source_ref.mcc and to a held row\'s payload; a malformed code is refused', async () => {
    const b = await freshBudget()
    await upload(b.account, [
      { date: ago(1), amount: -1290, payee_raw: 'NEW NOODLE BAR', merchant_category_code: '5812' },
      { date: '2026-11-30', amount: -900, payee_raw: 'FUTURE FUEL', merchant_category_code: '5541' },
    ])
    const [row] = await landed(b.account)
    expect(row).toMatchObject({ category_id: b.eating, approved: false, ref: { rule: 'mcc', confidence: 0.7, mcc: '5812', payee_match: 'new' } })
    expect(await pg(`select payload ->> 'merchant_category_code' as mcc from public.bank_rows br
                     join public.import_batches ib on ib.id = br.import_batch_id where ib.account_id = $1`, [b.account]))
      .toEqual([{ mcc: '5541' }])
    expect((await failure(upload(b.account, [{ date: ago(1), amount: -100, payee_raw: 'X', merchant_category_code: '58a2' }]))).message)
      .toMatch(/merchant_category_code of 4 digits/)
  })
})

describe('suggest_category: refunds', () => {
  test('an inflow from a payee paid the same amount (±1 cent) within 60 days takes that purchase\'s category', async () => {
    const b = await freshBudget()
    const shop = await history(b, 'Returns Desk', [[10, -2599, b.fun]])
    expect(await suggest(b, shop.payee, 2599)).toEqual({
      category_id: b.fun, confidence: '0.95', reason: 'refund', runner_up: null, approve: false, suggestions: null })
    expect(await suggest(b, shop.payee, 2600)).toMatchObject({ reason: 'refund' })
    // two cents out is no refund (the history signal answers instead)
    expect(await suggest(b, shop.payee, 2601)).toMatchObject({ reason: 'history', category_id: b.fun })
    // 61 days after the purchase, or another payee's purchase, is no refund either
    expect(await suggest(b, shop.payee, 2599, { date: ago(-51) })).toMatchObject({ reason: 'history' })
    const other = await history(b, 'Other Desk', [[1, -100, b.rent]])
    expect(await suggest(b, other.payee, 2599)).toMatchObject({ reason: 'history', category_id: b.rent })
    // an unapproved purchase still counts, an approved one first
    const pending = await payee(b.budget, 'Fresh Returns')
    await pg(`insert into public.transactions (budget_id, account_id, date, payee_id, amount, category_id, cleared, approved)
              values ($1, $2, $3, $4, -4000, $5, 'cleared', false)`, [b.budget, b.account, ago(3), pending, b.groceries])
    expect(await suggest(b, pending, 4000)).toMatchObject({ reason: 'refund', category_id: b.groceries })
  })
})

describe('corrections', () => {
  const setCategory = (row: string, category: string | null, user = world.users.w) =>
    as(user, `select public.set_category($1, $2)`, [row, category])
  const approve = (row: string) => asW(`select public.approve(array[$1]::uuid[])`, [row])
  const corrections = (b: Budget) => pg<{ transaction_id: string; payee_id: string; signal: string; from_category: string; to_category: string | null; created_by: string }>(
    `select transaction_id, payee_id, signal, from_category, to_category, created_by from public.category_corrections
     where budget_id = $1 order by at, transaction_id`, [b.budget])

  test('changing a suggested category records a correction once per row; the row stops calling it a suggestion', async () => {
    const b = await freshBudget()
    const shop = await history(b, 'Bookish', [[30, -1500, b.groceries], [31, -1500, b.groceries]])
    await upload(b.account, [{ date: ago(1), amount: -1500, payee_raw: 'BOOKISH' }])
    const [row] = await landed(b.account)
    expect(row).toMatchObject({ category_id: b.groceries, approved: false, ref: { rule: 'history', confidence: 1 } })
    await setCategory(row!.id, b.fun)
    expect(await corrections(b)).toEqual([{ transaction_id: row!.id, payee_id: shop.payee, signal: 'history',
                                            from_category: b.groceries, to_category: b.fun, created_by: `user:${world.users.w}` }])
    expect((await landed(b.account))[0]!.ref).toEqual({ corrected: { signal: 'history', from: b.groceries }, payee_match: 'payee key' })
    expect(await asW(`select rule, confidence from public.v_review where transaction_id = $1 and item = 'unapproved'`, [row!.id]))
      .toEqual([{ rule: null, confidence: null }])
    // a second change moves the correction; back to the suggestion removes it
    await setCategory(row!.id, b.rent)
    expect((await corrections(b)).map((c) => c.to_category)).toEqual([b.rent])
    await setCategory(row!.id, b.groceries)
    expect(await corrections(b)).toEqual([])
    // choosing for a row history could not decide is no correction, and its suggestions go
    await history(b, 'Undecided', [[6, -100, b.fun], [6, -100, b.rent]])
    await upload(b.account, [{ date: ago(4), amount: -100, payee_raw: 'UNDECIDED' }])
    const undecided = (await landed(b.account)).find((r) => r.payee === 'Undecided')!
    expect(undecided.ref).toMatchObject({ suggestions: [{ confidence: 0.5 }, { confidence: 0.5 }] })
    await setCategory(undecided.id, b.fun)
    expect(await corrections(b)).toEqual([])
    expect((await landed(b.account)).find((r) => r.payee === 'Undecided')!.ref).not.toHaveProperty('suggestions')
  })

  test('a corrected row counts three times once approved', async () => {
    const b = await freshBudget()
    await history(b, 'Swayed Shop', [[30, -1500, b.groceries], [31, -1500, b.groceries]])
    await upload(b.account, [{ date: ago(1), amount: -1500, payee_raw: 'SWAYED SHOP' }])
    const [row] = await landed(b.account)
    await setCategory(row!.id, b.fun)
    await approve(row!.id)
    // Groceries 0.79 + 0.79 against Fun 3 × 0.99: Fun at 0.65
    await upload(b.account, [{ date: TODAY, amount: -1500, payee_raw: 'SWAYED SHOP' }])
    expect((await landed(b.account))[1]).toMatchObject({ category_id: b.fun, approved: false,
                                                         ref: { rule: 'history', confidence: 0.65, runner_up: b.groceries } })
  })

  test('after two corrections away from a category it is never the favourite, until a person goes back to it', async () => {
    const b = await freshBudget()
    const shop = await history(b, 'Stubborn Store', Array.from({ length: 10 }, (_, i): [number, number, string] => [i + 3, -800, b.groceries]))
    let cents = 800
    const next = async () => {
      cents += 1  // a new amount each time: the same date, amount and text would be the same CSV row
      await upload(b.account, [{ date: TODAY, amount: -cents, payee_raw: 'STUBBORN STORE' }])
      return (await landed(b.account)).at(-1)!
    }
    const first = await next()
    expect(first).toMatchObject({ category_id: b.groceries, approved: true })
    await setCategory(first.id, b.fun)
    const second = await next()
    expect(second).toMatchObject({ category_id: b.groceries, approved: false })  // 10 against Fun's 3: 0.77
    await setCategory(second.id, b.fun)
    await approve(second.id)
    // Groceries still weighs 10 of 16, but two corrections took rows away from it: Fun alone is offered
    const third = await next()
    expect(third).toMatchObject({ category_id: null, approved: false,
                                  ref: { suggestions: [{ category_id: b.fun, confidence: 0.39 }] } })
    // the second row back to Groceries: one correction away is not enough to exclude it
    await setCategory(second.id, b.groceries)
    const fourth = await next()
    expect(fourth).toMatchObject({ category_id: b.groceries, ref: { rule: 'history' } })
    expect((await pg<{ n: number }>(`select count(*)::int as n from public.category_corrections where payee_id = $1`, [shop.payee]))[0]!.n)
      .toBe(1)
  })

  test('a correction to the category after the two away from it lifts the exclusion', async () => {
    const b = await freshBudget()
    const shop = await history(b, 'Lifted Store', [
      ...Array.from({ length: 10 }, (_, i): [number, number, string] => [i + 3, -800, b.groceries]),
      [13, -800, b.fun], [14, -800, b.fun], [15, -800, b.rent]])
    const correction = (txn: string, from: string, to: string, at: string) => pg(
      `insert into public.category_corrections (budget_id, transaction_id, payee_id, signal, from_category, to_category, at)
       values ($1, $2, $3, 'history', $4, $5, $6)`, [b.budget, txn, shop.payee, from, to, at])
    await correction(shop.ids[10]!, b.groceries, b.fun, '2026-10-01T10:00:00Z')
    await correction(shop.ids[11]!, b.groceries, b.fun, '2026-10-02T10:00:00Z')
    // Groceries weighs most but is out; Fun, three times over, is offered alone (Rent second)
    expect(await suggest(b, shop.payee, -800)).toMatchObject({
      category_id: null, suggestions: [{ category_id: b.fun }, { category_id: b.rent }] })
    await correction(shop.ids[0]!, b.rent, b.groceries, '2026-10-03T10:00:00Z')
    expect(await suggest(b, shop.payee, -800)).toMatchObject({ category_id: b.groceries, runner_up: b.fun })
  })

  test('update_transaction and Claude\'s set_category record corrections; a correction follows its row\'s payee', async () => {
    const b = await freshBudget()
    // Household-style: both people's budgets are separate, so use w's budget for both paths
    await history(b, 'Register Shop', [[30, -1200, b.groceries]])
    await upload(b.account, [
      { date: ago(2), amount: -1200, payee_raw: 'REGISTER SHOP' },
      { date: ago(1), amount: -1200, payee_raw: 'REGISTER SHOP' },
    ])
    const [one, two] = await landed(b.account)
    await asW(`select public.update_transaction($1, $2, $3, $4, -1200, 'Renamed Shop', $5, null, 'cleared', false)`,
      [one!.id, one!.version, b.account, ago(2), b.fun])
    await pg(`update public.profiles set claude_role = 'claude_m1' where user_id = $1`, [world.users.w])
    await asClaude(db, 'claude_m1', (tx) => tx.query(`select public.set_category($1, $2)`, [two!.id, b.rent]))
    const renamed = await payee(b.budget, 'Renamed Shop')
    expect((await corrections(b)).map((c) => [c.transaction_id, c.payee_id, c.from_category, c.to_category, c.created_by]))
      .toEqual([[one!.id, renamed, b.groceries, b.fun, `user:${world.users.w}`],
                [two!.id, two!.payee_id, b.groceries, b.rent, 'claude:claude_m1']])
    // corrections are audited and read by members only
    expect((await pg<{ n: number }>(`select count(*)::int as n from public.audit_log where table_name = 'category_corrections'
                                     and row_key ->> 'id' in (select id::text from public.category_corrections where budget_id = $1)`,
      [b.budget]))[0]!.n).toBeGreaterThanOrEqual(2)
    expect(await as(world.users.s, `select * from public.category_corrections where budget_id = $1`, [b.budget])).toEqual([])
    expect(await failure(as(world.users.w, `insert into public.category_corrections (budget_id, transaction_id, signal, from_category)
                                            values ($1, $2, 'history', $3)`, [b.budget, one!.id, b.fun])))
      .toHaveProperty('message', expect.stringMatching(/permission denied/))
  })
})

describe('the auto-approve switch', () => {
  test('budgets.auto_approve_from_history false: history and the learned default assign but never approve; a rule still does', async () => {
    const b = await freshBudget()
    await pg(`update public.budgets set auto_approve_from_history = false where id = $1`, [b.budget])
    await history(b, 'Switch Grocer', [[10, -2000, b.groceries], [20, -2000, b.groceries], [30, -2000, b.groceries]])
    const learned = await history(b, 'Switch Old', [[500, -2000, b.fun]])
    await pg(`update public.payees set default_category_id = $2, consistent_count = 5 where id = $1`, [learned.payee, b.fun])
    await asW(`select public.add_payee_alias($1, 'SWITCH RULED', 'exact', 'Switch Ruled', $2, true)`, [b.budget, b.rent])
    const res = await upload(b.account, [
      { date: ago(1), amount: -2000, payee_raw: 'SWITCH GROCER' },
      { date: ago(1), amount: -2000, payee_raw: 'SWITCH OLD' },
      { date: ago(1), amount: -2000, payee_raw: 'SWITCH RULED' },
    ])
    expect(res).toMatchObject({ auto_approved: 1, suggested: 1 })
    expect((await landed(b.account)).map((r) => [r.payee, r.category_id, r.approved, r.ref.rule])).toEqual([
      ['Switch Grocer', b.groceries, false, 'history'], ['Switch Old', b.fun, false, 'learned from 5 approvals'],
      ['Switch Ruled', b.rent, true, 'rule "SWITCH RULED"'],
    ])
    await pg(`update public.budgets set auto_approve_from_history = true where id = $1`, [b.budget])
    expect(await asW(`select public.apply_rules($1) as n`, [b.budget])).toEqual([{ n: 2 }])
    expect((await landed(b.account)).map((r) => r.approved)).toEqual([true, true, true])
  })
})

describe('import_rows and apply_rules', () => {
  test('a row no rule categorised takes the suggestion with its reason; a person\'s rule wins; v_review shows both', async () => {
    const b = await freshBudget()
    await history(b, 'Weekly Grocer', [[7, -5000, b.groceries], [14, -5200, b.groceries], [21, -4800, b.groceries], [200, -100, b.fun]])
    await history(b, 'Ruled Grocer', [[7, -5000, b.groceries], [14, -5200, b.groceries], [21, -4800, b.groceries]])
    await asW(`select public.add_payee_alias($1, 'RULED GROCER', 'exact', 'Ruled Grocer', $2, false)`, [b.budget, b.rent])
    await history(b, 'Split Mind', [[5, -700, b.fun], [5, -700, b.rent]])
    const res = await upload(b.account, [
      { date: TODAY, amount: -5100, payee_raw: 'WEEKLY GROCER' },
      { date: TODAY, amount: -5100, payee_raw: 'RULED GROCER' },
      { date: ago(5), amount: -690, payee_raw: 'SPLIT MIND' },
      { date: TODAY, amount: -700, payee_raw: 'NEVER SEEN' },
    ])
    expect(res).toMatchObject({ new: 4, auto_approved: 1, suggested: 1 })
    const rows = await landed(b.account)
    expect(rows.map((r) => [r.payee, r.category_id, r.approved])).toEqual([
      ['Split Mind', null, false], ['Weekly Grocer', b.groceries, true], ['Ruled Grocer', b.rent, false], ['Never Seen', null, false],
    ])
    expect(rows[1]!.ref).toMatchObject({ rule: 'history', confidence: 0.93, runner_up: b.fun, auto_approved: expect.any(String) })
    const review = await asW<{ payee_name: string; rule: string | null; confidence: string | null; suggestions: unknown }>(
      `select payee_name, rule, confidence, suggestions from public.v_review
       where budget_id = $1 and item = 'unapproved' order by payee_name`, [b.budget])
    expect(review).toEqual([
      { payee_name: 'Never Seen', rule: null, confidence: null, suggestions: null },
      { payee_name: 'Ruled Grocer', rule: 'rule "RULED GROCER"', confidence: null, suggestions: null },
      { payee_name: 'Split Mind', rule: null, confidence: null, suggestions: [
        { category_id: expect.any(String), confidence: 0.5 }, { category_id: expect.any(String), confidence: 0.5 }] },
    ])
    // the app's Review query, by its column list, still reads the list
    const COLUMNS = 'item, transaction_id, line_id, ref_id, date, account_id, account_name, payee_name, bank_payee_raw, ' +
      'amount, amount_budget, detail, category_id, category_name, approved, version, on_budget, transfer_id, rule'
    expect((await asW(`select ${COLUMNS} from public.v_review where budget_id = $1`, [b.budget])).length).toBeGreaterThan(0)
  })

  test('apply_rules gives a waiting row the suggestion once history exists; a rule over a suggestion drops its confidence', async () => {
    const b = await freshBudget()
    await upload(b.account, [{ date: ago(2), amount: -900, payee_raw: 'LATE LEARNER' }, { date: ago(1), amount: -900, payee_raw: 'LATE LEARNER' }])
    const [first, second] = await landed(b.account)
    expect(second!.category_id).toBeNull()
    await asW(`select public.set_category($1, $2)`, [first!.id, b.fun])
    await asW(`select public.approve(array[$1]::uuid[])`, [first!.id])
    expect(await asW(`select public.apply_rules($1) as n`, [b.budget])).toEqual([{ n: 1 }])
    expect((await landed(b.account))[1]).toMatchObject({ category_id: b.fun, approved: false, ref: { rule: 'history', confidence: 1 } })
    await asW(`select public.add_payee_alias($1, 'LATE LEARNER', 'exact', 'Late Learner', $2, false)`, [b.budget, b.rent])
    expect(await asW(`select public.apply_rules($1) as n`, [b.budget])).toEqual([{ n: 1 }])
    const ref = (await landed(b.account))[1]!.ref
    expect(ref).toMatchObject({ rule: 'rule "LATE LEARNER"' })
    expect(ref).not.toHaveProperty('confidence')
  })

  test('a payee whose history is over 12 months old falls back to its learned default', async () => {
    const b = await freshBudget()
    const old = await history(b, 'Yearly Thing', [[400, -3000, b.fun]])
    await pg(`update public.payees set default_category_id = $2, consistent_count = 1 where id = $1`, [old.payee, b.fun])
    await upload(b.account, [{ date: TODAY, amount: -3000, payee_raw: 'YEARLY THING', merchant_category_code: '5411' }])
    expect((await landed(b.account))[0]).toMatchObject({ category_id: b.fun, ref: { rule: 'learned from 1 approval' } })
  })
})

describe('suggest_for_backlog', () => {
  const backlog = (budget: string, user = world.users.w) =>
    as<{ r: Record<string, number> }>(user, `select public.suggest_for_backlog($1) as r`, [budget]).then((r) => r[0]!.r)

  test('the waiting rows take what an import would give them now; categorised and approved rows stay as they are', async () => {
    const b = await freshBudget()
    // rows imported before any history: nothing suggested for them then
    await upload(b.account, [
      { date: ago(6), amount: -2000, payee_raw: 'BACKLOG GROCER' },
      { date: ago(5), amount: 2599, payee_raw: 'BACKLOG RETURNS' },
      { date: ago(4), amount: -1000, payee_raw: 'BACKLOG MIXED' },
      { date: ago(3), amount: -1500, payee_raw: 'BACKLOG BISTRO', merchant_category_code: '5812' },
      { date: ago(2), amount: -4000, payee_raw: 'BACKLOG KEPT' },
      { date: ago(1), amount: -4000, payee_raw: 'BACKLOG NOBODY' },
    ])
    // as the rows imported before this round are: no category, no reason
    await pg(`update public.transactions set category_id = null, source_ref = source_ref - 'rule' - 'confidence'
              where account_id = $1`, [b.account])
    const before = await landed(b.account)
    expect(before.every((r) => r.category_id === null && !r.approved)).toBe(true)
    await history(b, 'Backlog Grocer', [[10, -2000, b.groceries], [20, -2000, b.groceries], [30, -2000, b.groceries]])
    await history(b, 'Backlog Returns', [[15, -2599, b.fun]])
    await history(b, 'Backlog Mixed', [[4, -1000, b.fun], [4, -1000, b.rent]])
    await history(b, 'Backlog Kept', [[30, -4000, b.groceries]])
    // a row the person already categorised, and one approved uncategorised: never touched
    const kept = before.find((r) => r.payee === 'Backlog Kept')!
    await asW(`select public.set_category($1, $2)`, [kept.id, b.rent])
    const nobody = before.find((r) => r.payee === 'Backlog Nobody')!
    await asW(`select public.approve(array[$1]::uuid[])`, [nobody.id])

    expect(await backlog(b.budget)).toEqual({
      budget_id: b.budget, rows: 4, refund: 1, amount_band: 0, history: 1, learned_default: 0, mcc: 1, approved: 1,
      suggestions: 1, none: 0 })
    expect((await landed(b.account)).map((r) => [r.payee, r.category_id, r.approved, r.ref.rule ?? null])).toEqual([
      ['Backlog Grocer', b.groceries, true, 'history'], ['Backlog Returns', b.fun, false, 'refund'],
      ['Backlog Mixed', null, false, null], ['Backlog Bistro', b.eating, false, 'mcc'],
      ['Backlog Kept', b.rent, false, null], ['Backlog Nobody', null, true, null],
    ])
    expect((await landed(b.account))[2]!.ref).toMatchObject({ suggestions: [{ confidence: 0.5 }, { confidence: 0.5 }] })
    // a second run finds the same and changes nothing
    expect(await backlog(b.budget)).toMatchObject({ rows: 1, suggestions: 1, none: 0, mcc: 0, history: 0 })
  })

  test('members from the app, or the database owner as postgres; never Claude, the service role or another person; audited', async () => {
    const b = await freshBudget()
    await upload(b.account, [{ date: ago(1), amount: -700, payee_raw: 'AUDITED SHOP' }])
    await history(b, 'Audited Shop', [[10, -700, b.fun]])
    expect(await failure(backlog(b.budget, world.users.s))).toHaveProperty('message', expect.stringMatching(/not a member/))
    expect(await failure(asClaude(db, 'claude_m1', (tx) => tx.query(`select public.suggest_for_backlog($1)`, [b.budget]))))
      .toHaveProperty('message', expect.stringMatching(/permission denied/))
    expect(await failure(asService(db, (tx) => tx.query(`select public.suggest_for_backlog($1)`, [b.budget]))))
      .toHaveProperty('message', expect.stringMatching(/permission denied|database owner/))
    expect(await failure(asUser(db, world.users.w, (tx) => tx.query(`select public.suggest_for_backlog(gen_random_uuid())`))))
      .toHaveProperty('message', expect.stringMatching(/not a member/))
    expect((await pg<{ r: Record<string, number> }>(`select public.suggest_for_backlog($1) as r`, [b.budget]))[0]!.r)
      .toMatchObject({ rows: 1, history: 1 })
    const [row] = await landed(b.account)
    expect(await pg(`select actor, new ->> 'category_id' as category from public.audit_log
                     where table_name = 'transactions' and row_key ->> 'id' = $1 and action = 'update' and new ? 'category_id'`,
      [row!.id]))
      .toEqual([{ actor: 'db:postgres', category: b.fun }])
  })
})

describe('renames re-point the learned payee keys', () => {
  const CP = 'abcdefabcdef0123'
  const keys = (budget: string) => pg<{ kind: string; key: string; payee: string; source: string }>(
    `select k.kind, k.key, p.name as payee, k.source from public.payee_keys k join public.payees p on p.id = k.payee_id
     where k.budget_id = $1 order by k.kind, k.key`, [budget])

  test('set_payee moves the row\'s counterparty key to the new payee; the bank\'s next row from it lands there', async () => {
    const b = await freshBudget()
    await upload(b.account, [{ date: ago(3), amount: -5000, payee_raw: 'QX TRADING 4711', counterparty_key: CP }])
    const [row] = await landed(b.account)
    expect(row!.payee).toBe('QX Trading')
    expect(await keys(b.budget)).toEqual([{ kind: 'counterparty', key: CP, payee: 'QX Trading', source: 'bank' }])
    await asW(`select public.set_payee($1, 'Quentin the Landlord')`, [row!.id])
    expect(await keys(b.budget)).toEqual([{ kind: 'counterparty', key: CP, payee: 'Quentin the Landlord', source: 'rename' }])
    await upload(b.account, [{ date: ago(2), amount: -5000, payee_raw: 'QX TRADING REF 99', counterparty_key: CP }])
    expect((await landed(b.account))[1]).toMatchObject({ payee: 'Quentin the Landlord', ref: { payee_match: 'counterparty' } })
  })

  test('a learned name key moves too; update_transaction does the same; another payee\'s keys and own keys stay', async () => {
    const b = await freshBudget()
    const wrong = await payee(b.budget, 'Wrong Guess')
    const text = 'SQ *GREEN BEAN 2231'
    const [{ key }] = await pg<{ key: string }>(`select private.payee_key($1, 'csv') as key`, [text])
    await pg(`insert into public.payee_keys (budget_id, kind, key, payee_id, source) values ($1, 'name', $2, $3, 'match'),
              ($1, 'name', 'SOMETHING ELSE', $3, 'import')`, [b.budget, key, wrong])
    await upload(b.account, [{ date: ago(3), amount: -350, payee_raw: text }])
    const [row] = await landed(b.account)
    expect(row).toMatchObject({ payee: 'Wrong Guess', ref: { payee_match: 'name key' } })
    await asW(`select public.update_transaction($1, $2, $3, $4, -350, 'Green Bean Cafe', null, null, 'cleared', false)`,
      [row!.id, row!.version, b.account, ago(3)])
    expect(await keys(b.budget)).toEqual([
      { kind: 'name', key: 'SOMETHING ELSE', payee: 'Wrong Guess', source: 'import' },
      { kind: 'name', key, payee: 'Green Bean Cafe', source: 'rename' },
    ])
    await upload(b.account, [{ date: ago(1), amount: -420, payee_raw: 'SQ *GREEN BEAN 2231' }])
    expect((await landed(b.account)).map((r) => r.payee)).toEqual(['Green Bean Cafe', 'Green Bean Cafe'])
  })
})
