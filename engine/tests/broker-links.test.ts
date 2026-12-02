// Broker links and the broker-balances job's SQL (M6; docs/bank-sync.md §10; budget-rules.md §9;
// data-model.md §3–§4): a person links an off-budget account of their own budget to their own
// Trading 212 key name, once per account; a key name another person uses is refused; the owner
// removes the link; the job lists the links with their balances and records a changed balance as
// one adjustment with no category, the run and the link's state. Every row here is invented.
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { asClaude, asUser, freshDb, rpcAsService } from './harness'
import { seedWorld, type BudgetIds, type World } from './seed'

let db: PGlite
let world: World
let W: BudgetIds
let S: BudgetIds
let H: BudgetIds
let X: BudgetIds
beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
  ;({ W, S, H, X } = world.budgets)
})

const pg = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows
const as = async <T>(user: string, sql: string, params: unknown[] = []) =>
  asUser(db, user, async (tx) => (await tx.query<T>(sql, params)).rows)
const failure = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    return e as Error & { code?: string }
  }
  throw new Error('expected a failure')
}
const svc = <T = unknown>(name: string, args: Record<string, unknown>) => rpcAsService<T>(db, name, args)

let n = 0
async function investment(user: string, budget: string, onBudget = false) {
  n += 1
  return (await as<{ id: string }>(user, `select public.open_account($1, $2, 'investment', $3, '2026-10-01', 0) as id`,
    [budget, `Invest ${n}`, onBudget]))[0]!.id
}
const link = (user: string, account: string, prefix: string, owner?: string) => as<{ id: string; owner_user_id: string }>(user,
  owner
    ? `insert into public.broker_links (account_id, provider, secret_prefix, owner_user_id) values ($1, 'trading212', $2, $3) returning id, owner_user_id`
    : `insert into public.broker_links (account_id, provider, secret_prefix) values ($1, 'trading212', $2) returning id, owner_user_id`,
  owner ? [account, prefix, owner] : [account, prefix])

describe('linking an account (the owner, in the app)', () => {
  test('a person links an off-budget account of their budget to their own key name; the owner is the caller', async () => {
    const acc = await investment(world.users.w, W.budget)
    const [row] = await link(world.users.w, acc, 'T212_1')
    expect(row!.owner_user_id).toBe(world.users.w)
    const seen = await as<{ id: string; last_balance_at: string | null }>(world.users.w,
      `select id, last_balance_at from public.broker_links where account_id = $1`, [acc])
    expect(seen).toEqual([{ id: row!.id, last_balance_at: null }])
    // one link per account
    expect((await failure(link(world.users.w, acc, 'T212_1'))).message).toMatch(/broker_links_account/)
    // Bob does not see it
    expect(await as(world.users.s, `select id from public.broker_links where account_id = $1`, [acc])).toEqual([])
  })

  test('refused: another key name, someone else as owner, an on-budget or closed account, another budget, a provider', async () => {
    const acc = await investment(world.users.w, W.budget)
    const shared = await investment(world.users.w, H.budget)
    for (const [sql, params, error] of [
      [`insert into public.broker_links (account_id, provider, secret_prefix) values ($1, 'trading212', 'T212_X')`, [acc], /row-level security|another person's link/],
      [`insert into public.broker_links (account_id, provider, secret_prefix) values ($1, 'trading212', 'SUPABASE_SERVICE_ROLE')`, [acc], /row-level security|secret_prefix/],
      [`insert into public.broker_links (account_id, provider, secret_prefix) values ($1, 'degiro', 'T212_1')`, [acc], /row-level security|provider/],
      [`insert into public.broker_links (account_id, provider, secret_prefix, owner_user_id) values ($1, 'trading212', 'T212_2', $2)`,
        [shared, world.users.s], /row-level security/],
    ] as [string, unknown[], RegExp][]) {
      await expect(as(world.users.w, sql, params), sql).rejects.toThrow(error)
    }
    const onBudget = await investment(world.users.w, W.budget, true)
    expect((await failure(link(world.users.w, onBudget, 'T212_1'))).message).toMatch(/open off-budget account in a budget its owner belongs to/)
    const closed = await investment(world.users.w, W.budget)
    await as(world.users.w, `select public.close_account($1, '2026-10-20')`, [closed])
    expect((await failure(link(world.users.w, closed, 'T212_1'))).code).toBe('42501')
    // X's account: not in a budget w belongs to
    expect((await failure(link(world.users.w, X.brokerage, 'T212_1'))).code).toBe('42501')
    // the seed's postgres rows name T212_X; the check allows only T212_ names
    await expect(pg(`update public.broker_links set secret_prefix = 'EB_PRIVATE_KEY_1_B64' where account_id = $1`, [W.brokerage]))
      .rejects.toThrow(/broker_links_secret_prefix/)
  })

  test('a key name belongs to one person: Bob cannot link Alice\'s, even into Household', async () => {
    const hw = await investment(world.users.w, H.budget)
    await link(world.users.w, hw, 'T212_1')
    const hs = await investment(world.users.s, H.budget)
    const e = await failure(link(world.users.s, hs, 'T212_1'))
    expect([e.code, e.message]).toEqual(['42501', expect.stringMatching(/belongs to another person's link/)])
    const [own] = await link(world.users.s, hs, 'T212_2')
    expect(own!.owner_user_id).toBe(world.users.s)
  })

  test('the owner removes a link; nobody else can; Claude cannot link or remove', async () => {
    const acc = await investment(world.users.w, W.budget)
    const [row] = await link(world.users.w, acc, 'T212_1')
    expect((await failure(as(world.users.s, `select public.delete_broker_link($1)`, [row!.id]))).code).toBe('P0002')
    expect(await as(world.users.w, `select public.delete_broker_link($1) as r`, [row!.id])).toEqual([{ r: true }])
    expect(await pg(`select count(*)::int as n from public.broker_links where id = $1`, [row!.id])).toEqual([{ n: 0 }])
    await expect(asClaude(db, 'claude_m1', (tx) => tx.query(`select public.delete_broker_link($1)`, [row!.id])))
      .rejects.toThrow(/permission denied/)
    await expect(asClaude(db, 'claude_m1', (tx) => tx.query(
      `insert into public.broker_links (account_id, provider, secret_prefix) values ($1, 'trading212', 'T212_1')`, [acc])))
      .rejects.toThrow(/permission denied/)
  })
})

describe('the job (service role)', () => {
  test('broker_begin() starts a run and lists each link of an open off-budget account with its balance', async () => {
    await as(world.users.w, `select public.set_offbudget_balance($1, 12345, '2026-10-10')`, [W.brokerage])
    const out = await svc<{ run_id: string; links: Record<string, unknown>[] }>('broker_begin', { p_today: '2026-10-22' })
    const mine = out.links.find((l) => l.account_id === W.brokerage)
    expect(mine).toMatchObject({ secret_prefix: 'T212_X', currency: 'EUR', balance: 12345 })
    expect(out.links.find((l) => l.account_id === S.brokerage)).toMatchObject({ balance: 0 })
    expect(await pg(`select job, status::text, connection_id from public.sync_runs where id = $1`, [out.run_id]))
      .toEqual([{ job: 'broker-balances', status: 'running', connection_id: null }])
    await svc('broker_finish', { p_run: out.run_id, p_status: 'ok', p_error_code: null })
  })

  test('broker_store_balance(): one adjustment for a changed value, none for the same one; the link and run record it', async () => {
    const { run_id: run, links } = await svc<{ run_id: string; links: { link_id: string; account_id: string }[] }>(
      'broker_begin', { p_today: '2026-10-22' })
    const l = links.find((x) => x.account_id === S.brokerage)!
    const first = await svc<Record<string, unknown>>('broker_store_balance',
      { p_run: run, p_link: l.link_id, p_balance: 523457, p_as_of: '2026-10-22' })
    expect(first).toMatchObject({ account_id: S.brokerage, adjustment: 523457 })
    const same = await svc<Record<string, unknown>>('broker_store_balance',
      { p_run: run, p_link: l.link_id, p_balance: 523457, p_as_of: '2026-10-22' })
    expect(same).toMatchObject({ adjustment: 0, adjustment_id: null })
    const rows = await pg<Record<string, unknown>>(
      `select t.amount::int, t.category_id, t.kind::text, t.import_source::text as source, t.cleared::text, t.approved,
              p.name as payee, t.date::text
       from public.transactions t left join public.payees p on p.id = t.payee_id
       where t.account_id = $1 and t.deleted_at is null`, [S.brokerage])
    expect(rows).toEqual([{ amount: 523457, category_id: null, kind: 'balance_adjustment', source: 'broker_api', cleared: 'cleared',
      approved: true, payee: 'Trading 212 Balance', date: '2026-10-22' }])
    await svc('broker_note_error', { p_run: run, p_link: l.link_id, p_error_code: 't212_rate_limited' })
    expect(await pg(`select last_error_code from public.broker_links where id = $1`, [l.link_id])).toEqual([{ last_error_code: 't212_rate_limited' }])
    await svc('broker_store_balance', { p_run: run, p_link: l.link_id, p_balance: 500000, p_as_of: '2026-10-22' })
    const [state] = await pg<{ last_error_code: string | null; set: boolean }>(
      `select last_error_code, last_balance_at is not null as set from public.broker_links where id = $1`, [l.link_id])
    expect(state).toEqual({ last_error_code: null, set: true })
    expect(Number((await pg<{ b: string }>(`select sum(amount)::text as b from public.transactions where account_id = $1`, [S.brokerage]))[0]!.b))
      .toBe(500000)
    await svc('broker_finish', { p_run: run, p_status: 'partial', p_error_code: 't212_rate_limited' })
    expect(await pg(`select status::text, error_code, rows_new, rows_updated, finished_at is not null as done from public.sync_runs where id = $1`, [run]))
      .toEqual([{ status: 'partial', error_code: 't212_rate_limited', rows_new: 2, rows_updated: 3, done: true }])
    // the run has ended: no more writes under it
    await expect(svc('broker_store_balance', { p_run: run, p_link: l.link_id, p_balance: 1, p_as_of: '2026-10-22' }))
      .rejects.toThrow(/no running broker-balances run/)
    // the audit names the job
    const actors = await pg<{ actor: string }>(
      `select distinct actor from public.audit_log where table_name = 'transactions' and budget_id = $1 and new ->> 'import_source' = 'broker_api'`,
      [S.budget])
    expect(actors).toEqual([{ actor: 'service:broker-balances' }])
  })

  test('the steps are the service role\'s alone', async () => {
    for (const sql of [`select public.broker_begin('2026-10-22')`, `select public.broker_finish(gen_random_uuid(), 'ok', null)`]) {
      await expect(as(world.users.w, sql)).rejects.toThrow(/permission denied/)
      await expect(asClaude(db, 'claude_m1', (tx) => tx.query(sql))).rejects.toThrow(/permission denied/)
    }
  })
})
