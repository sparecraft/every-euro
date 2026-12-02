// A small synthetic world for the access, trigger and write-function tests: three logins
// (w and s share Household; x is a stranger), four budgets (W, S, H, X) with a row in every
// budget-scoped table, and bank-sync rows owned by w, s and x. Everything is invented.
import type { PGlite, Transaction } from '@electric-sql/pglite'
import { createUser } from './harness'

export type BudgetKey = 'W' | 'S' | 'H' | 'X'
export interface BudgetIds {
  budget: string
  inflow: string
  fun: string
  rent: string
  group: string
  current: string
  savings: string
  brokerage: string
  usd: string
  payee: string
  start: string // starting balance, Inflow
  plain: string // −10.00 Fun, unapproved
  transfer: string // Current → Savings 100.00
  transferFrom: string
  transferTo: string
  split: string // −30.00: Fun −20.00, no category −10.00
  lineFun: string
  lineNone: string
}
export interface World {
  users: { w: string; s: string; x: string }
  budgets: Record<BudgetKey, BudgetIds>
  members: Record<'w' | 's' | 'x', BudgetKey[]>
}

const one = async (q: PGlite | Transaction, sql: string, params: unknown[] = []) =>
  (await q.query<{ id: string }>(sql, params)).rows[0].id

async function seedBudget(tx: Transaction, name: string): Promise<BudgetIds> {
  const budget = await one(tx, `insert into public.budgets (name) values ($1) returning id`, [name])
  const group = await one(tx, `insert into public.category_groups (budget_id, name) values ($1, 'Everyday') returning id`, [budget])
  const inflow = await one(
    tx, `insert into public.categories (budget_id, name, is_inflow) values ($1, 'Inflow: Ready to Assign', true) returning id`, [budget])
  const fun = await one(tx, `insert into public.categories (budget_id, group_id, name) values ($1, $2, 'Fun') returning id`, [budget, group])
  const rent = await one(tx, `insert into public.categories (budget_id, group_id, name) values ($1, $2, 'Rent') returning id`, [budget, group])
  const account = (n: string, kind: string, onBudget: boolean, currency = 'EUR') =>
    one(tx, `insert into public.accounts (budget_id, name, kind, on_budget, currency, opened_on)
             values ($1, $2, $3, $4, $5, '2026-10-01') returning id`, [budget, n, kind, onBudget, currency])
  const current = await account('Current', 'checking', true)
  const savings = await account('Savings', 'savings', true)
  const brokerage = await account('Brokerage', 'investment', false)
  const usd = await account('USD Pocket', 'checking', true, 'USD')
  const payee = await one(tx, `insert into public.payees (budget_id, name) values ($1, 'Shop') returning id`, [budget])
  await tx.query(`insert into public.payee_aliases (budget_id, pattern, payee_id, category_id) values ($1, 'SHOP 123', $2, $3)`,
    [budget, payee, fun])
  // payee identity (bank-sync.md §5 "Payee identity"): a counterparty key, a name key and a merge proposal
  const lookalike = await one(tx, `insert into public.payees (budget_id, name) values ($1, 'Shops') returning id`, [budget])
  await tx.query(
    `insert into public.payee_keys (budget_id, kind, key, payee_id, source)
     values ($1, 'counterparty', '0123456789abcdef', $2, 'bank'), ($1, 'name', 'SEEDED SHOP', $2, 'import')`, [budget, payee])
  await tx.query(`insert into public.payee_merges (budget_id, payee_id, into_payee_id, similarity) values ($1, $2, $3, 0.6)`,
    [budget, lookalike, payee])

  const txn = (accountId: string, date: string, amount: number, category: string | null, approved = true) =>
    one(tx, `insert into public.transactions (budget_id, account_id, date, payee_id, amount, category_id, cleared, approved)
             values ($1, $2, $3, $4, $5, $6, 'cleared', $7) returning id`, [budget, accountId, date, payee, amount, category, approved])
  const start = await txn(current, '2026-10-01', 100000, inflow)
  const plain = await txn(current, '2026-10-02', -1000, fun, false)

  const transfer = await one(tx, `insert into public.transfers (budget_id, date) values ($1, '2026-10-03') returning id`, [budget])
  const { rows: sides } = await tx.query<{ id: string }>(
    `insert into public.transactions (budget_id, account_id, date, amount, transfer_id, cleared, approved)
     values ($1, $2, '2026-10-03', -10000, $4, 'cleared', true), ($1, $3, '2026-10-03', 10000, $4, 'cleared', true)
     returning id`,
    [budget, current, savings, transfer],
  )
  const split = await one(
    tx, `insert into public.transactions (budget_id, account_id, date, amount, is_split, cleared, approved)
         values ($1, $2, '2026-10-04', -3000, true, 'cleared', true) returning id`, [budget, current])
  const lineFun = await one(
    tx, `insert into public.transaction_lines (transaction_id, budget_id, amount, amount_budget, category_id, sort_order)
         values ($1, $2, -2000, -2000, $3, 0) returning id`, [split, budget, fun])
  const lineNone = await one(
    tx, `insert into public.transaction_lines (transaction_id, budget_id, amount, amount_budget, sort_order)
         values ($1, $2, -1000, -1000, 1) returning id`, [split, budget])

  await tx.query(`insert into public.assignments (budget_id, category_id, month, amount) values ($1, $2, '2026-10-01', 5000)`,
    [budget, fun])
  await tx.query(
    `insert into public.targets (category_id, budget_id, type, amount, mode, created_month)
     values ($1, $2, 'spending_monthly', 5000, 'set_aside', '2026-10-01')`, [fun, budget])
  // a snooze far enough ahead that no test's October numbers change (rules §13 "Snooze")
  await tx.query(`insert into public.target_snoozes (budget_id, category_id, month) values ($1, $2, '2027-12-01')`, [budget, fun])
  // a schedule far enough ahead that no test's run enters it (data-model.md §4 "Scheduled transactions")
  await tx.query(
    `insert into public.scheduled_transactions (budget_id, account_id, payee_id, category_id, amount, frequency, next_date, day_of_month)
     values ($1, $2, $3, $4, -2500, 'monthly', '2099-01-15', 15)`, [budget, current, payee, fun])
  // a person moved the plain row away from what its history suggested (bank-sync.md §6 "Categories from history")
  await tx.query(
    `insert into public.category_corrections (budget_id, transaction_id, payee_id, signal, from_category, to_category)
     values ($1, $2, $3, 'history', $4, $5)`, [budget, plain, payee, rent, fun])
  await tx.query(`insert into public.import_batches (budget_id, account_id, source, file_name) values ($1, $2, 'csv', 'x.csv')`,
    [budget, current])
  await tx.query(
    `insert into public.bank_rows (import_batch_id, bank_status, booking_date, amount, currency, payee_raw, payload, held_reason)
     select b.id, 'booked', '2026-10-05', -500, 'EUR', 'SHOP 123', '{}', 'future_date'
     from public.import_batches b where b.budget_id = $1`, [budget])
  return {
    budget, inflow, fun, rent, group, current, savings, brokerage, usd, payee, start, plain, transfer,
    transferFrom: sides[0].id, transferTo: sides[1].id, split, lineFun, lineNone,
  }
}

async function seedConnection(tx: Transaction, owner: string, accounts: string[], brokerage: string, budget: string) {
  const conn = await one(
    tx, `insert into public.bank_connections (owner_user_id, eb_application_id, key_secret_name, aspsp_name, session_id,
                                              auth_state, status)
         values ($1, gen_random_uuid(), 'EB_SANDBOX_KEY_B64', 'Mock ASPSP', 'session-secret', 'nonce-secret', 'active')
         returning id`, [owner])
  for (const [i, a] of [...accounts, null].entries()) {
    const ba = await one(
      tx, `insert into public.bank_accounts (connection_id, identification_hash, name, account_id)
           values ($1, $2, $3, $4) returning id`, [conn, `hash-${owner}-${i}`, `Bank account ${i}`, a])
    await tx.query(
      `insert into public.bank_rows (bank_account_id, bank_status, booking_date, amount, currency, payload, held_reason)
       values ($1, 'booked', '2026-10-06', -700, 'EUR', '{}', $2)`, [ba, a ? 'future_date' : 'unmapped'])
  }
  await tx.query(`insert into public.sync_runs (job, connection_id, triggered_by) values ('eb-sync', $1, $2)`, [conn, owner])
  await tx.query(`insert into public.broker_links (account_id, owner_user_id, provider, secret_prefix) values ($1, $2, 'trading212', 'T212_X')`,
    [brokerage, owner])
  await tx.query(
    `insert into public.alerts (user_id, budget_id, kind, message, dedupe_key) values ($1, $2, 'sync_failed', 'Test alert', $3)`,
    [owner, budget, `test-${owner}`])
  return conn
}

export async function seedWorld(db: PGlite): Promise<World> {
  const w = await createUser(db, 'w@example.test')
  const s = await createUser(db, 's@example.test')
  const x = await createUser(db, 'x@example.test')
  await db.query(`update public.profiles set claude_role = 'claude_m1' where user_id = $1`, [w])
  await db.query(`update public.profiles set claude_role = 'claude_m2' where user_id = $1`, [s])
  await db.query(
    `insert into public.fx_rates (currency, date, rate_micro) values ('USD', '2026-09-30', 1100000), ('USD', '2026-10-15', 1080000)
     on conflict do nothing`)

  const budgets = {} as Record<BudgetKey, BudgetIds>
  await db.transaction(async (tx) => {
    for (const k of ['W', 'S', 'H', 'X'] as const) budgets[k] = await seedBudget(tx, `Budget ${k}`)
  })
  const members: World['members'] = { w: ['W', 'H'], s: ['S', 'H'], x: ['X'] }
  for (const [user, keys] of [[w, members.w], [s, members.s], [x, members.x]] as const) {
    for (const k of keys) {
      await db.query(`insert into public.budget_members (budget_id, user_id) values ($1, $2)`, [budgets[k].budget, user])
    }
  }
  await db.transaction(async (tx) => {
    // the Household account syncs through Alice's connection (AGENTS.md decision 2)
    await seedConnection(tx, w, [budgets.W.current, budgets.H.current], budgets.W.brokerage, budgets.W.budget)
    await seedConnection(tx, s, [budgets.S.current], budgets.S.brokerage, budgets.H.budget)
    await seedConnection(tx, x, [budgets.X.current], budgets.X.brokerage, budgets.X.budget)
    await tx.query(`insert into public.sync_runs (job) values ('fx-rates')`)
    await tx.query(`insert into public.heartbeat default values`)
  })
  await db.query(`select private.refresh_month_summary_cache((now() at time zone 'Europe/Dublin')::date)`)
  return { users: { w, s, x }, budgets, members }
}
