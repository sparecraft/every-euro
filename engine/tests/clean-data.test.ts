// Clean data (M4; docs/bank-sync.md §5–§7, §12 "As built (M4)"; data-model.md §4): the
// auto-approval mark from imports and apply_rules(), delete_payee_alias(), clear_review_flag()
// on an ambiguous transfer, rules_health() and fx_transfer_candidates(); each checked for
// membership, the audit log and what Claude may call. Every row here is invented.
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { asClaude, asUser, freshDb } from './harness'
import { seedWorld, type BudgetIds, type World } from './seed'

let db: PGlite
let world: World
let W: BudgetIds
let H: BudgetIds
let today: string
beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
  ;({ W, H } = world.budgets)
  // the mark and rules_health() follow the clock, so the rows are dated from today in Dublin
  today = (await db.query<{ d: string }>(`select ((now() at time zone 'Europe/Dublin')::date)::text as d`)).rows[0]!.d
})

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
const daysAgo = (n: number) => {
  const d = new Date(`${today}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() - n)
  return d.toISOString().slice(0, 10)
}

/** A budget of its own for w (so the counts start at zero), with Inflow and two categories. */
async function freshBudget(name: string) {
  const [{ id: budget }] = await pg<{ id: string }>(`insert into public.budgets (name) values ($1) returning id`, [name])
  await pg(`insert into public.budget_members (budget_id, user_id) values ($1, $2)`, [budget, world.users.w])
  const cat = async (n: string, inflow = false) => (await pg<{ id: string }>(
    `insert into public.categories (budget_id, name, is_inflow) values ($1, $2, $3) returning id`, [budget, n, inflow]))[0]!.id
  return { budget, inflow: await cat('Inflow: Ready to Assign', true), groceries: await cat('Groceries'), fun: await cat('Fun') }
}

let nAccount = 0
async function account(budget: string, currency: string | null = null) {
  nAccount += 1
  const [{ id }] = await asW<{ id: string }>(
    `select public.open_account($1, $2, 'checking', true, $3, 0, $4) as id`,
    [budget, `Clean ${nAccount}`, currency ? daysAgo(20) : daysAgo(200), currency])
  return id
}

async function upload(accountId: string, rows: { date: string; amount: number; payee_raw: string; status?: string }[]) {
  const spec = { account_id: accountId, file_name: 'clean.csv', today, rows: rows.map((r, i) => ({ line: i + 2, ...r })) }
  return (await asW<{ r: Record<string, number> }>(`select public.import_rows(gen_random_uuid(), $1::jsonb, true) as r`,
    [JSON.stringify(spec)]))[0]!.r
}

const rowsOf = (accountId: string) => pg<{ id: string; payee: string; approved: boolean; auto: string | null; rule: string | null }>(
  `select t.id, p.name as payee, t.approved, t.source_ref ->> 'auto_approved' as auto, t.source_ref ->> 'rule' as rule
   from public.transactions t left join public.payees p on p.id = t.payee_id
   where t.account_id = $1 and t.kind = 'normal' and t.deleted_at is null order by t.date, t.bank_payee_raw`, [accountId])

interface Health {
  budget_id: string
  month: string
  auto_approved: number
  imported: number
  needs_human: number
  unapproved: number
  uncategorised: number
  needs_review: number
  pending_stale: number
  payees_without_default: { payee_id: string; name: string; rows: number; last_date: string }[]
}
const health = async (budget: string, user = world.users.w) =>
  (await as<{ h: Health }>(user, `select public.rules_health($1) as h`, [budget]))[0]!.h

describe('the auto-approval mark', () => {
  test('an import a rule approves is marked with the date; a suggestion is not; apply_rules marks what it approves', async () => {
    const b = await freshBudget('Clean A')
    const acct = await account(b.budget)
    await asW(`select public.add_payee_alias($1, 'NETFLIX.COM', 'exact', 'Netflix', $2, true)`, [b.budget, b.fun])
    await asW(`select public.add_payee_alias($1, 'TESCO', 'prefix', 'Tesco', $2, false)`, [b.budget, b.groceries])
    const r = await upload(acct, [
      { date: daysAgo(3), amount: -1199, payee_raw: 'NETFLIX.COM' },
      { date: daysAgo(2), amount: -4520, payee_raw: 'TESCO STORES 3456' },
    ])
    expect(r).toMatchObject({ new: 2, auto_approved: 1 })
    expect(await rowsOf(acct)).toEqual([
      { id: expect.any(String), payee: 'Netflix', approved: true, auto: today, rule: 'rule "NETFLIX.COM"' },
      { id: expect.any(String), payee: 'Tesco', approved: false, auto: null, rule: 'rule "TESCO"' },
    ])

    // a run that changes nothing counts no hit (the import counted one)
    const hits = () => pg<{ hits: number }>(`select hits from public.payee_aliases where budget_id = $1 and pattern = 'TESCO'`,
      [b.budget])
    expect(await asW(`select public.apply_rules($1) as n`, [b.budget])).toEqual([{ n: 0 }])
    expect(await hits()).toEqual([{ hits: 1 }])
    // the rule now approves Tesco too: apply_rules approves the waiting row, marks it and counts the hit
    await asW(`select public.add_payee_alias($1, 'TESCO', 'prefix', 'Tesco', $2, true)`, [b.budget, b.groceries])
    expect(await asW(`select public.apply_rules($1) as n`, [b.budget])).toEqual([{ n: 1 }])
    expect((await rowsOf(acct))[1]).toMatchObject({ approved: true, auto: today })
    expect(await hits()).toEqual([{ hits: 2 }])

    // a person's approval leaves no mark
    const acct2 = await account(b.budget)
    await upload(acct2, [{ date: daysAgo(1), amount: -800, payee_raw: 'CORNER SHOP' }])
    const [row] = await rowsOf(acct2)
    await asW(`select public.approve(array[$1]::uuid[])`, [row!.id])
    expect((await rowsOf(acct2))[0]).toMatchObject({ approved: true, auto: null })
  })

  test('rows that are not imports are never marked', async () => {
    const b = await freshBudget('Clean B')
    const acct = await account(b.budget)
    await asW(`select public.add_transaction($1, $2, -500, 'Cafe', $3, null, 'cleared', true)`, [acct, daysAgo(1), b.fun])
    expect(await pg(`select source_ref from public.transactions where account_id = $1 and kind = 'normal'`, [acct]))
      .toEqual([{ source_ref: null }])
  })
})

describe('delete_payee_alias()', () => {
  test('a member deletes a rule of the budget; the audit log keeps who and what', async () => {
    const [{ id }] = await asW<{ id: string }>(
      `select public.add_payee_alias($1, 'GYM PLUS', 'exact', 'Gym Plus', $2, false) as id`, [W.budget, W.fun])
    expect(await asW(`select public.delete_payee_alias($1) as n`, [id])).toEqual([{ n: 1 }])
    expect(await pg(`select count(*)::int as n from public.payee_aliases where id = $1`, [id])).toEqual([{ n: 0 }])
    const audit = await asW<{ actor: string; action: string; pattern: string }>(
      `select actor, action, old ->> 'pattern' as pattern from public.v_audit
       where table_name = 'payee_aliases' and row_key ->> 'id' = $1 and action = 'delete'`, [id])
    expect(audit).toEqual([{ actor: `user:${world.users.w}`, action: 'delete', pattern: 'GYM PLUS' }])
  })

  test('Household members may delete Household rules; nobody else, and never Claude', async () => {
    const [{ id }] = await as<{ id: string }>(world.users.s,
      `select public.add_payee_alias($1, 'ESB', 'prefix', 'ESB', null, false) as id`, [H.budget])
    const [{ id: mine }] = await asW<{ id: string }>(
      `select public.add_payee_alias($1, 'BOOKSHOP', 'exact', 'Bookshop', null, false) as id`, [W.budget])
    // Bob is not a member of W: the rule is "not found", as a missing one
    expect(await failure(as(world.users.s, `select public.delete_payee_alias($1)`, [mine])))
      .toMatchObject({ code: 'P0002' })
    expect(await failure(as(world.users.x, `select public.delete_payee_alias($1)`, [id]))).toMatchObject({ code: 'P0002' })
    expect(await failure(asW(`select public.delete_payee_alias($1)`, ['00000000-0000-0000-0000-000000000000'])))
      .toMatchObject({ code: 'P0002' })
    // a JWT that names no user is nobody
    expect(await failure(asUser(db, world.users.w, (tx) => tx.query(`select public.delete_payee_alias($1)`, [id]), { sub: undefined })))
      .toMatchObject({ code: '42501' })
    expect(await failure(asClaude(db, 'claude_m1', (tx) => tx.query(`select public.delete_payee_alias($1)`, [id]))))
      .toHaveProperty('message', expect.stringMatching(/permission denied/))
    expect(await asW(`select public.delete_payee_alias($1) as n`, [id])).toEqual([{ n: 1 }])
    expect(await pg(`select count(*)::int as n from public.payee_aliases where id in ($1, $2)`, [id, mine])).toEqual([{ n: 1 }])
  })
})

describe('clear_review_flag()', () => {
  test('"Not a transfer" on an ambiguous import clears the flag and nothing else', async () => {
    const b = await freshBudget('Clean C')
    const [out, toB, toC] = [await account(b.budget), await account(b.budget), await account(b.budget)]
    await upload(toB, [{ date: daysAgo(4), amount: 5000, payee_raw: 'FROM CURRENT' }])
    await upload(toC, [{ date: daysAgo(3), amount: 5000, payee_raw: 'LODGEMENT' }])
    expect(await upload(out, [{ date: daysAgo(4), amount: -5000, payee_raw: 'TO SAVINGS' }])).toMatchObject({ ambiguous: 1 })
    const [row] = await pg<{ id: string; version: number }>(
      `select id, version from public.transactions where account_id = $1 and needs_review = 'transfer_ambiguous'`, [out])
    const candidates = await asW<{ account_id: string; amount: number }>(
      `select account_id, amount::int from public.transfer_candidates($1)`, [row!.id])
    expect(candidates.map((c) => c.account_id).sort()).toEqual([toB, toC].sort())

    expect(await asW(`select public.clear_review_flag($1, 'transfer_ambiguous') as n`, [row!.id])).toEqual([{ n: 1 }])
    expect(await pg(`select needs_review, approved, transfer_id, version from public.transactions where id = $1`, [row!.id]))
      .toEqual([{ needs_review: null, approved: false, transfer_id: null, version: row!.version + 1 }])
    // still on the list to approve and categorise, no longer as a possible transfer
    expect((await asW<{ item: string }>(`select item from public.v_review where transaction_id = $1 order by item`, [row!.id]))
      .map((r) => r.item)).toEqual(['unapproved', 'uncategorised'])
    // the second tap (or the other phone) finds it clear
    expect(await asW(`select public.clear_review_flag($1, 'transfer_ambiguous') as n`, [row!.id])).toEqual([{ n: 0 }])
    const audit = await asW<{ actor: string; old: unknown; new: unknown }>(
      `select actor, old -> 'needs_review' as old, new -> 'needs_review' as new from public.v_audit
       where table_name = 'transactions' and row_key ->> 'id' = $1 and action = 'update'
         and new -> 'needs_review' = 'null'::jsonb`, [row!.id])
    expect(audit).toEqual([{ actor: `user:${world.users.w}`, old: 'transfer_ambiguous', new: null }])
  })

  test('the flag must be the one read; possible duplicates and unknown flags are refused; members only, never Claude', async () => {
    await pg(`update public.transactions set needs_review = 'bank_reverted' where id = $1`, [W.plain])
    expect(await failure(asW(`select public.clear_review_flag($1, 'transfer_ambiguous')`, [W.plain])))
      .toMatchObject({ code: 'EE409' })
    expect(await failure(asW(`select public.clear_review_flag($1, 'possible_duplicate')`, [W.plain])))
      .toMatchObject({ code: '22023', message: expect.stringMatching(/resolve_possible_duplicate/) })
    expect(await failure(asW(`select public.clear_review_flag($1, 'whatever')`, [W.plain]))).toMatchObject({ code: '22023' })
    expect(await failure(asW(`select public.clear_review_flag($1, null)`, [W.plain]))).toMatchObject({ code: '22004' })
    expect(await failure(as(world.users.s, `select public.clear_review_flag($1, 'bank_reverted')`, [W.plain])))
      .toMatchObject({ code: 'P0002' })
    expect(await failure(asClaude(db, 'claude_m1', (tx) =>
      tx.query(`select public.clear_review_flag($1, 'bank_reverted')`, [W.plain]))))
      .toHaveProperty('message', expect.stringMatching(/permission denied/))
    expect(await asW(`select public.clear_review_flag($1, 'bank_reverted') as n`, [W.plain])).toEqual([{ n: 1 }])
    expect(await pg(`select needs_review, approved from public.transactions where id = $1`, [W.plain]))
      .toEqual([{ needs_review: null, approved: false }])
  })
})

describe('rules_health()', () => {
  test('this month\'s auto-approved and imported rows, what needs a person, and the payees rules miss', async () => {
    const b = await freshBudget('Clean D')
    const acct = await account(b.budget)
    expect(await health(b.budget)).toEqual({
      budget_id: b.budget, month: `${today.slice(0, 7)}-01`, auto_approved: 0, imported: 0, needs_human: 0, unapproved: 0,
      uncategorised: 0, needs_review: 0, pending_stale: 0, payees_without_default: [],
      suggested: { refund: 0, amount_band: 0, history: 0, mcc: 0, approved: 0, candidates: 0, corrected: 0 },
    })

    await asW(`select public.add_payee_alias($1, 'SPOTIFY', 'exact', 'Spotify', $2, true)`, [b.budget, b.fun])
    // a rule naming the payee without a category leaves the payee to the list
    await asW(`select public.add_payee_alias($1, 'AMZN', 'prefix', 'Amazon', null, false)`, [b.budget])
    await upload(acct, [
      { date: daysAgo(9), amount: -999, payee_raw: 'SPOTIFY' },
      { date: daysAgo(8), amount: -2500, payee_raw: 'AMZN MKTP 1' },
      { date: daysAgo(7), amount: -1500, payee_raw: 'AMZN MKTP 2' },
      { date: daysAgo(6), amount: -3100, payee_raw: 'AMZN MKTP 3' },
      { date: daysAgo(5), amount: -700, payee_raw: 'CENTRA' },
      { date: daysAgo(4), amount: -650, payee_raw: 'CENTRA' },
      { date: daysAgo(3), amount: -4200, payee_raw: 'DUNNES STORES' },
      { date: daysAgo(2), amount: -380, payee_raw: 'BUS EIREANN' },
      { date: daysAgo(1), amount: -1200, payee_raw: 'CINEMA' },
      { date: daysAgo(1), amount: -900, payee_raw: 'PHARMACY' },
      // older than 90 days: not in the payee list, still on the review list
      { date: daysAgo(120), amount: -100, payee_raw: 'OLD SHOP' },
    ])
    // Dunnes learns Groceries from an approval, so it has a default and leaves the payee list
    const [dunnes] = await pg<{ id: string }>(
      `select t.id from public.transactions t where t.account_id = $1 and t.bank_payee_raw = 'DUNNES STORES'`, [acct])
    await asW(`select public.set_category($1, $2)`, [dunnes!.id, b.groceries])
    await asW(`select public.approve(array[$1]::uuid[])`, [dunnes!.id])

    const h = await health(b.budget)
    expect(h).toMatchObject({ auto_approved: 1, imported: 11, needs_human: 9, unapproved: 9, uncategorised: 9, needs_review: 0 })
    expect(h.payees_without_default.map((p) => [p.name, p.rows])).toEqual([
      ['Amazon', 3], ['Centra', 2], ['Cinema', 1], ['Pharmacy', 1], ['Bus Eireann', 1],
    ])
    expect(h.payees_without_default[0]).toEqual({ payee_id: expect.any(String), name: 'Amazon', rows: 3, last_date: daysAgo(6) })

    // a rule with a category takes Amazon off the list
    await asW(`select public.add_payee_alias($1, 'AMZN', 'prefix', 'Amazon', $2, false)`, [b.budget, b.fun])
    expect((await health(b.budget)).payees_without_default.map((p) => p.name))
      .toEqual(['Centra', 'Cinema', 'Pharmacy', 'Bus Eireann'])
  })

  test('another month counts nothing auto-approved; members and their Claude only', async () => {
    const b = await freshBudget('Clean E')
    const acct = await account(b.budget)
    await asW(`select public.add_payee_alias($1, 'GYM', 'exact', 'Gym', $2, true)`, [b.budget, b.fun])
    await upload(acct, [{ date: daysAgo(1), amount: -3000, payee_raw: 'GYM' }])
    expect((await health(b.budget)).auto_approved).toBe(1)
    const lastYear = `${Number(today.slice(0, 4)) - 1}${today.slice(4)}`
    expect((await as<{ h: Health }>(world.users.w, `select public.rules_health($1, $2) as h`, [b.budget, lastYear]))[0]!.h)
      .toMatchObject({ month: `${lastYear.slice(0, 7)}-01`, auto_approved: 0, imported: 0, payees_without_default: [] })

    expect(await failure(health(b.budget, world.users.s))).toHaveProperty('message', expect.stringMatching(/not a member/))
    const viaClaude = await asClaude(db, 'claude_m1', async (tx) =>
      (await tx.query<{ n: number }>(`select (public.rules_health($1) ->> 'auto_approved')::int as n`, [b.budget])).rows)
    expect(viaClaude).toEqual([{ n: 1 }])
    expect(await failure(asClaude(db, 'claude_m2', (tx) => tx.query(`select public.rules_health($1)`, [b.budget]))))
      .toHaveProperty('message', expect.stringMatching(/not a member/))
  })
})

describe('fx_transfer_candidates()', () => {
  test('the other side in another currency, the opposite way, within three days; linked, priced from the EUR side', async () => {
    await pg(`insert into public.fx_rates (currency, date, rate_micro) values ('USD', $1, 1080000) on conflict do nothing`,
      [daysAgo(30)])
    const b = await freshBudget('Clean F')
    const [eur, eur2, usd] = [await account(b.budget), await account(b.budget), await account(b.budget, 'USD')]
    await upload(eur, [{ date: daysAgo(2), amount: -100000, payee_raw: 'REVOLUT FX USD' }])
    await upload(eur2, [{ date: daysAgo(2), amount: 108000, payee_raw: 'SAME CURRENCY IN' }])
    await upload(usd, [
      { date: daysAgo(2), amount: 108000, payee_raw: 'EXCHANGED FROM EUR' },
      { date: daysAgo(1), amount: 107000, payee_raw: 'ANOTHER IN' },
      { date: daysAgo(2), amount: -5000, payee_raw: 'USD OUT' },
      { date: daysAgo(9), amount: 108000, payee_raw: 'TOO EARLY' },
      { date: daysAgo(2), amount: 108000, payee_raw: 'STILL PENDING', status: 'pending' },
    ])
    const id = async (acct: string, raw: string) => (await pg<{ id: string }>(
      `select id from public.transactions where account_id = $1 and bank_payee_raw = $2`, [acct, raw]))[0]!.id
    const out = await id(eur, 'REVOLUT FX USD')
    const picks = await asW<{ id: string; currency: string; amount: number; account_id: string }>(
      `select id, currency, amount::int, account_id from public.fx_transfer_candidates($1)`, [out])
    // the closest in euro first: 1,080.00 USD is 1,000.00 at 1.08
    expect(picks).toEqual([
      { id: await id(usd, 'EXCHANGED FROM EUR'), currency: 'USD', amount: 108000, account_id: usd },
      { id: await id(usd, 'ANOTHER IN'), currency: 'USD', amount: 107000, account_id: usd },
    ])
    // the euro inflow is not the opposite amount, so transfer_candidates() has nothing either
    expect(await asW(`select id from public.transfer_candidates($1)`, [out])).toEqual([])

    await asW(`select public.link_transfer($1, $2)`, [out, picks[0]!.id])
    expect(await pg(`select amount::int, amount_budget::int, category_id from public.transactions where id in ($1, $2) order by amount`,
      [out, picks[0]!.id])).toEqual([
      { amount: -100000, amount_budget: -100000, category_id: null },
      { amount: 108000, amount_budget: 100000, category_id: null },
    ])
    // a row in a transfer has no partner to pick any more
    expect(await asW(`select id from public.fx_transfer_candidates($1)`, [out])).toEqual([])

    expect(await failure(as(world.users.s, `select * from public.fx_transfer_candidates($1)`, [out])))
      .toMatchObject({ code: 'P0002' })
    // Claude may look (the other USD inflow has no euro outflow left to pair with)
    const another = await id(usd, 'ANOTHER IN')
    const viaClaude = await asClaude(db, 'claude_m1', async (tx) =>
      (await tx.query<{ n: number }>(`select count(*)::int as n from public.fx_transfer_candidates($1)`, [another])).rows)
    expect(viaClaude).toEqual([{ n: 0 }])
  })
})

