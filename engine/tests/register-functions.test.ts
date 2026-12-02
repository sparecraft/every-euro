// The register and account writers of M1b (data-model.md §4, §6; budget-rules.md §7–§10,
// §12): open_account, add_transaction, update_transaction, delete_transaction,
// reconcile_account, set_offbudget_balance and close_account, plus the Realtime replica
// identity. Examples 23, 24 and 32 run twice: once through the reference step in fixture.ts
// and once through the RPC, and the two budgets must end up identical; the RPC run also
// meets the example's stated numbers.
import type { PGlite, Transaction } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import {
  bodiesOf, cents, euros, loadFixture, readFixtureFile, runStep, type Expect, type Loaded, type Op,
} from './fixture'
import { asAnon, asClaude, asUser, asWriter, freshDb } from './harness'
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
const asS = <T>(sql: string, params: unknown[] = []) =>
  asUser(db, world.users.s, async (tx) => (await tx.query<T>(sql, params)).rows)
const first = <T>(rows: T[]): T => {
  if (!rows[0]) throw new Error('no row')
  return rows[0]
}
const failure = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    return e as Error & { code?: string }
  }
  throw new Error('expected a failure')
}

/** A fresh account in budget W through open_account, so tests never share balances. */
async function account(name: string, opts: { onBudget?: boolean; balance?: number; currency?: string; opened?: string } = {}) {
  const [{ open_account: id }] = await asW<{ open_account: string }>(
    `select public.open_account($1, $2, $3, $4, $5, $6, $7)`,
    [W.budget, name, opts.onBudget === false ? 'investment' : 'checking', opts.onBudget ?? true, opts.opened ?? '2026-10-01',
     opts.balance ?? 0, opts.currency ?? null])
  return id
}
async function add(accountId: string, date: string, amount: number, extra: { category?: string; cleared?: string; payee?: string } = {}) {
  const [{ add_transaction: id }] = await asW<{ add_transaction: string }>(
    `select public.add_transaction($1, $2, $3, p_payee => $4, p_category => $5, p_cleared => $6::public.cleared_state)`,
    [accountId, date, amount, extra.payee ?? null, extra.category ?? null, extra.cleared ?? 'uncleared'])
  return id
}
const row = async (id: string) => first(await pg<Record<string, unknown>>(
  `select t.account_id, t.date::text, t.amount::text, t.amount_budget::text, t.amount_budget_overridden as overridden,
          t.category_id, t.payee_id, p.name as payee, t.memo, t.cleared::text, t.approved, t.kind::text, t.version,
          t.import_source::text, t.deleted_at is not null as deleted
   from public.transactions t left join public.payees p on p.id = t.payee_id where t.id = $1`, [id]))
const version = async (id: string) => (await row(id)).version as number
const balance = async (accountId: string) => first(await asW<{ native: string; budget: string; cleared: string; closed: boolean }>(
  `select balance_native::text as native, balance_budget::text as budget, cleared_balance::text as cleared, closed
   from public.account_balances($1, '2026-12-31') where account_id = $2`, [W.budget, accountId]))

/** The editable state of a row, as update_transaction takes it, with overrides. */
async function edit(id: string, set: Partial<{ account: string; date: string; amount: number; payee: string | null;
  category: string | null; memo: string | null; cleared: string; approved: boolean; amountBudget: number | null }> = {},
  as: (sql: string, params: unknown[]) => Promise<unknown[]> = asW, versionRead?: number | null) {
  const r = await row(id)
  const v = versionRead === undefined ? r.version : versionRead
  return as(
    `select public.update_transaction($1, $2, $3, $4, $5, $6, $7, $8, $9::public.cleared_state, $10, $11) as v`,
    [id, v, set.account ?? r.account_id, set.date ?? r.date, set.amount ?? r.amount, 'payee' in set ? set.payee : r.payee,
     'category' in set ? set.category : r.category_id, 'memo' in set ? set.memo : r.memo, set.cleared ?? r.cleared,
     set.approved ?? true, set.amountBudget ?? null],
  ) as Promise<{ v: number }[]>
}

describe('who may call the M1b writers', () => {
  const calls = (acc: string, txn: string, budget: string): [string, unknown[]][] => [
    [`select public.open_account($1, 'X', 'checking', true, '2026-10-01')`, [budget]],
    [`select public.add_transaction($1, '2026-10-10', -100)`, [acc]],
    [`select public.update_transaction($1, 1, $2, '2026-10-10', -100, null, null, null, 'cleared')`, [txn, acc]],
    [`select public.delete_transaction($1, 1)`, [txn]],
    [`select public.reconcile_account($1, 0, '2026-10-31')`, [acc]],
    [`select public.set_offbudget_balance($1, 0, '2026-10-31')`, [acc]],
    [`select public.close_account($1)`, [acc]],
  ]

  test('anon and Claude cannot execute any of them', async () => {
    for (const [sql, params] of calls(W.current, W.plain, W.budget)) {
      await expect(asAnon(db, (tx) => tx.query(sql, params)), sql).rejects.toThrow(/permission denied/)
      await expect(asClaude(db, 'claude_m1', (tx) => tx.query(sql, params)), sql).rejects.toThrow(/permission denied/)
    }
  })

  test('a JWT without a user is refused', async () => {
    for (const [sql, params] of calls(W.current, W.plain, W.budget)) {
      await expect(asUser(db, '', (tx) => tx.query(sql, params)), sql).rejects.toThrow(/signed-in user is required/)
    }
  })

  test('another budget\'s rows are refused, and reported exactly like missing ones', async () => {
    const missing = '00000000-0000-4000-8000-000000000000'
    for (const [i, [sql, params]] of calls(S.current, S.plain, S.budget).entries()) {
      const theirs = await failure(asW(sql, params))
      expect(theirs.message, sql).toMatch(/not a member|in your budgets/)
      if (i === 0) continue // open_account names a budget: "not a member" either way
      const none = await failure(asW(sql, params.map(() => missing)))
      expect(theirs.message.replaceAll(String(params[0]), '<id>'), sql).toBe(none.message.replaceAll(missing, '<id>'))
    }
    // nothing changed in S
    expect(await row(S.plain)).toMatchObject({ deleted: false, version: 1 })
  })

  test('update_transaction refuses an account of another budget', async () => {
    const id = await add(W.current, '2026-10-20', -100)
    await expect(edit(id, { account: S.current })).rejects.toThrow(/not in this budget/)
  })
})

describe('open_account (rules §7)', () => {
  test('an on-budget account starts with a Starting Balance row in Inflow: Ready to Assign, cleared', async () => {
    const id = await account('Opened on', { balance: 123456, opened: '2026-10-05' })
    const rows = await pg<{ id: string }>(`select id from public.transactions where account_id = $1`, [id])
    expect(rows).toHaveLength(1)
    expect(await row(rows[0]!.id)).toMatchObject({
      date: '2026-10-05', amount: '123456', category_id: W.inflow, payee: 'Starting Balance', kind: 'starting_balance',
      cleared: 'cleared', approved: true, import_source: 'manual',
    })
    expect(first(await pg(`select name, kind::text, on_budget, currency from public.accounts where id = $1`, [id])))
      .toEqual({ name: 'Opened on', kind: 'checking', on_budget: true, currency: 'EUR' })
  })

  test('off-budget: no category; a zero balance writes no row', async () => {
    const off = await account('Opened off', { onBudget: false, balance: -500000 })
    const [r] = await pg<{ id: string }>(`select id from public.transactions where account_id = $1`, [off])
    expect(await row(r!.id)).toMatchObject({ category_id: null, kind: 'starting_balance', amount: '-500000' })
    const zero = await account('Opened empty')
    expect(await pg(`select id from public.transactions where account_id = $1`, [zero])).toEqual([])
  })

  test('refuses a missing name and a malformed currency', async () => {
    await expect(asW(`select public.open_account($1, '  ', 'checking', true, '2026-10-01')`, [W.budget])).rejects.toThrow(/needs a name/)
    await expect(asW(`select public.open_account($1, 'X', 'checking', true, '2026-10-01', 0, 'EURO')`, [W.budget]))
      .rejects.toThrow(/three-letter ISO code/)
  })
})

describe('add_transaction', () => {
  test('writes a manual row with a found-or-created payee and a category', async () => {
    const id = await add(W.current, '2026-10-20', -2550, { category: W.fun, payee: ' Corner  Shop ' })
    expect(await row(id)).toMatchObject({
      amount: '-2550', amount_budget: '-2550', category_id: W.fun, payee: 'Corner Shop', cleared: 'uncleared',
      approved: true, import_source: 'manual', kind: 'normal', version: 1,
    })
  })

  test('refuses a category off-budget, another budget\'s category and a closed account', async () => {
    await expect(add(W.brokerage, '2026-10-20', 100, { category: W.fun })).rejects.toThrow(/off-budget accounts have no category/)
    await expect(add(W.current, '2026-10-20', 100, { category: S.fun })).rejects.toThrow(/not a live category/)
    const closed = await account('Closed for adds')
    await asW(`select public.close_account($1)`, [closed])
    await expect(add(closed, '2026-10-20', 100)).rejects.toThrow(/is closed/)
  })

  test('prices a foreign-currency row at the rate for its date, or takes an override', async () => {
    const id = await add(W.usd, '2026-10-20', -10800)
    expect(await row(id)).toMatchObject({ amount_budget: '-10000', overridden: false })
    const [{ add_transaction: o }] = await asW<{ add_transaction: string }>(
      `select public.add_transaction($1, '2026-10-20', -10800, p_amount_budget => -9900)`, [W.usd])
    expect(await row(o)).toMatchObject({ amount_budget: '-9900', overridden: true })
    await expect(asW(`select public.add_transaction($1, '2026-10-20', -100, p_amount_budget => -90)`, [W.current]))
      .rejects.toThrow(/foreign-currency account/)
  })
})

describe('update_transaction (decision 10)', () => {
  test('edits every field, bumps the version and returns it; the audit names the user', async () => {
    const id = await add(W.current, '2026-10-20', -1000, { payee: 'Old Payee' })
    const [{ v }] = await edit(id, {
      date: '2026-10-21', amount: -1250, payee: 'New Payee', category: W.rent, memo: ' rent top-up ', cleared: 'cleared',
    })
    expect(v).toBe(2)
    expect(await row(id)).toMatchObject({
      date: '2026-10-21', amount: '-1250', amount_budget: '-1250', payee: 'New Payee', category_id: W.rent,
      memo: 'rent top-up', cleared: 'cleared', version: 2,
    })
    const [audit] = await asW<{ actor: string; new: Record<string, unknown> }>(
      `select actor, new from public.v_audit where row_key ->> 'id' = $1 and action = 'update'`, [id])
    expect(audit!.actor).toBe(`user:${world.users.w}`)
    expect(audit!.new).toMatchObject({ amount: -1250, category_id: W.rent, memo: 'rent top-up' })
  })

  test('a stale or missing version raises EE409 and changes nothing', async () => {
    const id = await add(W.current, '2026-10-20', -1000)
    await edit(id, { memo: 'first' })
    for (const stale of [1, null]) {
      const err = await failure(edit(id, { memo: 'second' }, asW, stale))
      expect({ code: err.code, message: err.message }).toMatchObject({ code: 'EE409', message: expect.stringMatching(/changed since/) })
    }
    expect(await row(id)).toMatchObject({ memo: 'first', version: 2 })
  })

  test('two people editing: the second write with the same version loses', async () => {
    const id = first(await pg<{ id: string }>(
      `insert into public.transactions (budget_id, account_id, date, amount) values ($1, $2, '2026-10-20', -500) returning id`,
      [world.budgets.H.budget, world.budgets.H.current])).id
    const r = await row(id)
    const args = (memo: string) => [id, r.version, r.account_id, r.date, -500, null, null, memo, 'uncleared']
    const sql = `select public.update_transaction($1, $2, $3, $4, $5, $6, $7, $8, $9::public.cleared_state)`
    await asUser(db, world.users.w, (tx) => tx.query(sql, args('Alice')))
    const err = await failure(asUser(db, world.users.s, (tx) => tx.query(sql, args('Bob'))))
    expect(err.code).toBe('EE409')
    expect(await row(id)).toMatchObject({ memo: 'Alice' })
  })

  test('the current payee name keeps the current payee, even one the clean-up would rename', async () => {
    const [{ id: payee }] = await pg<{ id: string }>(
      `insert into public.payees (budget_id, name) values ($1, 'BANK  RAW  NAME') returning id`, [W.budget])
    const id = await add(W.current, '2026-10-20', -100)
    await pg(`update public.transactions set payee_id = $2 where id = $1`, [id, payee])
    await edit(id, { memo: 'kept' })
    expect(await row(id)).toMatchObject({ payee_id: payee })
    await edit(id, { payee: null })
    expect(await row(id)).toMatchObject({ payee_id: null })
  })

  test('moves a row to another account of the budget; categories follow the account', async () => {
    const id = await add(W.current, '2026-10-20', -100, { category: W.fun })
    await expect(edit(id, { account: W.brokerage })).rejects.toThrow(/off-budget accounts have no category/)
    await edit(id, { account: W.brokerage, category: null })
    expect(await row(id)).toMatchObject({ account_id: W.brokerage, category_id: null })
  })

  test('a transfer side keeps its account, date and amount, and its category follows rules §5', async () => {
    const [{ save_transfer: tr }] = await asW<{ save_transfer: string }>(
      `select public.save_transfer($1, null, '2026-10-20', $2, $3, 4000)`, [W.budget, W.current, W.savings])
    const [side] = await pg<{ id: string }>(`select id from public.transactions where transfer_id = $1 and amount < 0`, [tr])
    for (const set of [{ amount: -5000 }, { date: '2026-10-21' }, { account: W.brokerage }]) {
      await expect(edit(side!.id, set), JSON.stringify(set)).rejects.toThrow(/with save_transfer/)
    }
    await expect(edit(side!.id, { category: W.fun })).rejects.toThrow(/two on-budget accounts has no category/)
    await edit(side!.id, { memo: 'to savings', cleared: 'cleared' })
    expect(await row(side!.id)).toMatchObject({ memo: 'to savings', cleared: 'cleared', amount: '-4000' })

    const [{ save_transfer: off }] = await asW<{ save_transfer: string }>(
      `select public.save_transfer($1, null, '2026-10-20', $2, $3, 4000, p_category => $4)`,
      [W.budget, W.current, W.brokerage, W.fun])
    const [onSide] = await pg<{ id: string }>(`select id from public.transactions where transfer_id = $1 and amount < 0`, [off])
    await edit(onSide!.id, { category: W.rent })
    expect(await row(onSide!.id)).toMatchObject({ category_id: W.rent })
  })

  test('a split keeps its amount and date and has no category; save_split re-dates it with its partners', async () => {
    const id = await add(W.current, '2026-10-20', -10000)
    await asW(`select public.save_split($1, $2::jsonb)`, [id, JSON.stringify([
      { amount: -3000, category_id: W.fun }, { amount: -7000, transfer_account_id: W.savings },
    ])])
    await expect(edit(id, { amount: -9000 })).rejects.toThrow(/with save_split/)
    await expect(edit(id, { category: W.fun })).rejects.toThrow(/on its lines/)
    const err = await failure(edit(id, { date: '2026-10-22', payee: 'Split payee' }))
    expect({ code: err.code, message: err.message }).toEqual({
      code: '22023', message: 'change a split\'s date with save_split (p_date), which reallocates its lines' })
    await edit(id, { payee: 'Split payee' })
    const lines = await pg<{ id: string; amount: string; category_id: string | null }>(
      `select id, amount::text, category_id from public.transaction_lines where transaction_id = $1 order by sort_order`, [id])
    await asW(`select public.save_split($1, $2::jsonb, p_date => '2026-10-22')`, [id, JSON.stringify([
      { id: lines[0]!.id, amount: -3000, category_id: W.fun }, { id: lines[1]!.id, amount: -7000, transfer_account_id: W.savings },
    ])])
    const [partner] = await pg<{ id: string; date: string }>(
      `select t.id, t.date::text from public.transactions t join public.transaction_lines l on l.transfer_id = t.transfer_id
       where l.transaction_id = $1`, [id])
    expect(partner!.date).toBe('2026-10-22')
    expect(await row(id)).toMatchObject({ date: '2026-10-22', payee: 'Split payee' })
    // the partner of a split's transfer line is edited through the split
    await expect(edit(partner!.id, { amount: 1 })).rejects.toThrow(/edit the split/)
    await expect(asW(`select public.delete_transaction($1, $2)`, [partner!.id, await version(partner!.id)]))
      .rejects.toThrow(/edit the split/)
  })

  test('a foreign split\'s date: refused here, and save_split with p_date reprices it and reallocates its lines', async () => {
    // 2026-10-10 is priced at 1.1000, 2026-10-20 at 1.0800: the date decides amount_budget
    const id = await add(W.usd, '2026-10-10', -11000)
    await asW(`select public.save_split($1, $2::jsonb)`, [id, JSON.stringify([
      { amount: -5500, category_id: W.fun }, { amount: -5500, category_id: W.rent },
    ])])
    const lines = async () => pg<{ id: string; amount_budget: string }>(
      `select id, amount_budget::text from public.transaction_lines where transaction_id = $1 order by sort_order`, [id])
    expect((await lines()).map((l) => l.amount_budget)).toEqual(['-5000', '-5000'])
    // before the fix this failed at commit: the parent was repriced, its lines were not
    await expect(edit(id, { date: '2026-10-20' })).rejects.toThrow(/date with save_split \(p_date\)/)
    const [l1, l2] = await lines()
    await asW(`select public.save_split($1, $2::jsonb, p_date => '2026-10-20')`, [id, JSON.stringify([
      { id: l1!.id, amount: -5500, category_id: W.fun }, { id: l2!.id, amount: -5500, category_id: W.rent },
    ])])
    expect(await row(id)).toMatchObject({ date: '2026-10-20', amount_budget: '-10185', overridden: false })
    expect((await lines()).map((l) => l.amount_budget)).toEqual(['-5093', '-5092'])
  })

  test('a date change alone keeps an override; changing the amount or account is what reprices', async () => {
    const [{ add_transaction: id }] = await asW<{ add_transaction: string }>(
      `select public.add_transaction($1, '2026-10-10', -11000, p_amount_budget => -9900)`, [W.usd])
    await edit(id, { date: '2026-10-20' })
    expect(await row(id)).toMatchObject({ date: '2026-10-20', amount_budget: '-9900', overridden: true })
    await edit(id, { amount: -10800 })
    expect(await row(id)).toMatchObject({ amount_budget: '-10000', overridden: false })
  })

  test('a category on the off-budget side of a transfer is refused for that reason', async () => {
    const [{ save_transfer: tr }] = await asW<{ save_transfer: string }>(
      `select public.save_transfer($1, null, '2026-10-20', $2, $3, 4000, p_category => $4)`,
      [W.budget, W.current, W.brokerage, W.fun])
    const [offSide] = await pg<{ id: string }>(`select id from public.transactions where transfer_id = $1 and amount > 0`, [tr])
    const err = await failure(edit(offSide!.id, { category: W.rent }))
    expect(err.message).toBe('this side of the transfer is in an off-budget account; its category goes on the on-budget side')
  })

  test('a foreign row reprices when its amount changes, keeps an override otherwise', async () => {
    const id = await add(W.usd, '2026-10-20', -10800)
    await edit(id, { amountBudget: -9900 })
    expect(await row(id)).toMatchObject({ amount_budget: '-9900', overridden: true })
    await edit(id, { memo: 'still overridden' })
    expect(await row(id)).toMatchObject({ amount_budget: '-9900', overridden: true })
    await edit(id, { amount: -21600 })
    expect(await row(id)).toMatchObject({ amount_budget: '-20000', overridden: false })
    await expect(edit(W.plain, { amountBudget: -999 })).rejects.toThrow(/foreign-currency account/)
  })

  test('a closed account\'s balance cannot change, but its memos can', async () => {
    const acc = await account('Closed for edits')
    const a = await add(acc, '2026-10-20', -100)
    const b = await add(acc, '2026-10-21', 100)
    await asW(`select public.close_account($1)`, [acc])
    await expect(edit(a, { amount: -200 })).rejects.toThrow(/closed account/)
    await expect(edit(a, { account: W.current })).rejects.toThrow(/closed account/)
    await expect(edit(W.plain, { account: acc })).rejects.toThrow(/closed account/)
    await expect(asW(`select public.delete_transaction($1, $2)`, [b, await version(b)])).rejects.toThrow(/closed account/)
    await edit(a, { memo: 'history' })
    expect(await row(a)).toMatchObject({ memo: 'history' })
  })
})

describe('a closed account\'s balance never changes (rules §10, §12; the guard trigger)', () => {
  /** A fresh account that took 50.00 in from Current by transfer, spent it, and closed. */
  async function closedWithTransfer(name: string) {
    const acc = await account(name)
    const [{ save_transfer: tr }] = await asW<{ save_transfer: string }>(
      `select public.save_transfer($1, null, '2026-10-12', $2, $3, 5000)`, [W.budget, W.current, acc])
    const spent = await add(acc, '2026-10-13', -5000)
    await asW(`select public.close_account($1)`, [acc])
    return { acc, tr, spent }
  }
  const sum = async (acc: string) => (await balance(acc)).native

  test('save_transfer and save_split cannot reach a closed account', async () => {
    const { acc } = await closedWithTransfer('Closed for transfers')
    for (const [from, to] of [[W.current, acc], [acc, W.current]]) {
      await expect(asW(`select public.save_transfer($1, null, '2026-10-20', $2, $3, 100)`, [W.budget, from, to]))
        .rejects.toThrow(/is closed; its balance cannot change/)
    }
    const split = await add(W.current, '2026-10-20', -1000)
    await expect(asW(`select public.save_split($1, $2::jsonb)`, [split, JSON.stringify([
      { amount: -400, category_id: W.fun }, { amount: -600, transfer_account_id: acc },
    ])])).rejects.toThrow(/is closed; its balance cannot change/)
    expect(await sum(acc)).toBe('0')
  })

  test('link_transfer cannot re-date a closed account\'s row; re-dating a transfer parent is refused too', async () => {
    const acc = await account('Closed for links')
    const income = await add(acc, '2026-10-12', 5000)
    await add(acc, '2026-10-13', -5000)
    await asW(`select public.close_account($1)`, [acc])
    // the transfer takes the outflow's date, 2026-10-11, which would move the closed row
    const out = await add(W.savings, '2026-10-11', -5000)
    await expect(asW(`select public.link_transfer($1, $2)`, [out, income])).rejects.toThrow(/is closed/)
    // even for postgres: the cascade from transfers.date re-dates the closed side
    const { acc: other, tr } = await closedWithTransfer('Closed for re-dating')
    await expect(pg(`update public.transfers set date = '2026-10-14' where id = $1`, [tr])).rejects.toThrow(/is closed/)
    expect(await row(income)).toMatchObject({ date: '2026-10-12' })
    expect([await sum(acc), await sum(other)]).toEqual(['0', '0'])
  })

  test('postgres cannot add, change, move or delete a closed account\'s rows; history edits stay open', async () => {
    const { acc, spent } = await closedWithTransfer('Closed for postgres')
    for (const [sql, params] of [
      [`insert into public.transactions (budget_id, account_id, date, amount) values ($1, $2, '2026-10-20', 1)`, [W.budget, acc]],
      [`update public.transactions set amount = -4000 where id = $1`, [spent]],
      [`update public.transactions set date = '2026-11-01' where id = $1`, [spent]],
      [`update public.transactions set deleted_at = now() where id = $1`, [spent]],
      [`update public.transactions set account_id = $2 where id = $1`, [spent, W.current]],
      [`update public.transactions set account_id = $2 where id = $1`, [W.plain, acc]],
    ] as const) {
      await expect(pg(sql, [...params]), sql).rejects.toThrow(/is closed; its balance cannot change/)
    }
    await pg(`update public.transactions set memo = 'history', cleared = 'reconciled', category_id = $2 where id = $1`,
      [spent, W.rent])
    expect(await row(spent)).toMatchObject({ memo: 'history', cleared: 'reconciled', category_id: W.rent, amount: '-5000' })
    expect(await sum(acc)).toBe('0')
  })

  test('a repricing the statement did not ask for is caught too (the guard runs after the pricing trigger)', async () => {
    const acc = await account('Closed USD', { currency: 'USD' })
    const [{ add_transaction: inflow }] = await asW<{ add_transaction: string }>(
      `select public.add_transaction($1, '2026-10-20', 10800, p_amount_budget => 9000)`, [acc])
    await asW(`select public.add_transaction($1, '2026-10-20', -10800, p_amount_budget => -9000)`, [acc])
    await asW(`select public.close_account($1)`, [acc])
    // dropping the override reprices the row at 1.0800 (+100.00): the budget-currency balance would move
    await expect(pg(`update public.transactions set amount_budget_overridden = false where id = $1`, [inflow]))
      .rejects.toThrow(/is closed/)
    expect(await balance(acc)).toMatchObject({ native: '0', budget: '0' })
  })

  test('a balance-changing write locks its account row (FOR SHARE), so it serialises with close_account', async () => {
    const acc = await account('Locked by writes')
    const id = await add(acc, '2026-10-20', -100)
    const locked = await asWriter(db, world.users.w, async (tx) => {
      await tx.query(`update public.transactions set amount = -200 where id = $1`, [id])
      return (await tx.query<{ locked: boolean }>(
        `select xmax::text = (pg_current_xact_id()::text::bigint % 4294967296)::text as locked
         from public.accounts where id = $1`, [acc])).rows[0]!.locked
    })
    expect(locked).toBe(true)
  })
})

describe('delete_transaction', () => {
  test('soft-deletes with the version check', async () => {
    const id = await add(W.current, '2026-10-20', -100)
    const err = await failure(asW(`select public.delete_transaction($1, 7)`, [id]))
    expect(err.code).toBe('EE409')
    const [{ delete_transaction: n }] = await asW<{ delete_transaction: number }>(
      `select public.delete_transaction($1, 1)`, [id])
    expect(n).toBe(1)
    expect(await row(id)).toMatchObject({ deleted: true })
    await expect(asW(`select public.delete_transaction($1, 2)`, [id])).rejects.toThrow(/no live transaction/)
  })

  test('deleting a transfer side deletes both sides; deleting a split deletes its transfer partners', async () => {
    const [{ save_transfer: tr }] = await asW<{ save_transfer: string }>(
      `select public.save_transfer($1, null, '2026-10-20', $2, $3, 4000)`, [W.budget, W.current, W.savings])
    const sides = await pg<{ id: string }>(`select id from public.transactions where transfer_id = $1 order by amount`, [tr])
    const [{ delete_transaction: n }] = await asW<{ delete_transaction: number }>(
      `select public.delete_transaction($1, $2)`, [sides[1]!.id, await version(sides[1]!.id)])
    expect(n).toBe(2)
    expect((await row(sides[0]!.id)).deleted).toBe(true)

    const split = await add(W.current, '2026-10-20', -10000)
    await asW(`select public.save_split($1, $2::jsonb)`, [split, JSON.stringify([
      { amount: -3000, category_id: W.fun }, { amount: -7000, transfer_account_id: W.savings },
    ])])
    const [{ delete_transaction: m }] = await asW<{ delete_transaction: number }>(
      `select public.delete_transaction($1, $2)`, [split, await version(split)])
    expect(m).toBe(2)
    expect(await pg(`select t.id from public.transactions t join public.transaction_lines l on l.transfer_id = t.transfer_id
                     where l.transaction_id = $1 and t.deleted_at is null`, [split])).toEqual([])
  })
})

describe('reconcile_account (rules §8)', () => {
  test('writes the difference as a reconciled Inflow adjustment and reconciles cleared rows through the date', async () => {
    const acc = await account('Reconcile me', { balance: 100000 })
    const late = await add(acc, '2026-11-05', -500, { cleared: 'cleared' })
    const pending = await add(acc, '2026-10-20', -2000, { cleared: 'uncleared', category: W.fun })
    const [{ reconcile_account: out }] = await asW<{ reconcile_account: Record<string, unknown> }>(
      `select public.reconcile_account($1, 99600, '2026-10-31')`, [acc])
    expect(out).toMatchObject({ adjustment: -400, reconciled: 1 })
    expect(await row(out.adjustment_id as string)).toMatchObject({
      date: '2026-10-31', amount: '-400', category_id: W.inflow, kind: 'reconciliation_adjustment', cleared: 'reconciled',
      payee: 'Reconciliation Balance Adjustment', approved: true,
    })
    expect(await row(pending)).toMatchObject({ cleared: 'uncleared' })
    expect(await row(late)).toMatchObject({ cleared: 'cleared' }) // after the as-of date
    const [{ cleared }] = await asW<{ cleared: string }>(
      `select cleared_balance::text as cleared from public.account_balances($1, '2026-10-31') where account_id = $2`,
      [W.budget, acc])
    expect(cleared).toBe('99600')
  })

  test('the rows it sums are locked by the summing query, so none can be cleared or changed before the update', async () => {
    const acc = await account('Reconcile locks', { balance: 10000 })
    const pending = await add(acc, '2026-10-20', -2000, { cleared: 'uncleared' })
    const later = await add(acc, '2026-11-20', -500, { cleared: 'uncleared' })
    const locked = await asUser(db, world.users.w, async (tx) => {
      await tx.query(`select public.reconcile_account($1, 10000, '2026-10-31')`, [acc])
      const { rows } = await tx.query<{ id: string; locked: boolean }>(
        `select id, xmax::text = (pg_current_xact_id()::text::bigint % 4294967296)::text as locked
         from public.transactions where id = any($1::uuid[])`, [[pending, later]])
      return Object.fromEntries(rows.map((r) => [r.id, r.locked]))
    })
    // the uncleared row through the date is locked though the update leaves it alone; the later one is not
    expect(locked).toEqual({ [pending]: true, [later]: false })
  })

  test('an equal balance writes no adjustment; the other side of a transfer is untouched', async () => {
    const acc = await account('Reconcile equal', { balance: 50000 })
    const [{ save_transfer: tr }] = await asW<{ save_transfer: string }>(
      `select public.save_transfer($1, null, '2026-10-10', $2, $3, 10000)`, [W.budget, acc, W.savings])
    await pg(`update public.transactions set cleared = 'cleared' where transfer_id = $1`, [tr])
    const [{ reconcile_account: out }] = await asW<{ reconcile_account: Record<string, unknown> }>(
      `select public.reconcile_account($1, 40000, '2026-10-31')`, [acc])
    expect(out).toEqual({ adjustment_id: null, adjustment: 0, reconciled: 2 })
    expect(await pg(`select cleared::text from public.transactions where transfer_id = $1 order by amount`, [tr]))
      .toEqual([{ cleared: 'reconciled' }, { cleared: 'cleared' }])
  })

  test('off-budget: the adjustment has no category; closed accounts and missing values are refused', async () => {
    const acc = await account('Reconcile off', { onBudget: false, balance: 1000 })
    const [{ reconcile_account: out }] = await asW<{ reconcile_account: Record<string, unknown> }>(
      `select public.reconcile_account($1, 1500, '2026-10-31')`, [acc])
    expect(await row(out.adjustment_id as string)).toMatchObject({ amount: '500', category_id: null })
    await expect(asW(`select public.reconcile_account($1, null, '2026-10-31')`, [acc])).rejects.toThrow(/bank balance/)
    const closed = await account('Reconcile closed')
    await asW(`select public.close_account($1)`, [closed])
    await expect(asW(`select public.reconcile_account($1, 0, '2026-10-31')`, [closed])).rejects.toThrow(/is closed/)
  })
})

describe('set_offbudget_balance (rules §9)', () => {
  test('records the difference from the balance through the date, with no category', async () => {
    const acc = await account('Pension', { onBudget: false, balance: 1000000 })
    await add(acc, '2026-11-15', 5000) // after the as-of date: not part of the balance being set
    const [{ set_offbudget_balance: out }] = await asW<{ set_offbudget_balance: Record<string, unknown> }>(
      `select public.set_offbudget_balance($1, 1012345, '2026-10-31')`, [acc])
    expect(out).toMatchObject({ adjustment: 12345 })
    expect(await row(out.adjustment_id as string)).toMatchObject({
      date: '2026-10-31', amount: '12345', category_id: null, kind: 'balance_adjustment', cleared: 'cleared',
      payee: 'Manual Balance Adjustment',
    })
    const [{ set_offbudget_balance: same }] = await asW<{ set_offbudget_balance: Record<string, unknown> }>(
      `select public.set_offbudget_balance($1, 1012345, '2026-10-31')`, [acc])
    expect(same).toEqual({ adjustment_id: null, adjustment: 0 })
  })

  test('refuses on-budget accounts', async () => {
    await expect(asW(`select public.set_offbudget_balance($1, 0, '2026-10-31')`, [W.current]))
      .rejects.toThrow(/on-budget; reconcile it instead/)
  })
})

describe('close_account (rules §10, §12)', () => {
  test('refuses a native balance; closes at zero; refuses a second close', async () => {
    const acc = await account('Close me', { balance: 2500 })
    await expect(asW(`select public.close_account($1)`, [acc])).rejects.toThrow(/balance of 2500 cents/)
    await add(acc, '2026-10-20', -2500)
    const [{ close_account: out }] = await asW<{ close_account: Record<string, unknown> }>(`select public.close_account($1)`, [acc])
    expect(out).toEqual({ fx_adjustment_id: null, fx_adjustment: 0 })
    expect(await balance(acc)).toMatchObject({ native: '0', budget: '0', closed: true })
    await expect(asW(`select public.close_account($1)`, [acc])).rejects.toThrow(/already closed/)
  })

  test('an off-budget foreign account at native zero writes its FX Adjustment with no category', async () => {
    const acc = await account('USD broker', { onBudget: false, currency: 'USD' })
    await add(acc, '2026-10-01', 10000) // 100.00 USD at 1.1000 = 90.91 EUR
    await add(acc, '2026-10-20', -10000) // at 1.0800 = 92.59 EUR
    expect(await balance(acc)).toMatchObject({ native: '0', budget: '-168' })
    const [{ close_account: out }] = await asW<{ close_account: Record<string, unknown> }>(
      `select public.close_account($1, '2026-10-21')`, [acc])
    expect(out).toMatchObject({ fx_adjustment: 168 })
    expect(await row(out.fx_adjustment_id as string)).toMatchObject({
      date: '2026-10-21', amount: '0', amount_budget: '168', overridden: true, category_id: null, kind: 'fx_adjustment',
      payee: 'FX Adjustment',
    })
    expect(await balance(acc)).toMatchObject({ native: '0', budget: '0', closed: true })
  })
})

describe('Realtime prerequisites (decision 10)', () => {
  test('the five Realtime tables log whole rows (replica identity full)', async () => {
    const rows = await pg<{ relname: string; relreplident: string }>(
      `select relname, relreplident from pg_class
       where relnamespace = 'public'::regnamespace and relname in ('assignments', 'transactions', 'transaction_lines',
                                                                    'sync_runs', 'alerts')
       order by relname`)
    expect(rows).toEqual(['alerts', 'assignments', 'sync_runs', 'transaction_lines', 'transactions']
      .map((relname) => ({ relname, relreplident: 'f' })))
  })
})

// Examples 23, 24 and 32: the RPC and the reference step must agree -------------------------------

type Snapshot = Record<string, unknown>

async function snapshot(l: Loaded, today: string): Promise<Snapshot> {
  return asUser(db, l.userId, async (tx: Transaction) => {
    const q = async (sql: string) => (await tx.query<Record<string, unknown>>(sql, [l.budgetId, today])).rows
    return {
      months: await q(`select to_char(month, 'YYYY-MM') as month, income::text, assigned_total::text, activity_total::text,
                              overspent::text, l::text, a::text, f::text, rta::text, over_assigned_months::text
                       from public.budget_months($1, '1900-01-01', '2999-12-01', $2)`),
      categories: await q(`select to_char(m.month, 'YYYY-MM') as month, coalesce(c.name, 'Uncategorised') as category,
                                  m.carry_in::text, m.assigned::text, m.activity::text, m.available::text
                           from public.category_months($1, '1900-01-01', '2999-12-01', $2) m
                           left join public.categories c on c.id = m.category_id order by 1, 2`),
      accounts: await q(`select account_name, balance_native::text, balance_budget::text, cleared_balance::text,
                                working_balance::text, closed
                         from public.account_balances($1, $2) order by account_name`),
      rows: await q(`select v.account_name, v.date::text, v.payee_name, v.category_name, v.amount::text,
                            v.amount_budget::text, v.cleared::text, v.kind::text, v.approved
                     from public.v_transactions v where v.budget_id = $1 and $2::date is not null
                     order by 1, 2, 5, 3, 7`),
    }
  })
}

async function viaRpc(l: Loaded, ops: Op[], today: string): Promise<Map<string, string>> {
  const refs = new Map<string, string>()
  const acc = (name: string) => {
    const id = l.accountId.get(name)
    if (!id) throw new Error(`unknown account ${name}`)
    return id
  }
  for (const o of ops) {
    await asUser(db, l.userId, async (tx) => {
      let out: Record<string, unknown>
      if (o.op === 'reconcile') {
        out = first((await tx.query<{ r: Record<string, unknown> }>(`select public.reconcile_account($1, $2, $3) as r`,
          [acc(o.account), cents(o.balance).toString(), today])).rows).r
        if (o.ref) refs.set(o.ref, out.adjustment_id as string)
      } else if (o.op === 'set_balance') {
        out = first((await tx.query<{ r: Record<string, unknown> }>(`select public.set_offbudget_balance($1, $2, $3) as r`,
          [acc(o.account), cents(o.balance).toString(), today])).rows).r
        if (o.ref) refs.set(o.ref, out.adjustment_id as string)
      } else if (o.op === 'close_account') {
        out = first((await tx.query<{ r: Record<string, unknown> }>(`select public.close_account($1, $2) as r`,
          [acc(o.account), o.date])).rows).r
        if (o.ref) refs.set(o.ref, out.fx_adjustment_id as string)
      } else {
        throw new Error(`no RPC for step ${o.op}`)
      }
    })
  }
  return refs
}

/** The step's stated numbers (months, accounts, rows) against the RPC-built budget. */
async function stated(l: Loaded, want: Expect, refs: Map<string, string>, today: string) {
  const snap = await snapshot(l, today)
  for (const [month, fields] of Object.entries(want.months ?? {})) {
    const got = (snap.months as Record<string, unknown>[]).find((m) => m.month === month)
    for (const [k, v] of Object.entries(fields)) expect({ month, [k]: euros(got?.[k] as string) }).toEqual({ month, [k]: v })
  }
  for (const [name, fields] of Object.entries(want.accounts ?? {})) {
    const got = (snap.accounts as Record<string, unknown>[]).find((a) => a.account_name === name)
    for (const [k, v] of Object.entries(fields)) {
      expect({ name, [k]: k === 'closed' ? got?.[k] : euros(got?.[k] as string) }).toEqual({ name, [k]: v })
    }
  }
  for (const [ref, fields] of Object.entries(want.rows ?? {})) {
    const id = refs.get(ref) ?? l.refs.get(ref)
    if (!id) throw new Error(`unknown ref ${ref}`)
    const got = first(await pg<Record<string, unknown>>(
      `select t.date::text, t.amount::text, t.amount_budget::text, t.cleared::text, c.name as category, t.kind::text
       from public.transactions t left join public.categories c on c.id = t.category_id where t.id = $1`, [id]))
    for (const [k, v] of Object.entries(fields)) {
      const g = k === 'amount' || k === 'amount_budget' ? euros(got[k] as string) : got[k]
      expect({ ref, [k]: g }).toEqual({ ref, [k]: v })
    }
  }
}

describe('Examples 23, 24 and 32 through the RPCs', () => {
  for (const stem of ['ex23-reconciliation', 'ex24-off-budget-balance-update', 'ex32-closing-a-foreign-account']) {
    test(stem, async () => {
      const fx = readFixtureFile(stem)
      const body = bodiesOf(fx)[0]![1]
      const [reference] = await loadFixture(db, fx)
      const [rpc] = await loadFixture(db, fx)
      let today = fx.today
      for (const step of body.steps ?? []) {
        today = step.today ?? today
        await runStep(db, reference!, step.do, today)
        const refs = await viaRpc(rpc!, step.do, today)
        expect(await snapshot(rpc!, today)).toEqual(await snapshot(reference!, today))
        await stated(rpc!, step.expect, refs, today)
      }
    })
  }
})
