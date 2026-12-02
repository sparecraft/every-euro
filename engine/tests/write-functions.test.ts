// The write functions of data-model.md §4: who may call each, the membership checks, and
// what each writes (rules §5 transfers, §6 splits, §12 currencies; decision 10 versions).
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { asAnon, asClaude, asUser, freshDb } from './harness'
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

const asW = <T>(sql: string, params: unknown[] = []) =>
  asUser(db, world.users.w, async (tx) => (await tx.query<T>(sql, params)).rows)
const asClaudeW = <T>(sql: string, params: unknown[] = []) =>
  asClaude(db, 'claude_m1', async (tx) => (await tx.query<T>(sql, params)).rows)
const pg = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows

async function newRow(account: string, date: string, amount: number, category: string | null = null) {
  const [r] = await pg<{ id: string }>(
    `insert into public.transactions (budget_id, account_id, date, amount, category_id) values ($1, $2, $3, $4, $5) returning id`,
    [W.budget, account, date, amount, category])
  return r.id
}
const txn = async (id: string) => (await pg<Record<string, unknown>>(
  `select account_id, date::text, amount::text, amount_budget::text, category_id, transfer_id, memo, is_split, approved,
          payee_id, deleted_at is not null as deleted, amount_budget_overridden
   from public.transactions where id = $1`, [id]))[0]

describe('every writer', () => {
  test('refuses a caller without a user, and anon cannot call one at all', async () => {
    await expect(asUser(db, '', (tx) => tx.query(`select public.set_memo($1, 'x')`, [W.plain])))
      .rejects.toThrow(/signed-in user is required/)
    await expect(asAnon(db, (tx) => tx.query(`select public.set_memo($1, 'x')`, [W.plain]))).rejects.toThrow(/permission denied/)
  })

  test('refuses rows of a budget the caller is not a member of', async () => {
    for (const [sql, params] of [
      [`select public.set_category($1, $2)`, [S.plain, S.fun]],
      [`select public.set_payee($1, 'X')`, [S.plain]],
      [`select public.set_memo($1, 'x')`, [S.plain]],
      [`select public.approve(array[$1::uuid])`, [S.plain]],
      [`select public.add_payee_alias($1, 'X', 'exact', 'X', null, false)`, [S.budget]],
      [`select public.link_transfer($1, $2)`, [S.plain, S.start]],
      [`select public.unlink_transfer($1)`, [S.transfer]],
      [`select public.assign($1, '2026-11-01', 100, null)`, [S.fun]],
      [`select public.save_split($1, '[]')`, [S.plain]],
      [`select public.save_transfer($1, null, '2026-10-10', $2, $3, 100)`, [S.budget, S.current, S.savings]],
    ] as const) {
      await expect(asW(sql, [...params]), sql).rejects.toThrow(/not a member|every id must be|in your budgets/)
    }
  })

  test('another budget\'s row is reported exactly like a missing one', async () => {
    const message = async (sql: string, id: string) => {
      try {
        await asW(sql, [id])
      } catch (e) {
        return (e as Error).message.replace(id, '<id>')
      }
      throw new Error(`${sql} succeeded`)
    }
    const missing = '00000000-0000-4000-8000-000000000000'
    for (const [sql, theirs] of [
      [`select public.set_category($1, null)`, S.plain],
      [`select public.set_memo($1, 'x')`, S.plain],
      [`select public.unlink_transfer($1)`, S.transfer],
      [`select public.assign($1, '2026-11-01', 100, null)`, S.fun],
    ] as const) {
      expect(await message(sql, theirs), sql).toBe(await message(sql, missing))
    }
  })

  test('apply_rules() and import_rows() check membership (their behaviour: import.test.ts)', async () => {
    await expect(asW(`select public.apply_rules($1)`, [S.budget])).rejects.toThrow(/not a member/)
    await expect(asW(`select public.import_rows(gen_random_uuid(), $1::jsonb, false)`,
      [JSON.stringify({ account_id: S.current, rows: [] })])).rejects.toThrow(/no account .* in your budgets/)
    expect(await asW(`select public.apply_rules($1) as n`, [W.budget])).toEqual([{ n: 0 }])
  })
})

describe('Claude\'s writers', () => {
  test('set_category on a row and on a split line; null clears', async () => {
    const id = await newRow(W.current, '2026-10-12', -500)
    await asClaudeW(`select public.set_category($1, $2)`, [id, W.fun])
    expect((await txn(id)).category_id).toBe(W.fun)
    await asW(`select public.set_category($1, null)`, [id])
    expect((await txn(id)).category_id).toBe(null)
    await asW(`select public.set_category($1, $2)`, [W.lineNone, W.rent])
    expect((await pg<{ category_id: string }>(`select category_id from public.transaction_lines where id = $1`, [W.lineNone]))[0])
      .toEqual({ category_id: W.rent })
  })

  test('set_category on a split line follows its transfer partner: allowed off-budget, refused on-budget', async () => {
    const id = await newRow(W.current, '2026-10-12', -1000)
    await asW(`select public.save_split($1, $2::jsonb)`, [id, JSON.stringify([
      { amount: -400, transfer_account_id: W.brokerage }, { amount: -600, transfer_account_id: W.savings },
    ])])
    const lines = await pg<{ id: string }>(
      `select id from public.transaction_lines where transaction_id = $1 order by sort_order`, [id])
    await asClaudeW(`select public.set_category($1, $2)`, [lines[0].id, W.fun])
    await expect(asW(`select public.set_category($1, $2)`, [lines[1].id, W.fun])).rejects.toThrow(/has no category/)
  })

  test('set_category refuses off-budget rows, split parents, on-budget transfers and foreign categories', async () => {
    const off = await newRow(W.brokerage, '2026-10-12', 500)
    await expect(asW(`select public.set_category($1, $2)`, [off, W.fun])).rejects.toThrow(/off-budget/)
    await expect(asW(`select public.set_category($1, $2)`, [W.split, W.fun])).rejects.toThrow(/on its lines/)
    await expect(asW(`select public.set_category($1, $2)`, [W.transferFrom, W.fun])).rejects.toThrow(/has no category/)
    await expect(asW(`select public.set_category($1, $2)`, [W.plain, S.fun])).rejects.toThrow(/not a live category/)
  })

  test('set_payee creates a payee once and reuses it; an empty name clears', async () => {
    const id = await newRow(W.current, '2026-10-12', -500)
    const [{ set_payee: p1 }] = await asClaudeW<{ set_payee: string }>(`select public.set_payee($1, '  Corner   Shop ')`, [id])
    const [{ set_payee: p2 }] = await asW<{ set_payee: string }>(`select public.set_payee($1, 'Corner Shop')`, [W.plain])
    expect(p1).toBe(p2)
    expect((await pg<{ name: string }>(`select name from public.payees where id = $1`, [p1]))[0].name).toBe('Corner Shop')
    await asW(`select public.set_payee($1, '')`, [id])
    expect((await txn(id)).payee_id).toBe(null)
  })

  test('set_memo and approve', async () => {
    const a = await newRow(W.current, '2026-10-12', -100)
    const b = await newRow(W.current, '2026-10-12', -200)
    await asClaudeW(`select public.set_memo($1, ' lunch ')`, [a])
    expect((await txn(a)).memo).toBe('lunch')
    const [{ approve }] = await asClaudeW<{ approve: number }>(`select public.approve(array[$1, $2]::uuid[])`, [a, b])
    expect(approve).toBe(2)
    expect((await txn(b)).approved).toBe(true)
    await expect(asW(`select public.approve(array[$1, $2]::uuid[])`, [a, S.plain])).rejects.toThrow(/every id must be/)
  })

  test('add_payee_alias creates the payee and replaces an existing rule; invalid regexes are refused', async () => {
    const [{ add_payee_alias: id }] = await asClaudeW<{ add_payee_alias: string }>(
      `select public.add_payee_alias($1, 'TESCO STORES', 'prefix', 'Tesco', $2, true)`, [W.budget, W.fun])
    const [{ add_payee_alias: again }] = await asW<{ add_payee_alias: string }>(
      `select public.add_payee_alias($1, 'TESCO STORES', 'prefix', 'Tesco', $2, false)`, [W.budget, W.rent])
    expect(again).toBe(id)
    expect((await pg(`select a.category_id, a.auto_approve, a.created_by, p.name from public.payee_aliases a
                      join public.payees p on p.id = a.payee_id where a.id = $1`, [id]))[0])
      .toEqual({ category_id: W.rent, auto_approve: false, created_by: 'claude:claude_m1', name: 'Tesco' })
    await expect(asW(`select public.add_payee_alias($1, '([a-z', 'regex', 'X', null, false)`, [W.budget]))
      .rejects.toThrow(/regular expression/)
  })

  test('link_transfer dates both sides by the outflow, notes the old date, clears on-budget categories', async () => {
    const out = await newRow(W.current, '2026-10-12', -4000, W.fun)
    const into = await newRow(W.savings, '2026-10-14', 4000, W.fun)
    const [{ link_transfer: id }] = await asClaudeW<{ link_transfer: string }>(`select public.link_transfer($1, $2)`, [into, out])
    expect(await txn(out)).toMatchObject({ transfer_id: id, date: '2026-10-12', category_id: null })
    expect(await txn(into)).toMatchObject({ transfer_id: id, date: '2026-10-12', category_id: null, memo: '(dated 2026-10-14)' })

    await asW(`select public.unlink_transfer($1)`, [id])
    expect(await txn(out)).toMatchObject({ transfer_id: null, date: '2026-10-12' })
    expect(await pg(`select id from public.transfers where id = $1`, [id])).toEqual([])
  })

  test('link_transfer keeps the on-budget side\'s category against an off-budget account', async () => {
    const out = await newRow(W.current, '2026-10-12', -4000, W.fun)
    const into = await newRow(W.brokerage, '2026-10-12', 4000)
    await asW(`select public.link_transfer($1, $2)`, [out, into])
    expect(await txn(out)).toMatchObject({ category_id: W.fun })
  })

  test('link_transfer refuses mismatched amounts, the same account and another budget', async () => {
    const a = await newRow(W.current, '2026-10-12', -4000)
    const b = await newRow(W.savings, '2026-10-12', 3999)
    const c = await newRow(W.current, '2026-10-12', 4000)
    await expect(asW(`select public.link_transfer($1, $2)`, [a, b])).rejects.toThrow(/equal and opposite/)
    await expect(asW(`select public.link_transfer($1, $2)`, [a, c])).rejects.toThrow(/to itself/)
    await expect(asW(`select public.link_transfer($1, $2)`, [a, world.budgets.H.plain])).rejects.toThrow(/one budget/)
  })
})

describe('the app\'s writers', () => {
  test('assign() versions every write and raises EE409 on a stale version', async () => {
    const [{ assign: v1 }] = await asW<{ assign: number }>(`select public.assign($1, '2026-11-01', 1000, null)`, [W.rent])
    expect(v1).toBe(1)
    const [{ assign: v2 }] = await asW<{ assign: number }>(`select public.assign($1, '2026-11-01', 1200, 1)`, [W.rent])
    expect(v2).toBe(2)
    for (const stale of [1, null]) {
      const err = await asW(`select public.assign($1, '2026-11-01', 1500, $2)`, [W.rent, stale]).catch((e) => e)
      expect({ code: err.code, message: err.message }).toMatchObject({ code: 'EE409', message: expect.stringMatching(/changed since/) })
    }
    expect((await pg(`select amount::int, version from public.assignments where category_id = $1 and month = '2026-11-01'`,
      [W.rent]))[0]).toEqual({ amount: 1200, version: 2 })
  })

  test('assign() refuses Inflow, deleted categories and mid-month dates; Claude cannot call it', async () => {
    await expect(asW(`select public.assign($1, '2026-11-01', 1, null)`, [W.inflow])).rejects.toThrow(/cannot be assigned to/)
    await expect(asW(`select public.assign($1, '2026-11-02', 1, null)`, [W.fun])).rejects.toThrow(/first day of a month/)
    const [{ id }] = await pg<{ id: string }>(
      `insert into public.categories (budget_id, name, deleted_at) values ($1, 'Gone', now()) returning id`, [W.budget])
    await expect(asW(`select public.assign($1, '2026-11-01', 1, null)`, [id])).rejects.toThrow(/is deleted/)
    await expect(asClaudeW(`select public.assign($1, '2026-11-01', 1, null)`, [W.fun])).rejects.toThrow(/permission denied/)
  })

  test('save_transfer creates both sides at once and edits them together', async () => {
    const [{ save_transfer: id }] = await asW<{ save_transfer: string }>(
      `select public.save_transfer($1, null, '2026-10-15', $2, $3, 2500, p_memo => 'to savings')`,
      [W.budget, W.current, W.savings])
    const sides = await pg<{ id: string; amount: string }>(
      `select id, amount::text from public.transactions where transfer_id = $1 order by amount`, [id])
    expect(sides.map((s) => s.amount)).toEqual(['-2500', '2500'])

    await asW(`select public.save_transfer($1, $2, '2026-10-16', $3, $4, 3000, p_memo => 'more')`,
      [W.budget, id, W.current, W.savings])
    expect(await txn(sides[0].id)).toMatchObject({ date: '2026-10-16', amount: '-3000', memo: 'more' })
    expect(await txn(sides[1].id)).toMatchObject({ date: '2026-10-16', amount: '3000', memo: 'more' })
  })

  test('save_transfer prices a cross-currency pair from the EUR side; an override applies to both sides', async () => {
    const [{ save_transfer: id }] = await asW<{ save_transfer: string }>(
      `select public.save_transfer($1, null, '2026-10-15', $2, $3, 10800, p_to_amount => 10000)`, [W.budget, W.usd, W.current])
    const sides = await pg<{ amount_budget: string }>(
      `select amount_budget::text from public.transactions where transfer_id = $1 order by amount`, [id])
    expect(sides.map((s) => s.amount_budget)).toEqual(['-10000', '10000'])

    await expect(asW(`select public.save_transfer($1, null, '2026-10-15', $2, $3, 1000, p_to_amount => 950, p_amount_budget => 950)`,
      [W.budget, W.usd, W.current])).rejects.toThrow(/override only when neither side/)
    await expect(asW(`select public.save_transfer($1, null, '2026-10-15', $2, $3, 10800)`, [W.budget, W.usd, W.current]))
      .rejects.toThrow(/say what arrives in the EUR account/)
    const [{ id: usdBroker }] = await pg<{ id: string }>(
      `insert into public.accounts (budget_id, name, kind, on_budget, currency, opened_on)
       values ($1, 'USD Broker', 'investment', false, 'USD', '2026-10-01') returning id`, [W.budget])
    const [{ save_transfer: id2 }] = await asW<{ save_transfer: string }>(
      `select public.save_transfer($1, null, '2026-10-15', $2, $3, 1000, p_category => $4, p_amount_budget => 950)`,
      [W.budget, W.usd, usdBroker, W.fun])
    const two = await pg<{ amount_budget: string; category_id: string | null; amount_budget_overridden: boolean }>(
      `select amount_budget::text, category_id, amount_budget_overridden from public.transactions where transfer_id = $1
       order by amount`, [id2])
    expect(two).toEqual([
      { amount_budget: '-950', category_id: W.fun, amount_budget_overridden: true },
      { amount_budget: '950', category_id: null, amount_budget_overridden: false },
    ])
  })

  test('save_transfer refuses a category between two on-budget accounts and unequal same-currency amounts', async () => {
    await expect(asW(`select public.save_transfer($1, null, '2026-10-15', $2, $3, 100, p_category => $4)`,
      [W.budget, W.current, W.savings, W.fun])).rejects.toThrow(/only a transfer between an on-budget and an off-budget/)
    await expect(asW(`select public.save_transfer($1, null, '2026-10-15', $2, $3, 100, p_to_amount => 90)`,
      [W.budget, W.current, W.savings])).rejects.toThrow(/same amount/)
  })

  test('save_split replaces lines, creates a transfer line with its partner, and un-splits', async () => {
    const id = await newRow(W.current, '2026-10-12', -10000, W.fun)
    await asW(`select public.save_split($1, $2::jsonb)`, [id, JSON.stringify([
      { amount: -3000, category_id: W.fun }, { amount: -7000, transfer_account_id: W.savings },
    ])])
    expect(await txn(id)).toMatchObject({ is_split: true, category_id: null })
    const lines = await pg<{ amount: string; transfer_id: string | null }>(
      `select amount::text, transfer_id from public.transaction_lines where transaction_id = $1 order by sort_order`, [id])
    expect(lines.map((l) => l.amount)).toEqual(['-3000', '-7000'])
    const partner = await pg<{ account_id: string; amount: string; date: string }>(
      `select account_id, amount::text, date::text from public.transactions where transfer_id = $1 and deleted_at is null`,
      [lines[1].transfer_id])
    expect(partner).toEqual([{ account_id: W.savings, amount: '7000', date: '2026-10-12' }])

    await asW(`select public.save_split($1, '[]'::jsonb)`, [id])
    expect(await txn(id)).toMatchObject({ is_split: false })
    expect(await pg(`select id from public.transaction_lines where transaction_id = $1`, [id])).toEqual([])
    expect(await pg(`select id from public.transactions where transfer_id = $1 and deleted_at is null`, [lines[1].transfer_id]))
      .toEqual([])
  })

  test('save_split allocates a foreign parent\'s budget amount across its lines exactly', async () => {
    const id = await newRow(W.usd, '2026-10-12', -1000)
    await asW(`select public.save_split($1, $2::jsonb)`, [id, JSON.stringify([
      { amount: -333, category_id: W.fun }, { amount: -333, category_id: W.fun }, { amount: -334, category_id: W.rent },
    ])])
    const [{ parent, lines }] = await pg<{ parent: string; lines: string }>(
      `select t.amount_budget::text as parent, (select sum(l.amount_budget)::text from public.transaction_lines l
       where l.transaction_id = t.id) as lines from public.transactions t where t.id = $1`, [id])
    expect(lines).toBe(parent)
  })

  test('save_split keeps lines and transfer partners by id; a new account gets a new partner, the bank\'s old one stays', async () => {
    const id = await newRow(W.current, '2026-10-12', -10000)
    await asW(`select public.save_split($1, $2::jsonb)`, [id, JSON.stringify([
      { amount: -3000, category_id: W.fun }, { amount: -7000, transfer_account_id: W.savings },
    ])])
    const lines = async () => pg<{ id: string; amount: string; category_id: string | null; transfer_id: string | null }>(
      `select id, amount::text, category_id, transfer_id from public.transaction_lines where transaction_id = $1
       order by sort_order`, [id])
    const [fun, xfer] = await lines()
    // the partner has since been matched to a bank row and reconciled
    const [partner] = await pg<{ id: string }>(
      `update public.transactions set cleared = 'reconciled', bank_reference = 'eb:x:1', payee_id = $2
       where transfer_id = $1 returning id`, [xfer.transfer_id, W.payee])

    await asW(`select public.save_split($1, $2::jsonb, p_amount => -11000, p_date => '2026-10-13')`, [id, JSON.stringify([
      { id: fun.id, amount: -4000, category_id: W.rent }, { id: xfer.id, amount: -7000, transfer_account_id: W.savings },
    ])])
    expect(await lines()).toEqual([
      { id: fun.id, amount: '-4000', category_id: W.rent, transfer_id: null },
      { id: xfer.id, amount: '-7000', category_id: null, transfer_id: xfer.transfer_id },
    ])
    expect((await pg(`select id, date::text, amount::text, cleared, bank_reference, payee_id, deleted_at
                      from public.transactions where transfer_id = $1`, [xfer.transfer_id]))).toEqual([
      { id: partner.id, date: '2026-10-13', amount: '7000', cleared: 'reconciled', bank_reference: 'eb:x:1',
        payee_id: W.payee, deleted_at: null },
    ])

    const [{ r }] = await asW<{ r: unknown }>(`select public.save_split($1, $2::jsonb) as r`, [id, JSON.stringify([
      { id: fun.id, amount: -4000, category_id: W.rent }, { id: xfer.id, amount: -7000, transfer_account_id: W.brokerage,
                                                           category_id: W.fun },
    ])])
    const [, moved] = await lines()
    expect(moved.transfer_id).not.toBe(xfer.transfer_id)
    // the old partner came from the bank and is reconciled: it stays, as a plain row (rules §6)
    expect(await txn(partner.id)).toMatchObject({ deleted: false, transfer_id: null })
    expect(r).toEqual({ id, ended: [{ partner_id: partner.id, account_id: W.savings, account_name: 'Savings', partner_deleted: false }] })
    expect(await pg(`select account_id, amount::text from public.transactions where transfer_id = $1 and deleted_at is null`,
      [moved.transfer_id])).toEqual([{ account_id: W.brokerage, amount: '7000' }])

    const other = await newRow(W.current, '2026-10-12', -100)
    await expect(asW(`select public.save_split($1, $2::jsonb)`, [other, JSON.stringify([
      { id: fun.id, amount: -50, category_id: W.fun }, { amount: -50, category_id: W.fun },
    ])])).rejects.toThrow(/every line id must be a line of this split/)
  })

  test('save_split prices a foreign split\'s transfer line to a EUR account from the EUR side', async () => {
    // 108.00 USD: 54.00 on Fun, 54.00 to Current arriving as 49.00 EUR (rules §12)
    const id = await newRow(W.usd, '2026-10-15', -10800)
    await expect(asW(`select public.save_split($1, $2::jsonb)`, [id, JSON.stringify([
      { amount: -5400, category_id: W.fun }, { amount: -5400, transfer_account_id: W.current },
    ])])).rejects.toThrow(/say what arrives in the EUR account/)
    await asW(`select public.save_split($1, $2::jsonb)`, [id, JSON.stringify([
      { amount: -5400, category_id: W.fun }, { amount: -5400, transfer_account_id: W.current, transfer_amount: 4900 },
    ])])
    expect(await txn(id)).toMatchObject({ amount_budget: '-10000' })
    const lines = await pg<{ amount_budget: string; transfer_id: string | null }>(
      `select amount_budget::text, transfer_id from public.transaction_lines where transaction_id = $1 order by sort_order`, [id])
    expect(lines.map((l) => l.amount_budget)).toEqual(['-5100', '-4900'])
    expect(await pg(`select amount::text, amount_budget::text from public.transactions where transfer_id = $1`,
      [lines[1].transfer_id])).toEqual([{ amount: '4900', amount_budget: '4900' }])
  })

  test('save_split refuses a category on a line to an on-budget account, or in an off-budget account', async () => {
    const id = await newRow(W.current, '2026-10-12', -1000)
    await expect(asW(`select public.save_split($1, $2::jsonb)`, [id, JSON.stringify([
      { amount: -500, category_id: W.fun }, { amount: -500, transfer_account_id: W.savings, category_id: W.fun },
    ])])).rejects.toThrow(/has no category/)
    const off = await newRow(W.brokerage, '2026-10-12', -1000)
    await expect(asW(`select public.save_split($1, $2::jsonb)`, [off, JSON.stringify([
      { amount: -500, category_id: W.fun }, { amount: -500 },
    ])])).rejects.toThrow(/off-budget accounts have no category/)
  })
})

describe('audit of writers', () => {
  test('a Claude write is recorded with its role as the actor and is visible to the budget\'s members', async () => {
    const id = await newRow(W.current, '2026-10-12', -100)
    await asClaudeW(`select public.set_memo($1, 'by claude')`, [id])
    const rows = await asW<{ actor: string; actor_name: string; new: unknown }>(
      `select actor, actor_name, new from public.v_audit where row_key ->> 'id' = $1 and action = 'update'`, [id])
    expect(rows).toEqual([{ actor: 'claude:claude_m1', actor_name: 'w', new: { memo: 'by claude' } }])
    expect(await asUser(db, world.users.s, async (tx) =>
      (await tx.query(`select id from public.v_audit where row_key ->> 'id' = $1`, [id])).rows)).toEqual([])
  })
})
