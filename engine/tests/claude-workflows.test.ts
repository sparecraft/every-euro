// M5, what Claude Code's sessions rely on (docs/db-guide.md; data-model.md §4, §5): its writes
// are audited as claude:<role> and seen by the budget's members, v_transactions carries
// source_ref and auto_approved, and v_contributions answers "did both Household contributions
// arrive?". Everything is synthetic.
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { asClaude, asUser, freshDb } from './harness'
import { seedWorld, type BudgetIds, type World } from './seed'

let db: PGlite
let world: World
let H: BudgetIds
let W: BudgetIds
beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
  H = world.budgets.H
  W = world.budgets.W
})

const pg = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows
const asClaudeW = <T>(sql: string, params: unknown[] = []) =>
  asClaude(db, 'claude_m1', async (tx) => (await tx.query<T>(sql, params)).rows)

async function payee(budget: string, name: string): Promise<string> {
  const [r] = await pg<{ id: string }>(
    `insert into public.payees (budget_id, name) values ($1, $2)
     on conflict (budget_id, name) do update set name = excluded.name returning id`, [budget, name])
  return r.id
}

async function row(b: BudgetIds, fields: {
  account?: string; date: string; amount: number; category?: string | null; payee?: string | null; kind?: string
  approved?: boolean; source?: string | null; raw?: string | null
}): Promise<string> {
  const [r] = await pg<{ id: string }>(
    `insert into public.transactions (budget_id, account_id, date, amount, category_id, payee_id, kind, approved,
                                      import_source, bank_payee_raw, bank_status, cleared)
     values ($1, $2, $3, $4, $5, $6, coalesce($7, 'normal')::public.transaction_kind, $8, $9::public.import_source, $10,
             case when $9 is null then null else 'booked'::public.bank_status end, 'cleared')
     returning id`,
    [b.budget, fields.account ?? b.current, fields.date, fields.amount, fields.category ?? null,
     fields.payee === undefined ? null : fields.payee, fields.kind ?? null, fields.approved ?? false,
     fields.source ?? null, fields.raw ?? null])
  return r.id
}

describe("Claude's writes are audited (data-model.md §4)", () => {
  test("set_category by claude_m1 writes an audit row with actor 'claude:claude_m1'", async () => {
    const id = await row(H, { date: '2026-10-12', amount: -2500, raw: 'TESCO STORES 3297', source: 'csv' })
    await asClaudeW(`select public.set_category($1, $2)`, [id, H.rent])
    expect(await pg(`select category_id from public.transactions where id = $1`, [id])).toEqual([{ category_id: H.rent }])

    const audit = await pg<{ actor: string; table_name: string; action: string; new: unknown }>(
      `select actor, table_name, action, new from public.audit_log where row_key ->> 'id' = $1 and action = 'update'`, [id])
    expect(audit).toEqual([{ actor: 'claude:claude_m1', table_name: 'transactions', action: 'update',
      new: { category_id: H.rent } }])
    // both Household members see who did it, under Alice's name
    for (const who of ['w', 's'] as const) {
      const seen = await asUser(db, world.users[who], async (tx) => (await tx.query(
        `select actor, actor_name from public.v_audit where row_key ->> 'id' = $1 and action = 'update'`, [id])).rows)
      expect({ who, seen }).toEqual({ who, seen: [{ actor: 'claude:claude_m1', actor_name: 'w' }] })
    }
  })

  test('approve, add_payee_alias and apply_rules by Claude are recorded as claude:claude_m1 too', async () => {
    const a = await row(H, { date: '2026-10-13', amount: -1200, raw: 'LUAS TOPUP 99', source: 'csv' })
    const b = await row(H, { date: '2026-10-14', amount: -1200, raw: 'LUAS TOPUP 99', source: 'csv' })
    expect(await asClaudeW(`select public.approve(array[$1]::uuid[]) as n`, [a])).toEqual([{ n: 1 }])
    const [{ rule }] = await asClaudeW<{ rule: string }>(
      `select public.add_payee_alias($1, 'LUAS TOPUP', 'prefix', 'Luas', $2, true) as rule`, [H.budget, H.fun])
    // the rule takes b; any other waiting row of Household may change too (its clean payee name)
    const [{ n }] = await asClaudeW<{ n: number }>(`select public.apply_rules($1) as n`, [H.budget])
    expect(n).toBeGreaterThanOrEqual(1)

    const actors = await pg<{ what: string; actor: string }>(`
      select table_name || ':' || action || ':' || (case when row_key ->> 'id' = $1 then 'a' when row_key ->> 'id' = $2 then 'b'
             else 'rule' end) as what, actor
      from public.audit_log
      where row_key ->> 'id' in ($1, $2, $3) and not (action = 'insert' and row_key ->> 'id' <> $3)
      order by id`, [a, b, rule])
    expect(actors).toEqual([
      { what: 'transactions:update:a', actor: 'claude:claude_m1' },
      { what: 'payee_aliases:insert:rule', actor: 'claude:claude_m1' },
      { what: 'transactions:update:b', actor: 'claude:claude_m1' },
      { what: 'payee_aliases:update:rule', actor: 'claude:claude_m1' },
    ])
    expect(await pg(`select created_by from public.payee_aliases where id = $1`, [rule]))
      .toEqual([{ created_by: 'claude:claude_m1' }])
    expect(await pg(`select approved, category_id from public.transactions where id = $1`, [b]))
      .toEqual([{ approved: true, category_id: H.fun }])
  })
})

describe('v_transactions (M5 columns)', () => {
  test('source_ref and auto_approved are appended, so the app\'s named columns are untouched', async () => {
    const cols = await pg<{ attname: string }>(`
      select a.attname from pg_attribute a
      where a.attrelid = 'public.v_transactions'::regclass and a.attnum > 0 order by a.attnum`)
    expect(cols.slice(-5).map((c) => c.attname)).toEqual(['version', 'created_at', 'updated_at', 'source_ref', 'auto_approved'])
  })

  test('auto_approved is true for a row a rule approved, false for one a person approved', async () => {
    // an imported row inserted already approved is marked by the M4 trigger
    const byRule = await row(W, { date: '2026-10-15', amount: -800, raw: 'SPOTIFY P1234', source: 'csv', approved: true,
      category: W.fun })
    const byPerson = await row(W, { date: '2026-10-15', amount: -900, raw: 'CORNER SHOP', source: 'csv', category: W.fun })
    await asUser(db, world.users.w, (tx) => tx.query(`select public.approve(array[$1]::uuid[])`, [byPerson]))
    const rows = await asClaudeW<{ id: string; approved: boolean; auto_approved: boolean; marked: boolean }>(`
      select id, approved, auto_approved, coalesce(source_ref ? 'auto_approved', false) as marked
      from public.v_transactions where budget_id = $1 and id in ($2, $3) order by amount desc limit 2`,
      [W.budget, byRule, byPerson])
    expect(rows).toEqual([
      { id: byRule, approved: true, auto_approved: true, marked: true },
      { id: byPerson, approved: true, auto_approved: false, marked: false },
    ])
  })
})

describe('v_contributions (M5)', () => {
  test('Household inflows to Ready to Assign per payee and month; starting balances, refunds and transfers stay out', async () => {
    const wen = await payee(H.budget, 'Alice')
    const ste = await payee(H.budget, 'Bob')
    await row(H, { date: '2026-11-01', amount: 75000, category: H.inflow, payee: wen, approved: true })
    await row(H, { date: '2026-11-04', amount: 60000, category: H.inflow, payee: ste, approved: true })
    await row(H, { date: '2026-11-20', amount: 15000, category: H.inflow, payee: ste, approved: true })
    // not contributions: a starting balance, a refund to a category, an off-budget inflow
    await row(H, { account: H.savings, date: '2026-11-02', amount: 5000, category: H.inflow, kind: 'starting_balance' })
    await row(H, { date: '2026-11-03', amount: 1999, category: H.fun, payee: wen })
    await row(H, { account: H.brokerage, date: '2026-11-05', amount: 50000, payee: ste })

    for (const role of ['claude_m1', 'claude_m2']) {
      const rows = await asClaude(db, role, async (tx) => (await tx.query(`
        select payee_name, transactions, total::int, first_date::text, last_date::text
        from public.v_contributions where budget_id = $1 and month = '2026-11-01' order by payee_name`, [H.budget])).rows)
      expect({ role, rows }).toEqual({ role, rows: [
        { payee_name: 'Alice', transactions: 1, total: 75000, first_date: '2026-11-01', last_date: '2026-11-01' },
        { payee_name: 'Bob', transactions: 2, total: 75000, first_date: '2026-11-04', last_date: '2026-11-20' },
      ] })
    }
    // a personal budget's view shows only that budget's inflows, and only to its own person
    const mine = await asClaudeW<{ b: string }>(`select distinct budget_id::text as b from public.v_contributions`)
    expect(mine.map((r) => r.b).sort()).toEqual([W.budget, H.budget].sort())
  })

  test('an inflow split line counts, the split parent once', async () => {
    const wen = await payee(H.budget, 'Alice')
    await db.transaction(async (tx) => {
      // a split and its lines in one transaction: the lines must sum to the parent at commit
      const { rows: [{ id }] } = await tx.query<{ id: string }>(
        `insert into public.transactions (budget_id, account_id, date, amount, is_split, payee_id, cleared, approved)
         values ($1, $2, '2026-12-01', 80000, true, $3, 'cleared', true) returning id`, [H.budget, H.current, wen])
      await tx.query(
        `insert into public.transaction_lines (transaction_id, budget_id, amount, amount_budget, category_id, sort_order)
         values ($1, $2, 70000, 70000, $3, 0), ($1, $2, 10000, 10000, $4, 1)`, [id, H.budget, H.inflow, H.fun])
    })
    const rows = await pg(`select payee_name, transactions, total::int from public.v_contributions
                           where budget_id = $1 and month = '2026-12-01'`, [H.budget])
    expect(rows).toEqual([{ payee_name: 'Alice', transactions: 1, total: 70000 }])
  })
})
