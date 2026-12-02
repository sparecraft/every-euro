// Example fixtures (engine/tests/fixtures/ex<NN>-<slug>.json): the inputs of one
// budget-rules.md example and every number it states. Amounts are euro strings with two
// decimals ("-45.50"), rates decimal strings ("1.0800"), converted to integer cents and
// micro-units without floating point.
//
// A fixture may `extend` another file (fixture-a.json, fixture-b.json or an earlier example):
// its rows come first, then the example's own ("Fixture A plus …"); expectations and steps
// are never inherited. Rows are loaded as postgres in one transaction, so the deferred
// transfer and split checks run on them. Steps are what the example's text does next
// ("then delete the transfer", "with Feb assigned 200.00"); they run as the budget's user
// through the app's access path: the write functions, or table writes under row-level
// security where the app has a grant. Plain edits, deletes and adjustments of the register
// are reference steps, kept independent of the M1b writers that register-functions.test.ts
// compares with them: they write the tables as a writer does (`direct`: the owner's
// privileges, the user's claims), since the app may write transactions and lines only
// through the writers. A target snooze (rules §13) is one too: snooze_target() checks the
// month against the real clock, which the rules' 2027 months must not depend on. A quick assign
// (rules §17) runs as the user through quick_assign() with the step's today as p_today (Reduce
// overfunding reads targets as seen on that day, §13 Future months); runStep returns what it returned.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PGlite, Transaction } from '@electric-sql/pglite'
import { asUser, createUser } from './harness'

export const INFLOW = 'Inflow: Ready to Assign'
export const UNCATEGORISED = 'Uncategorised'
export const fixturesDir = fileURLToPath(new URL('./fixtures/', import.meta.url))

type Euros = string
type Month = string // YYYY-MM

export interface AccountSpec {
  name: string
  kind?: string
  on_budget: boolean
  opened_on: string
  currency?: string
}
export interface LineSpec {
  amount: Euros
  category?: string | null
  to?: string // transfer line: the partner account
  to_amount?: Euros // partner side's amount in its own currency, positive, when currencies differ
  memo?: string
  ref?: string // the partner side's row
  bank?: boolean // a bank feed confirmed the partner side (a bank reference); else it was typed by hand
  cleared?: string // the partner side's, when not the row's
}
export interface TransactionSpec {
  ref?: string
  account: string
  date: string
  payee?: string
  amount: Euros
  amount_budget?: Euros // an override (amount_budget_overridden); otherwise the trigger computes it
  category?: string | null // INFLOW for income; omitted or null = no category
  kind?: string
  cleared?: string
  approved?: boolean
  lines?: LineSpec[]
}
export interface TransferSpec {
  ref?: string // the transfer; "<ref>.from" and "<ref>.to" are its sides
  date: string
  from: string
  to: string
  amount: Euros // positive, leaves `from` in its currency
  to_amount?: Euros // positive, arrives in `to` in its currency (defaults to amount)
  category?: string // on the on-budget side of an on/off-budget transfer
  cleared?: string
  bank?: ('from' | 'to')[] // the sides a bank feed confirmed (a bank reference); the others were typed by hand
}
export interface AssignmentSpec {
  month: Month
  category: string
  amount: Euros
}
export interface TargetSpec {
  category: string
  type: string
  amount: Euros
  mode?: string
  weekday?: number
  due_month?: Month
  repeat?: string
  created_month: Month
  linked_account?: string
}
export interface RateSpec {
  currency: string
  date: string
  rate: string
}

export const MONTH_FIELDS = [
  'income', 'assigned_total', 'activity_total', 'overspent', 'l', 'a', 'f', 'rta', 'over_assigned_months',
] as const
export const CATEGORY_MONEY = [
  'carry_in', 'assigned', 'activity', 'available', 'needed', 'underfunded', 'target_amount', 'funded',
] as const
export const CATEGORY_FIELDS = [...CATEGORY_MONEY, 'progress', 'months_left', 'state', 'due_month'] as const
export const ACCOUNT_FIELDS = [
  'balance_native', 'balance_budget', 'cleared_balance', 'working_balance', 'closed',
] as const
export const ROW_FIELDS = [
  'date', 'amount', 'amount_budget', 'fx_rate', 'cleared', 'category', 'kind', 'deleted',
] as const
export const NET_WORTH_FIELDS = ['balance_native', 'balance_budget', 'indicative', 'unrealised'] as const

type Fields<K extends string> = Partial<Record<K, unknown>>
export interface Expect {
  months?: Record<Month, Fields<(typeof MONTH_FIELDS)[number]>>
  /** null for a category means it must not appear (deleted). */
  categories?: Record<Month, Record<string, Fields<(typeof CATEGORY_FIELDS)[number]> | null>>
  accounts?: Record<string, Fields<(typeof ACCOUNT_FIELDS)[number]>>
  rows?: Record<string, Fields<(typeof ROW_FIELDS)[number]>>
  /** live rows per cleared state, per account */
  account_rows?: Record<string, Record<string, number>>
  net_worth?: Record<string, Fields<(typeof NET_WORTH_FIELDS)[number]>>
}

export type Op =
  | { op: 'add'; transactions?: TransactionSpec[]; transfers?: TransferSpec[]; assignments?: AssignmentSpec[] }
  | { op: 'assign'; category: string; month: Month; amount: Euros }
  | { op: 'set_category'; ref: string; category: string | null }
  | { op: 'update'; ref: string; set: { date?: string; amount?: Euros; cleared?: string; memo?: string } }
  | { op: 'delete'; ref: string }
  | { op: 'delete_transfer'; ref: string }
  /** rules §5 "Ending a transfer": undo_transfer() from the side `ref`, then its category when given */
  | { op: 'end_transfer'; ref: string; category?: string | null }
  | { op: 'save_split'; ref: string; lines: LineSpec[] }
  | { op: 'hide_category'; category: string }
  | { op: 'delete_category'; category: string; into: string }
  | { op: 'reconcile'; account: string; balance: Euros; ref?: string }
  | { op: 'set_balance'; account: string; balance: Euros; ref?: string }
  | { op: 'close_account'; account: string; date: string; ref?: string }
  | { op: 'update_target'; category: string; set: { mode?: string; amount?: Euros } }
  | { op: 'snooze'; category: string; month: Month; snoozed: boolean }
  /** rules §17: quick_assign() as the budget's user; without `category`, the whole month */
  | { op: 'quick_assign'; month: Month; mode: string; category?: string }

/** rules §17: what one quick_assign op returned: the changed categories by name as [before, after], and the totals. */
export interface QuickAssignReturn {
  changed: Record<string, [Euros, Euros]>
  total_before: Euros
  total_after: Euros
}

export const QUICK_AMOUNTS = [
  'assigned_last_month', 'spent_last_month', 'average_assigned', 'average_spent', 'reduce_overfunding',
] as const
export const QUICK_MODE_FIELDS = ['changed', 'nonzero', 'total_before', 'total_after', 'rta_after'] as const

/** rules §17: what quick_assign_preview() says for a month before the steps (quick-assign.test.ts). */
export interface QuickAssignPreview {
  month: Month
  /** per category by name: the amount each mode would leave it */
  amounts?: Record<string, Fields<(typeof QUICK_AMOUNTS)[number]>>
  /** per mode, for the whole month (the preview's modes and target_modes alike) */
  modes?: Record<string, Fields<(typeof QUICK_MODE_FIELDS)[number]>>
}

export interface Step {
  title: string
  today?: string
  do: Op[]
  expect: Expect
  /** what the step's quick_assign ops return, in order (quick-assign.test.ts) */
  returns?: QuickAssignReturn[]
  /** what quick_assign_preview() says after the step (quick-assign.test.ts) */
  quick_assign?: QuickAssignPreview
}

export interface BudgetBody {
  extends?: string
  today?: string
  fx_rates?: RateSpec[]
  accounts?: AccountSpec[]
  categories?: (string | { name: string; hidden?: boolean })[]
  transactions?: TransactionSpec[]
  transfers?: TransferSpec[]
  assignments?: AssignmentSpec[]
  targets?: TargetSpec[]
  expect?: Expect
  steps?: Step[]
  quick_assign?: QuickAssignPreview
}

export interface Fixture extends BudgetBody {
  example: number
  title: string
  rule: string
  today: string // YYYY-MM-DD, already Europe/Dublin (rules §0)
  /** several independent budgets (rules §11), loaded for one user who is a member of each */
  budgets?: Record<string, BudgetBody>
  /** Example 44: the rounding helpers on their own */
  arithmetic?: {
    round_div?: [string, string, string][] // numerator cents, divisor, expected cents (euro strings)
    to_budget?: [Euros, string, Euros][] // amount, rate, expected
    pct?: [Euros, Euros, number][] // numerator, denominator, expected percentage
  }
  /** rules §2 invariant, checked for every month after every phase unless an example opts out. */
  invariant?: boolean
}

// Conversions --------------------------------------------------------------------------------

export function cents(euros: Euros): bigint {
  const m = /^(-?)(\d+)\.(\d{2})$/.exec(euros)
  if (!m) throw new Error(`amount must look like "-1234.50", got ${JSON.stringify(euros)}`)
  const value = BigInt(m[2]) * 100n + BigInt(m[3])
  return m[1] ? -value : value
}

export function euros(cents: bigint | string | number): Euros {
  const c = BigInt(cents)
  const abs = c < 0n ? -c : c
  return `${c < 0n ? '-' : ''}${abs / 100n}.${String(abs % 100n).padStart(2, '0')}`
}

/** "1.0800" → 1080000n (micro-units). */
export function micro(rate: string): bigint {
  const m = /^(\d+)\.(\d{1,6})$/.exec(rate)
  if (!m) throw new Error(`rate must look like "1.0800", got ${JSON.stringify(rate)}`)
  return BigInt(m[1]) * 1_000_000n + BigInt(m[2].padEnd(6, '0'))
}

/** 1080000n → "1.0800" (at least four decimals, as the ECB publishes). */
export function rateString(micro: bigint | string | number): string {
  const v = BigInt(micro)
  let frac = String(v % 1_000_000n).padStart(6, '0')
  while (frac.length > 4 && frac.endsWith('0')) frac = frac.slice(0, -1)
  return `${v / 1_000_000n}.${frac}`
}

const monthDate = (m: Month) => `${m}-01`

// Resolution of `extends` --------------------------------------------------------------------

const LISTS = ['fx_rates', 'accounts', 'categories', 'transactions', 'transfers', 'assignments', 'targets'] as const

export function readFixtureFile(stem: string): Fixture {
  return JSON.parse(readFileSync(join(fixturesDir, `${stem}.json`), 'utf8')) as Fixture
}

/** The body with its `extends` chain folded in: base rows first, own today wins. */
export function resolveBody(body: BudgetBody, seen: string[] = []): BudgetBody {
  if (!body.extends) return body
  if (seen.includes(body.extends)) throw new Error(`extends cycle: ${[...seen, body.extends].join(' → ')}`)
  const base = resolveBody(readFixtureFile(body.extends), [...seen, body.extends])
  const out: BudgetBody = { ...body, extends: undefined, today: body.today ?? base.today }
  for (const k of LISTS) {
    const merged = [...((base[k] as unknown[]) ?? []), ...((body[k] as unknown[]) ?? [])]
    ;(out as Record<string, unknown>)[k] = merged
  }
  return out
}

/** The budgets of a fixture: { main: fixture } unless it lists several. */
export function bodiesOf(fx: Fixture): [string, BudgetBody][] {
  const bodies: [string, BudgetBody][] = fx.budgets ? Object.entries(fx.budgets) : [['main', fx]]
  return bodies.map(([name, b]) => [name, resolveBody(b)])
}

// Loading ------------------------------------------------------------------------------------

export interface Loaded {
  name: string
  userId: string
  budgetId: string
  categoryId: Map<string, string>
  categoryName: Map<string | null, string> // category id (null = Uncategorised) → name
  accountId: Map<string, string>
  accountName: Map<string, string>
  onBudget: Map<string, boolean>
  refs: Map<string, string> // ref → transaction or transfer id
}

type Q = PGlite | Transaction
const one = async (q: Q, sql: string, params: unknown[]) => (await q.query<{ id: string }>(sql, params)).rows[0].id

function lookup(map: Map<string, string>, what: string, key: string): string {
  const v = map.get(key)
  if (!v) throw new Error(`unknown ${what} ${JSON.stringify(key)}`)
  return v
}

export async function loadRates(db: PGlite, rates: RateSpec[] = []) {
  for (const r of rates) {
    await db.query(
      `insert into public.fx_rates (currency, date, rate_micro) values ($1, $2, $3) on conflict do nothing`,
      [r.currency, r.date, micro(r.rate).toString()],
    )
  }
}

/** Loads one budget body as postgres, for a user who becomes its member. */
export async function loadBudget(db: PGlite, fx: Fixture, name: string, body: BudgetBody, userId: string): Promise<Loaded> {
  const budgetId = await one(db, `insert into public.budgets (name) values ($1) returning id`, [
    `Example ${fx.example}${name === 'main' ? '' : ` ${name}`}`,
  ])
  await db.query(`insert into public.budget_members (budget_id, user_id) values ($1, $2)`, [budgetId, userId])
  await loadRates(db, body.fx_rates)

  const loaded: Loaded = {
    name, userId, budgetId,
    categoryId: new Map(), categoryName: new Map([[null, UNCATEGORISED]]),
    accountId: new Map(), accountName: new Map(), onBudget: new Map(), refs: new Map(),
  }
  const addCategory = async (n: string, isInflow: boolean, hidden: boolean, sortOrder: number) => {
    const id = await one(
      db,
      `insert into public.categories (budget_id, name, is_inflow, hidden, sort_order) values ($1, $2, $3, $4, $5) returning id`,
      [budgetId, n, isInflow, hidden, sortOrder],
    )
    loaded.categoryId.set(n, id)
    loaded.categoryName.set(id, n)
  }
  await addCategory(INFLOW, true, false, -1)
  for (const [i, c] of (body.categories ?? []).entries()) {
    const { name: n, hidden = false } = typeof c === 'string' ? { name: c } : c
    if (!loaded.categoryId.has(n)) await addCategory(n, false, hidden, i)
  }
  for (const [i, a] of (body.accounts ?? []).entries()) {
    const id = await one(
      db,
      `insert into public.accounts (budget_id, name, kind, on_budget, currency, opened_on, sort_order)
       values ($1, $2, $3, $4, $5, $6, $7) returning id`,
      [budgetId, a.name, a.kind ?? (a.on_budget ? 'checking' : 'other_asset'), a.on_budget, a.currency ?? 'EUR', a.opened_on, i],
    )
    loaded.accountId.set(a.name, id)
    loaded.accountName.set(id, a.name)
    loaded.onBudget.set(a.name, a.on_budget)
  }

  await db.transaction(async (tx) => {
    await addRows(tx, loaded, { transactions: body.transactions, transfers: body.transfers, assignments: body.assignments })
    for (const t of body.targets ?? []) {
      await tx.query(
        `insert into public.targets (category_id, budget_id, type, amount, mode, weekday, due_month, repeat, created_month,
                                     linked_account_id)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          lookup(loaded.categoryId, 'category', t.category), budgetId, t.type, cents(t.amount).toString(),
          t.mode ?? null, t.weekday ?? null, t.due_month ? monthDate(t.due_month) : null, t.repeat ?? null,
          monthDate(t.created_month), t.linked_account ? lookup(loaded.accountId, 'account', t.linked_account) : null,
        ],
      )
    }
  })
  return loaded
}

const payeeIds = new Map<string, string>() // `${budget}:${name}` → id

async function payee(q: Q, l: Loaded, name: string | undefined): Promise<string | null> {
  if (!name) return null
  const key = `${l.budgetId}:${name}`
  let id = payeeIds.get(key)
  if (!id) {
    id = await one(q, `insert into public.payees (budget_id, name) values ($1, $2) returning id`, [l.budgetId, name])
    payeeIds.set(key, id)
  }
  return id
}

/** Inserts rows as the session's role (postgres when loading); call inside a transaction. */
export async function addRows(
  tx: Transaction,
  l: Loaded,
  rows: { transactions?: TransactionSpec[]; transfers?: TransferSpec[]; assignments?: AssignmentSpec[] },
) {
  const category = (n: string | null | undefined) => (n ? lookup(l.categoryId, 'category', n) : null)
  const account = (n: string) => lookup(l.accountId, 'account', n)

  for (const t of rows.transactions ?? []) {
    const id = await one(
      tx,
      `insert into public.transactions
         (budget_id, account_id, date, payee_id, amount, amount_budget, amount_budget_overridden, category_id, is_split,
          kind, cleared, approved)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning id`,
      [
        l.budgetId, account(t.account), t.date, await payee(tx, l, t.payee), cents(t.amount).toString(),
        t.amount_budget ? cents(t.amount_budget).toString() : null, t.amount_budget !== undefined,
        t.lines ? null : category(t.category), !!t.lines, t.kind ?? 'normal', t.cleared ?? 'cleared', t.approved ?? true,
      ],
    )
    if (t.ref) l.refs.set(t.ref, id)
    for (const [i, line] of (t.lines ?? []).entries()) {
      let transfer: string | null = null
      if (line.to) {
        transfer = await one(tx, `insert into public.transfers (budget_id, date) values ($1, $2) returning id`, [l.budgetId, t.date])
      }
      await tx.query(
        `insert into public.transaction_lines (transaction_id, budget_id, amount, amount_budget, category_id, transfer_id, memo, sort_order)
         values ($1, $2, $3, $3, $4, $5, $6, $7)`,
        [id, l.budgetId, cents(line.amount).toString(), category(line.category), transfer, line.memo ?? null, i],
      )
      if (line.to) {
        const partner = line.to_amount ? cents(line.to_amount) : -cents(line.amount)
        const partnerId = await one(
          tx,
          `insert into public.transactions (budget_id, account_id, date, amount, transfer_id, kind, cleared, approved)
           values ($1, $2, $3, $4, $5, 'normal', $6, true) returning id`,
          [l.budgetId, account(line.to), t.date, partner.toString(), transfer, line.cleared ?? t.cleared ?? 'cleared'],
        )
        if (line.bank) {
          await tx.query(
            `update public.transactions set bank_reference = 'eb:fixture-' || id, bank_date = date, import_source = 'enable_banking'
             where id = $1`, [partnerId])
        }
        if (line.ref) l.refs.set(line.ref, partnerId)
      }
    }
  }

  for (const x of rows.transfers ?? []) {
    const transfer = await one(tx, `insert into public.transfers (budget_id, date) values ($1, $2) returning id`, [l.budgetId, x.date])
    const fromOn = l.onBudget.get(x.from)
    const toOn = l.onBudget.get(x.to)
    if (x.category && fromOn === toOn) throw new Error(`transfer ${x.ref}: only an on/off-budget transfer has a category`)
    const { rows: ids } = await tx.query<{ id: string }>(
      `insert into public.transactions (budget_id, account_id, date, amount, category_id, transfer_id, kind, cleared, approved)
       values ($1, $2, $3, $4, $5, $8, 'normal', $9, true), ($1, $6, $3, $7, $10, $8, 'normal', $9, true)
       returning id`,
      [
        l.budgetId, account(x.from), x.date, (-cents(x.amount)).toString(), fromOn ? category(x.category) : null,
        account(x.to), cents(x.to_amount ?? x.amount).toString(), transfer, x.cleared ?? 'cleared',
        toOn ? category(x.category) : null,
      ],
    )
    for (const side of x.bank ?? []) {
      await tx.query(
        `update public.transactions set bank_reference = 'eb:fixture-' || id, bank_date = date, import_source = 'enable_banking'
         where id = $1`, [ids[side === 'from' ? 0 : 1].id])
    }
    if (x.ref) {
      l.refs.set(x.ref, transfer)
      l.refs.set(`${x.ref}.from`, ids[0].id)
      l.refs.set(`${x.ref}.to`, ids[1].id)
    }
  }

  for (const a of rows.assignments ?? []) {
    await tx.query(`insert into public.assignments (budget_id, category_id, month, amount) values ($1, $2, $3, $4)`, [
      l.budgetId, category(a.category), monthDate(a.month), cents(a.amount).toString(),
    ])
  }
}

// Steps (as the budget's user) ---------------------------------------------------------------

async function balances(tx: Transaction, l: Loaded, accountName: string, today: string) {
  const { rows } = await tx.query<{ balance_native: string; balance_budget: string; cleared_balance: string }>(
    `select balance_native::text, balance_budget::text, cleared_balance::text
     from public.account_balances($1, $2) where account_id = $3`,
    [l.budgetId, today, lookup(l.accountId, 'account', accountName)],
  )
  return { native: BigInt(rows[0].balance_native), budget: BigInt(rows[0].balance_budget), cleared: BigInt(rows[0].cleared_balance) }
}

/**
 * A register write inside a user's step, made the way a security definer writer makes it: the
 * owner's privileges, the user's JWT claims (the audit still names the user).
 */
async function direct(tx: Transaction, sql: string, params: unknown[] = []) {
  await tx.exec('reset role')
  const result = await tx.query<{ id: string }>(sql, params)
  await tx.exec('set local role authenticated')
  return result
}

async function adjustment(
  tx: Transaction, l: Loaded, o: { account: string; ref?: string }, date: string,
  fields: { payee: string; amount: bigint; amount_budget?: bigint; kind: string; cleared: string; inflow: boolean },
) {
  const payeeId = await payee(tx, l, fields.payee)
  const { rows } = await direct(
    tx,
    `insert into public.transactions (budget_id, account_id, date, payee_id, amount, amount_budget, amount_budget_overridden,
                                      category_id, kind, cleared, approved, import_source)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, true, 'manual') returning id`,
    [
      l.budgetId, lookup(l.accountId, 'account', o.account), date, payeeId,
      fields.amount.toString(), fields.amount_budget?.toString() ?? null, fields.amount_budget !== undefined,
      fields.inflow ? l.categoryId.get(INFLOW) : null, fields.kind, fields.cleared,
    ],
  )
  if (o.ref) l.refs.set(o.ref, rows[0].id)
}

/** Runs a step's ops in order; returns what each quick_assign op returned (rules §17), in order. */
export async function runStep(db: PGlite, l: Loaded, ops: Op[], today: string): Promise<unknown[]> {
  const results: unknown[] = []
  const ref = (r: string) => lookup(l.refs, 'ref', r)
  const category = (n: string | null) => (n === null ? null : lookup(l.categoryId, 'category', n))
  const splitLines = (lines: LineSpec[]) =>
    lines.map((x) => ({
      amount: cents(x.amount).toString(),
      category_id: x.category ? category(x.category) : null,
      transfer_account_id: x.to ? lookup(l.accountId, 'account', x.to) : null,
      transfer_amount: x.to_amount ? cents(x.to_amount).toString() : null,
      memo: x.memo ?? null,
    }))
  const assign = async (tx: Transaction, categoryId: string, month: string, amount: bigint) => {
    const { rows } = await tx.query<{ version: number }>(
      `select version from public.assignments where category_id = $1 and month = $2`,
      [categoryId, month],
    )
    await tx.query(`select public.assign($1, $2, $3, $4)`, [categoryId, month, amount.toString(), rows[0]?.version ?? null])
  }

  for (const o of ops) {
    if (o.op === 'add') {
      await db.transaction((tx) => addRows(tx, l, o))
      continue
    }
    await asUser(db, l.userId, async (tx) => {
      switch (o.op) {
        case 'assign':
          return assign(tx, lookup(l.categoryId, 'category', o.category), monthDate(o.month), cents(o.amount))
        case 'set_category':
          return tx.query(`select public.set_category($1, $2)`, [ref(o.ref), category(o.category)])
        case 'update': {
          const sets: string[] = []
          const params: unknown[] = [ref(o.ref)]
          const put = (col: string, v: unknown) => {
            params.push(v)
            sets.push(`${col} = $${params.length}`)
          }
          if (o.set.date) put('date', o.set.date)
          if (o.set.amount) put('amount', cents(o.set.amount).toString())
          if (o.set.cleared) put('cleared', o.set.cleared)
          if (o.set.memo !== undefined) put('memo', o.set.memo)
          return direct(tx, `update public.transactions set ${sets.join(', ')} where id = $1`, params)
        }
        case 'delete':
          return direct(tx, `update public.transactions set deleted_at = now() where id = $1`, [ref(o.ref)])
        case 'delete_transfer': // both sides in one statement (data-model.md decision 4)
          return direct(tx, `update public.transactions set deleted_at = now() where transfer_id = $1 and deleted_at is null`, [
            ref(o.ref),
          ])
        case 'end_transfer': {
          await tx.query(`select public.undo_transfer($1, (select version from public.transactions where id = $1))`, [ref(o.ref)])
          if (o.category === undefined) return
          return tx.query(`select public.set_category($1, $2)`, [ref(o.ref), category(o.category)])
        }
        case 'save_split':
          return tx.query(`select public.save_split($1, $2::jsonb)`, [ref(o.ref), JSON.stringify(splitLines(o.lines))])
        case 'hide_category':
          return tx.query(`update public.categories set hidden = true where id = $1`, [category(o.category)])
        case 'delete_category': {
          // rules §10: reassign every row, line and assignment, then soft-delete
          const from = lookup(l.categoryId, 'category', o.category)
          const into = lookup(l.categoryId, 'category', o.into)
          await direct(tx, `update public.transactions set category_id = $2 where category_id = $1 and deleted_at is null`, [from, into])
          await direct(tx, `update public.transaction_lines set category_id = $2 where category_id = $1`, [from, into])
          const { rows } = await tx.query<{ month: string; amount: string }>(
            `select to_char(month, 'YYYY-MM-DD') as month, amount::text from public.assignments where category_id = $1 and amount <> 0`,
            [from],
          )
          for (const a of rows) {
            const { rows: cur } = await tx.query<{ amount: string }>(
              `select amount::text from public.assignments where category_id = $1 and month = $2`,
              [into, a.month],
            )
            await assign(tx, into, a.month, BigInt(cur[0]?.amount ?? 0) + BigInt(a.amount))
            await assign(tx, from, a.month, 0n)
          }
          return tx.query(`update public.categories set deleted_at = now() where id = $1`, [from])
        }
        case 'reconcile': {
          // rules §8: an adjustment for the difference, then cleared rows through today become reconciled
          const b = await balances(tx, l, o.account, today)
          const diff = cents(o.balance) - b.cleared
          if (diff !== 0n) {
            await adjustment(tx, l, o, today, {
              payee: 'Reconciliation Balance Adjustment', amount: diff, kind: 'reconciliation_adjustment',
              cleared: 'reconciled', inflow: !!l.onBudget.get(o.account),
            })
          }
          return direct(
            tx,
            `update public.transactions set cleared = 'reconciled'
             where account_id = $1 and cleared = 'cleared' and date <= $2 and deleted_at is null`,
            [lookup(l.accountId, 'account', o.account), today],
          )
        }
        case 'set_balance': {
          // rules §9: the difference as an adjustment with no category
          const b = await balances(tx, l, o.account, today)
          return adjustment(tx, l, o, today, {
            payee: 'Manual Balance Adjustment', amount: cents(o.balance) - b.native, kind: 'balance_adjustment',
            cleared: 'cleared', inflow: false,
          })
        }
        case 'close_account': {
          // rules §12: an FX Adjustment takes the budget-currency remainder to zero, then close
          const b = await balances(tx, l, o.account, today)
          if (b.native !== 0n) throw new Error(`close_account ${o.account}: native balance is ${euros(b.native)}`)
          if (b.budget !== 0n) {
            await adjustment(tx, l, o, o.date, {
              payee: 'FX Adjustment', amount: 0n, amount_budget: -b.budget, kind: 'fx_adjustment', cleared: 'cleared',
              inflow: !!l.onBudget.get(o.account),
            })
          }
          return tx.query(`update public.accounts set closed_at = now() where id = $1`, [lookup(l.accountId, 'account', o.account)])
        }
        case 'update_target': {
          const sets: string[] = []
          const params: unknown[] = [lookup(l.categoryId, 'category', o.category)]
          if (o.set.mode) {
            params.push(o.set.mode)
            sets.push(`mode = $${params.length}::public.target_mode`)
          }
          if (o.set.amount) {
            params.push(cents(o.set.amount).toString())
            sets.push(`amount = $${params.length}`)
          }
          return tx.query(`update public.targets set ${sets.join(', ')} where category_id = $1`, params)
        }
        case 'snooze': {
          // rules §13 "Snooze": the row snooze_target() writes, written as it writes it. A reference
          // step: snooze_target() refuses a month that has passed by the real clock, and these
          // months are the rules' (write-functions.test.ts tests the writer itself)
          const id = lookup(l.categoryId, 'category', o.category)
          return o.snoozed
            ? direct(tx, `insert into public.target_snoozes (budget_id, category_id, month, created_by)
                          values ($1, $2, $3, private.actor()) on conflict do nothing`, [l.budgetId, id, monthDate(o.month)])
            : direct(tx, `delete from public.target_snoozes where category_id = $1 and month = $2`, [id, monthDate(o.month)])
        }
        case 'quick_assign': {
          const { rows } = await tx.query<{ r: unknown }>(`select public.quick_assign($1, $2, $3, $4, $5) as r`, [
            l.budgetId, monthDate(o.month), o.mode, o.category ? lookup(l.categoryId, 'category', o.category) : null, today,
          ])
          results.push(rows[0]!.r)
          return
        }
      }
    })
  }
  return results
}

// Creating the user --------------------------------------------------------------------------

export async function loadFixture(db: PGlite, fx: Fixture): Promise<Loaded[]> {
  const userId = await createUser(db, `ex${fx.example}-${crypto.randomUUID()}@example.test`)
  await loadRates(db, fx.fx_rates)
  const out: Loaded[] = []
  for (const [name, body] of bodiesOf(fx)) out.push(await loadBudget(db, fx, name, body, userId))
  return out
}
