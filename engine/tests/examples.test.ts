// One test per budget-rules.md example: every fixtures/ex<NN>-<slug>.json is loaded into its
// own budget(s) and the numbers it states are compared with budget_months(),
// category_months() and account_balances(), called as the budget's member through the access
// path the app uses; then each step the example describes runs and its numbers are compared.
// The §2 invariant is checked for every month after every phase.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import {
  ACCOUNT_FIELDS, CATEGORY_FIELDS, CATEGORY_MONEY, MONTH_FIELDS, NET_WORTH_FIELDS, ROW_FIELDS,
  bodiesOf, cents, euros, fixturesDir, loadFixture, micro, rateString, runStep,
  type Expect, type Fixture, type Loaded,
} from './fixture'
import { asAnon, asUser, createUser, freshDb } from './harness'

const fixtures = readdirSync(fixturesDir)
  .filter((f) => /^ex\d{2}-[a-z0-9-]+\.json$/.test(f))
  .sort()
  .map((file) => ({ file, fx: JSON.parse(readFileSync(join(fixturesDir, file), 'utf8')) as Fixture }))

const ALL_FROM = '1900-01-01'
const ALL_TO = '2999-12-01'

let db: PGlite
beforeAll(async () => {
  db = await freshDb()
})

type Row = Record<string, string | number | boolean | string[] | null>

/** Everything the engine says about a budget, read as its member. */
async function engine(l: Loaded, today: string) {
  return asUser(db, l.userId, async (tx) => {
    const months = await tx.query<Row>(
      `select to_char(m.month, 'YYYY-MM') as month, m.income::text, m.assigned_total::text,
              m.activity_total::text, m.overspent::text, m.l::text, m.a::text, m.f::text, m.rta::text,
              array(select to_char(x, 'YYYY-MM') from unnest(m.over_assigned_months) x) as over_assigned_months
       from public.budget_months($1, $2, $3, $4) m`,
      [l.budgetId, ALL_FROM, ALL_TO, today],
    )
    const categories = await tx.query<Row>(
      `select c.category_id, to_char(c.month, 'YYYY-MM') as month, c.carry_in::text, c.assigned::text,
              c.activity::text, c.available::text, c.needed::text, c.underfunded::text, c.progress, c.state,
              c.target_amount::text, c.funded::text, to_char(c.due_month, 'YYYY-MM') as due_month, c.months_left
       from public.category_months($1, $2, $3, $4) c`,
      [l.budgetId, ALL_FROM, ALL_TO, today],
    )
    const accounts = await tx.query<Row>(
      `select b.account_id, b.balance_native::text, b.balance_budget::text, b.cleared_balance::text,
              b.working_balance::text, b.closed
       from public.account_balances($1, $2) b`,
      [l.budgetId, today],
    )
    const netWorth = await tx.query<Row>(
      `select n.account_id, n.balance_native::text, n.balance_budget::text, n.indicative::text, n.unrealised::text
       from public.v_net_worth n where n.budget_id = $1`,
      [l.budgetId],
    )
    return { months: months.rows, categories: categories.rows, accounts: accounts.rows, netWorth: netWorth.rows }
  })
}

const money = (v: unknown) => (v === null || v === undefined ? v : euros(v as string))

function pick<K extends string>(file: string, what: string, fields: readonly K[], want: object, row: Row | undefined,
                                convert: (k: K, v: unknown) => unknown) {
  return Object.fromEntries(
    Object.keys(want).map((k) => {
      if (!fields.includes(k as K)) throw new Error(`${file}: unknown ${what} field ${k}`)
      return [k, row === undefined ? 'missing' : convert(k as K, row[k])]
    }),
  )
}

async function check(file: string, l: Loaded, want: Expect, today: string, invariant: boolean) {
  const got = await engine(l, today)
  const byMonth = new Map(got.months.map((m) => [m.month as string, m]))

  if (want.months) {
    const gotMonths: Expect['months'] = {}
    for (const [month, w] of Object.entries(want.months)) {
      gotMonths[month] = pick(file, 'month', MONTH_FIELDS, w, byMonth.get(month), (k, v) =>
        k === 'over_assigned_months' ? v : money(v))
    }
    expect({ budget: l.name, months: gotMonths }).toEqual({ budget: l.name, months: want.months })
  }

  if (want.categories) {
    const gotCats: NonNullable<Expect['categories']> = {}
    for (const [month, perCategory] of Object.entries(want.categories)) {
      gotCats[month] = {}
      for (const [name, w] of Object.entries(perCategory)) {
        const row = got.categories.find(
          (c) => c.month === month && l.categoryName.get(c.category_id as string | null) === name,
        )
        if (w === null) {
          gotCats[month][name] = row ? { present: true } : null
          continue
        }
        gotCats[month][name] = pick(file, 'category', CATEGORY_FIELDS, w, row, (k, v) =>
          (CATEGORY_MONEY as readonly string[]).includes(k) ? money(v) : v)
      }
    }
    expect({ budget: l.name, categories: gotCats }).toEqual({ budget: l.name, categories: want.categories })
  }

  if (want.accounts) {
    const gotAccounts: NonNullable<Expect['accounts']> = {}
    for (const [name, w] of Object.entries(want.accounts)) {
      const row = got.accounts.find((a) => l.accountName.get(a.account_id as string) === name)
      gotAccounts[name] = pick(file, 'account', ACCOUNT_FIELDS, w, row, (k, v) => (k === 'closed' ? v : money(v)))
    }
    expect({ budget: l.name, accounts: gotAccounts }).toEqual({ budget: l.name, accounts: want.accounts })
  }

  if (want.net_worth) {
    const gotNet: NonNullable<Expect['net_worth']> = {}
    for (const [name, w] of Object.entries(want.net_worth)) {
      const row = got.netWorth.find((a) => l.accountName.get(a.account_id as string) === name)
      gotNet[name] = pick(file, 'net worth', NET_WORTH_FIELDS, w, row, (_k, v) => money(v))
    }
    expect({ budget: l.name, net_worth: gotNet }).toEqual({ budget: l.name, net_worth: want.net_worth })
  }

  if (want.rows) {
    const gotRows: NonNullable<Expect['rows']> = {}
    for (const [ref, w] of Object.entries(want.rows)) {
      const id = l.refs.get(ref)
      if (!id) throw new Error(`${file}: unknown ref ${ref}`)
      const { rows } = await db.query<Row>(
        `select t.date::text, t.amount::text, t.amount_budget::text, t.fx_rate_micro::text as fx_rate, t.cleared::text,
                coalesce(c.name, null) as category, t.kind::text, t.deleted_at is not null as deleted
         from public.transactions t left join public.categories c on c.id = t.category_id where t.id = $1`,
        [id],
      )
      gotRows[ref] = pick(file, 'row', ROW_FIELDS, w, rows[0], (k, v) =>
        k === 'amount' || k === 'amount_budget' ? money(v)
          : k === 'fx_rate' ? (v === null ? null : rateString(v as string))
          : v)
    }
    expect({ budget: l.name, rows: gotRows }).toEqual({ budget: l.name, rows: want.rows })
  }

  if (want.account_rows) {
    const gotStates: NonNullable<Expect['account_rows']> = {}
    for (const [name, w] of Object.entries(want.account_rows)) {
      const { rows } = await db.query<{ cleared: string; n: number }>(
        `select cleared::text, count(*)::int as n from public.transactions
         where account_id = $1 and deleted_at is null group by cleared`,
        [l.accountId.get(name)],
      )
      const counts = Object.fromEntries(rows.map((r) => [r.cleared, r.n]))
      gotStates[name] = Object.fromEntries(Object.keys(w).map((k) => [k, counts[k] ?? 0]))
    }
    expect({ budget: l.name, account_rows: gotStates }).toEqual({ budget: l.name, account_rows: want.account_rows })
  }

  // Invariant (rules §2): Σ on-budget balances (budget currency) through m = L(m) + Σ available(c, m).
  if (invariant) {
    const { rows } = await db.query<{ month: string; balance: string }>(
      `select to_char(m, 'YYYY-MM') as month,
              coalesce(sum(t.amount_budget) filter (where t.date < m + interval '1 month'), 0)::text as balance
       from unnest($2::date[]) m
       cross join public.transactions t join public.accounts a on a.id = t.account_id
       where t.budget_id = $1 and a.on_budget and t.deleted_at is null
       group by m`,
      [l.budgetId, got.months.map((m) => `${m.month}-01`)],
    )
    const balance = new Map(rows.map((r) => [r.month, BigInt(r.balance)]))
    const gotInv = got.months.map((m) => ({
      month: m.month,
      balance: euros(balance.get(m.month as string) ?? 0n),
    }))
    const wantInv = got.months.map((m) => ({
      month: m.month,
      balance: euros(
        BigInt(m.l as string) +
          got.categories.filter((c) => c.month === m.month).reduce((s, c) => s + BigInt(c.available as string), 0n),
      ),
    }))
    expect({ budget: l.name, invariant: gotInv }).toEqual({ budget: l.name, invariant: wantInv })
  }
}

async function arithmetic(fx: Fixture) {
  const a = fx.arithmetic!
  for (const [num, den, want] of a.round_div ?? []) {
    const { rows } = await db.query<{ v: string }>(`select private.round_div($1::numeric, $2::numeric)::text as v`, [
      cents(num).toString(), den,
    ])
    expect({ op: `${num} ÷ ${den}`, got: euros(rows[0].v) }).toEqual({ op: `${num} ÷ ${den}`, got: want })
  }
  for (const [amount, rate, want] of a.to_budget ?? []) {
    const { rows } = await db.query<{ v: string }>(`select private.to_budget($1, $2)::text as v`, [
      cents(amount).toString(), micro(rate).toString(),
    ])
    expect({ op: `${amount} ÷ ${rate}`, got: euros(rows[0].v) }).toEqual({ op: `${amount} ÷ ${rate}`, got: want })
  }
  for (const [num, den, want] of a.pct ?? []) {
    const { rows } = await db.query<{ v: number }>(`select private.pct($1::numeric, $2::numeric) as v`, [
      cents(num).toString(), cents(den).toString(),
    ])
    expect({ op: `${num} / ${den}`, got: rows[0].v }).toEqual({ op: `${num} / ${den}`, got: want })
  }
}

describe('budget-rules examples', () => {
  test('there is one fixture per example, 1 to 56', () => {
    expect(fixtures.map((f) => f.fx.example)).toEqual(Array.from({ length: 56 }, (_, i) => i + 1))
    for (const { file, fx } of fixtures) expect(file.slice(2, 4)).toBe(String(fx.example).padStart(2, '0'))
  })

  for (const { file, fx } of fixtures) {
    test(`Example ${fx.example}: ${fx.title} (${file})`, async () => {
      if (fx.arithmetic) await arithmetic(fx)
      const bodies = bodiesOf(fx)
      const loaded = await loadFixture(db, fx)
      for (const [i, [, body]] of bodies.entries()) {
        const l = loaded[i]
        let today = fx.today ?? body.today
        if (!today) throw new Error(`${file}: no today`)
        if (body.expect) await check(file, l, body.expect, today, fx.invariant !== false)
        for (const step of body.steps ?? []) {
          today = step.today ?? today
          await runStep(db, l, step.do, today)
          try {
            await check(file, l, step.expect, today, fx.invariant !== false)
          } catch (e) {
            ;(e as Error).message = `step "${step.title}": ${(e as Error).message}`
            throw e
          }
        }
      }
    })
  }
})

describe('engine access', () => {
  test('a non-member is refused, anon cannot call the engine at all', async () => {
    const [loaded] = await loadFixture(db, fixtures[0].fx)
    const outsider = await createUser(db, 'outsider@example.test')
    for (const call of [
      `select * from public.budget_months($1, '2027-01-01', '2027-12-01', '2027-01-31')`,
      `select * from public.category_months($1, '2027-01-01', '2027-12-01', '2027-01-31')`,
      `select * from public.account_balances($1, '2027-01-31')`,
      `select * from public.budget_months($1, '2027-01-01', '2027-12-01')`,
    ]) {
      await expect(asUser(db, outsider, (tx) => tx.query(call, [loaded.budgetId]))).rejects.toThrow(/not a member/)
      await expect(asAnon(db, (tx) => tx.query(call, [loaded.budgetId]))).rejects.toThrow(/permission denied/)
    }
  })

  test('months after last_month come back when asked, up to 12 past the current month, changing nothing', async () => {
    // Example 8: Fixture A with March over-assigned, so last_month is 2027-03
    const [loaded] = await loadFixture(db, fixtures.find((f) => f.fx.example === 8)!.fx)
    const months = (to: string) => asUser(db, loaded.userId, async (tx) => (await tx.query<Row>(
      `select to_char(m.month, 'YYYY-MM') as month, m.income::text, m.assigned_total::text, m.l::text, m.a::text,
              m.rta::text, array(select to_char(x, 'YYYY-MM') from unnest(m.over_assigned_months) x) as over
       from public.budget_months($1, '1900-01-01', $2, '2027-02-15') m order by m.month`, [loaded.budgetId, to])).rows)
    const available = (to: string) => asUser(db, loaded.userId, async (tx) => (await tx.query<Row>(
      `select to_char(c.month, 'YYYY-MM') as month, sum(c.available)::text as available
       from public.category_months($1, '1900-01-01', $2, '2027-02-15') c group by c.month order by c.month`,
      [loaded.budgetId, to])).rows)

    const rule = await months('2027-03-01')
    expect(rule.map((m) => m.month)).toEqual(['2027-01', '2027-02', '2027-03'])
    expect(rule[0].over).toEqual(['2027-03'])
    const asked = await months('2027-06-01')
    expect(asked.slice(0, 3)).toEqual(rule)
    expect(asked.slice(3)).toEqual(['2027-04', '2027-05', '2027-06'].map((month) =>
      ({ ...rule[2], month, income: '0', assigned_total: '0' })))
    const sums = await available('2027-06-01')
    expect(sums.slice(3).map((s) => s.available)).toEqual(Array(3).fill(sums[2].available))
    expect((await months('2999-12-01')).at(-1)!.month).toBe('2028-02')
  })

  test('the wrappers supply today in Europe/Dublin', async () => {
    const [loaded] = await loadFixture(db, fixtures[0].fx)
    const { rows } = await asUser(db, loaded.userId, (tx) =>
      tx.query<{ same: boolean }>(
        `select (select array_agg(m order by m.month) from public.budget_months($1, '1900-01-01', '2999-12-01') m)
              = (select array_agg(m order by m.month)
                 from public.budget_months($1, '1900-01-01', '2999-12-01', (now() at time zone 'Europe/Dublin')::date) m)
                as same`,
        [loaded.budgetId],
      ),
    )
    expect(rows[0].same).toBe(true)
  })
})
