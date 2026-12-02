// Offline adds (migration 20261023140000; data-model.md §4 "p_client_id"): a row or a transfer
// entered on the phone without a connection is sent again until an answer arrives, so the app
// names it itself. The same p_client_id sent twice leaves one row; a retry after the account was
// closed, or after the row was edited or deleted, answers with the id and changes nothing;
// another budget's id is refused without saying whose it is; without p_client_id both writers
// behave as before. Claude still cannot call either.
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { asClaude, asUser, freshDb } from './harness'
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
const failure = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    return e as Error & { code?: string }
  }
  throw new Error('expected a failure')
}
let n = 0
/** A fresh client id, as the app's crypto.randomUUID() gives. */
const clientId = () => `0000000${(++n).toString(16)}`.slice(-8) + '-aaaa-4aaa-8aaa-' + '0'.repeat(12)

async function addWith(id: string | null, accountId: string, amount: number, extra: { payee?: string; category?: string | null; date?: string } = {}) {
  const [{ add_transaction: out }] = await asW<{ add_transaction: string }>(
    `select public.add_transaction($1, $2, $3, p_payee => $4, p_category => $5, p_client_id => $6)`,
    [accountId, extra.date ?? '2026-10-20', amount, extra.payee ?? 'Corner Shop', extra.category ?? null, id])
  return out
}
const rowsWith = (id: string) => pg<{ id: string; amount: string; deleted: boolean; version: number; memo: string | null }>(
  `select id, amount::text, deleted_at is not null as deleted, version, memo from public.transactions where id = $1`, [id])
async function transferWith(id: string | null, amount = 2500) {
  const [{ save_transfer: out }] = await asW<{ save_transfer: string }>(
    `select public.save_transfer($1, null, '2026-10-20', $2, $3, $4, p_client_id => $5)`, [W.budget, W.current, W.savings, amount, id])
  return out
}
const sidesOf = (transferId: string) => pg<{ account_id: string; amount: string }>(
  `select account_id, amount::text from public.transactions where transfer_id = $1 and deleted_at is null order by amount`, [transferId])

describe('add_transaction with p_client_id', () => {
  test('the id becomes the row\'s id; sent twice, one row', async () => {
    const id = clientId()
    expect(await addWith(id, W.current, -450, { category: W.fun })).toBe(id)
    expect(await addWith(id, W.current, -450, { category: W.fun })).toBe(id)
    const rows = await rowsWith(id)
    expect(rows).toEqual([{ id, amount: '-450', deleted: false, version: 1, memo: null }])
    expect(await pg(`select 1 from public.transactions where account_id = $1 and amount = -450 and deleted_at is null`, [W.current]))
      .toHaveLength(1)
  })

  test('a retry changes nothing: not the amount sent, not an edit made since, not a delete', async () => {
    const id = clientId()
    await addWith(id, W.current, -1200)
    await asW(`select public.update_transaction($1, 1, $2, '2026-10-20', -1300, 'Corner Shop', null, 'edited', 'uncleared')`, [id, W.current])
    expect(await addWith(id, W.current, -9999)).toBe(id)
    expect(await rowsWith(id)).toEqual([{ id, amount: '-1300', deleted: false, version: 2, memo: 'edited' }])
    await asW(`select public.delete_transaction($1, 2)`, [id])
    expect(await addWith(id, W.current, -1200)).toBe(id)
    expect((await rowsWith(id))[0]).toMatchObject({ deleted: true })
  })

  test('a retry still answers after the account was closed in between', async () => {
    const [{ open_account: acc }] = await asW<{ open_account: string }>(
      `select public.open_account($1, 'Tram pass', 'cash', true, '2026-10-01', 0)`, [W.budget])
    const id = clientId()
    await addWith(id, acc, -300)
    await addWith(null, acc, 300)
    await asW(`select public.close_account($1, '2026-10-31')`, [acc])
    expect(await addWith(id, acc, -300)).toBe(id)
    await expect(addWith(clientId(), acc, -300)).rejects.toThrow(/is closed/)
  })

  test('an id of another budget\'s row is refused (23505) and changes nothing', async () => {
    const theirs = clientId()
    await asS(`select public.add_transaction($1, '2026-10-20', -700, p_client_id => $2)`, [S.current, theirs])
    const e = await failure(addWith(theirs, W.current, -700))
    expect({ code: e.code, message: e.message }).toEqual({ code: '23505', message: 'that id is taken' })
    expect(await pg(`select budget_id from public.transactions where id = $1`, [theirs])).toEqual([{ budget_id: S.budget }])
  })

  test('validation runs as before for a new id; a refused add leaves no row, so the same id may be sent again', async () => {
    const id = clientId()
    await expect(addWith(id, W.brokerage, -100, { category: W.fun })).rejects.toThrow(/off-budget accounts have no category/)
    expect(await rowsWith(id)).toEqual([])
    expect(await addWith(id, W.brokerage, -100)).toBe(id)
  })

  test('without p_client_id every call adds a row, as before', async () => {
    const a = await addWith(null, W.current, -55)
    const b = await addWith(null, W.current, -55)
    expect(a).not.toBe(b)
  })

  test('a split added offline: add with the id, then save_split; both sent again leave one row with its lines', async () => {
    const id = clientId()
    const lines = JSON.stringify([{ amount: -2000, category_id: W.fun }, { amount: -1000, category_id: W.rent }])
    for (let i = 0; i < 2; i++) {
      await addWith(id, W.current, -3000)
      await asW(`select public.save_split($1, $2::jsonb)`, [id, lines])
    }
    expect(await rowsWith(id)).toHaveLength(1)
    expect(await pg(`select amount::text, category_id from public.transaction_lines where transaction_id = $1 order by sort_order, amount`, [id]))
      .toEqual([{ amount: '-2000', category_id: W.fun }, { amount: '-1000', category_id: W.rent }])
  })

  test('the probe the app makes (no account, no date, no amount) refuses with 22004 and writes nothing', async () => {
    const before = await pg<{ n: number }>(`select count(*)::int as n from public.transactions`)
    const e = await failure(asW(`select public.add_transaction(null, null, null, p_client_id => null)`))
    expect(e.code).toBe('22004')
    expect(await pg(`select count(*)::int as n from public.transactions`)).toEqual(before)
  })
})

describe('save_transfer with p_client_id', () => {
  test('the id becomes the transfer\'s; sent twice, one transfer with two sides', async () => {
    const id = clientId()
    expect(await transferWith(id)).toBe(id)
    expect(await transferWith(id)).toBe(id)
    expect(await pg(`select id from public.transfers where id = $1`, [id])).toHaveLength(1)
    expect(await sidesOf(id)).toEqual([{ account_id: W.current, amount: '-2500' }, { account_id: W.savings, amount: '2500' }])
  })

  test('a retry after an edit changes nothing; an edit ignores p_client_id', async () => {
    const id = clientId()
    await transferWith(id, 1000)
    await asW(`select public.save_transfer($1, $2, '2026-10-21', $3, $4, 1500, p_client_id => $5)`,
      [W.budget, id, W.current, W.savings, clientId()])
    expect(await transferWith(id, 1000)).toBe(id)
    expect(await sidesOf(id)).toEqual([{ account_id: W.current, amount: '-1500' }, { account_id: W.savings, amount: '1500' }])
  })

  test('another budget\'s transfer id is refused (23505); without p_client_id each call is a new transfer', async () => {
    const theirs = clientId()
    await asS(`select public.save_transfer($1, null, '2026-10-20', $2, $3, 800, p_client_id => $4)`, [S.budget, S.current, S.savings, theirs])
    const e = await failure(transferWith(theirs))
    expect(e.code).toBe('23505')
    expect(await transferWith(null)).not.toBe(await transferWith(null))
  })
})

describe('who may call them', () => {
  test('Claude cannot execute either; the old signatures are gone', async () => {
    await expect(asClaude(db, 'claude_m1', (tx) => tx.query(
      `select public.add_transaction($1, '2026-10-20', -100, p_client_id => $2)`, [W.current, clientId()]))).rejects.toThrow(/permission denied/)
    await expect(asClaude(db, 'claude_m1', (tx) => tx.query(
      `select public.save_transfer($1, null, '2026-10-20', $2, $3, 100, p_client_id => $4)`, [W.budget, W.current, W.savings, clientId()])))
      .rejects.toThrow(/permission denied/)
    const fns = await pg<{ args: string }>(`select pg_get_function_identity_arguments(oid) as args from pg_proc
      where proname in ('add_transaction', 'save_transfer') and pronamespace = 'public'::regnamespace`)
    expect(fns).toHaveLength(2)
    for (const f of fns) expect(f.args).toMatch(/p_client_id uuid$/)
  })
})
