// `load`: one YNAB plan into one budget, in one transaction (docs/bank-sync.md §11 steps 2–6,
// §11 step 8; data-model.md §1 decisions 9 and 12, §7).
//
// * Staging (--staging): the staging budget of that name is deleted with everything in it and
//   created again under the same id, its members copied from the real budget of the same name
//   (if any). Refused when it holds enable_banking or csv rows, or a bank account or broker
//   link points at one of its accounts.
// * Cutover (no --staging): the real budget of that name, which the bootstrap SQL created, must
//   be empty apart from its Inflow: Ready to Assign; anything else is refused.
// Then groups, categories, accounts, payees, transfers, transactions, split lines, assignments,
// targets and loan adjustments go in as postgres with app.skip_audit on, closed accounts are
// closed, one 'bulk' audit row records the load, and the §16 parity report runs inside the
// same transaction. A cutover with any difference is rolled back; a staging load commits so
// the differences can be looked at in the app.
import { randomUUID } from 'node:crypto'
import type { Db, Queryable } from './db.ts'
import { mapPlan, type Mapped } from './mapping.ts'
import { parity, type Parity } from './report.ts'
import { MigrationError, type ExportFile } from './ynab.ts'

export interface LoadOptions {
  budgetName: string
  staging: boolean
  today?: string
}

export interface LoadResult {
  budgetId: string
  staging: boolean
  replaced: boolean
  counts: Record<string, number>
  parity: Parity
}

/** A cutover whose parity report is not clean: nothing was written. */
export class CutoverBlocked extends Error {
  readonly parity: Parity
  readonly budgetId: string
  constructor(budgetId: string, p: Parity) {
    super('the parity report is not clean; the cutover load was rolled back and nothing was written')
    this.parity = p
    this.budgetId = budgetId
  }
}

const CHUNK = 500

/** insert … select from jsonb_to_recordset, in chunks: one round trip per 500 rows over the pooler. */
async function insertRows(q: Queryable, table: string, columns: string, sqlSelect: string, rows: object[]): Promise<void> {
  // every field arrives as text and is cast in sqlSelect, so JSON numbers, booleans and nulls all fit
  const record = columns.split(',').map((c) => `${c.trim()} text`).join(', ')
  for (let i = 0; i < rows.length; i += CHUNK) {
    await q.query(`insert into public.${table} (${columns}) select ${sqlSelect} from jsonb_to_recordset($1::jsonb) as x(${record})`,
      [JSON.stringify(rows.slice(i, i + CHUNK))])
  }
}

async function holdsImportedRows(q: Queryable, budgetId: string): Promise<string | null> {
  const { rows } = await q.query<{ problem: string }>(
    `select 'it holds ' || t.import_source || ' rows' as problem from public.transactions t
     where t.budget_id = $1 and t.import_source in ('enable_banking', 'csv') limit 1`, [budgetId])
  if (rows[0]) return rows[0].problem
  const { rows: links } = await q.query<{ problem: string }>(
    `select 'a bank account is mapped to one of its accounts' as problem
     from public.bank_accounts ba join public.accounts a on a.id = ba.account_id where a.budget_id = $1
     union all
     select 'a broker link points at one of its accounts' from public.broker_links bl
     join public.accounts a on a.id = bl.account_id where a.budget_id = $1
     limit 1`, [budgetId])
  return links[0]?.problem ?? null
}

/** Removes a staging budget and every row in it (postgres; the audit trigger is off for the load). */
async function deleteBudget(q: Queryable, budgetId: string): Promise<void> {
  for (const sql of [
    `delete from public.bank_rows where import_batch_id in (select id from public.import_batches where budget_id = $1)`,
    `delete from public.import_batches where budget_id = $1`,
    `delete from public.alerts where budget_id = $1`,
    `delete from public.transaction_lines where budget_id = $1`,
    `delete from public.transactions where budget_id = $1`,
    `delete from public.transfers where budget_id = $1`,
    `delete from public.assignments where budget_id = $1`,
    `delete from public.targets where budget_id = $1`,
    `delete from public.payee_aliases where budget_id = $1`,
    `delete from public.payee_keys where budget_id = $1`,
    `delete from public.payee_merges where budget_id = $1`,
    `delete from public.payees where budget_id = $1`,
    `delete from public.categories where budget_id = $1`,
    `delete from public.category_groups where budget_id = $1`,
    `delete from public.accounts where budget_id = $1`,
    `delete from public.budgets where id = $1`,  // members and the month cache cascade
  ]) {
    await q.query(sql, [budgetId])
  }
}

async function prepareStaging(q: Queryable, exp: ExportFile, name: string): Promise<{ budgetId: string; inflowId: string; replaced: boolean }> {
  const { rows: old } = await q.query<{ id: string }>(
    `select b.id from public.budgets b where b.name = $1 and b.is_staging order by b.created_at for update`, [name])
  for (const b of old) {
    const problem = await holdsImportedRows(q, b.id)
    if (problem) {
      throw new MigrationError(`refusing to reload staging budget "${name}" (${b.id}): ${problem} (bank-sync.md §11 step 8)`)
    }
  }
  for (const b of old) await deleteBudget(q, b.id)
  const budgetId = old[0]?.id ?? randomUUID()
  await q.query(`insert into public.budgets (id, name, currency, first_month, is_staging) values ($1, $2, 'EUR', $3::date, true)`,
    [budgetId, name, exp.plan.first_month.slice(0, 7) + '-01'])
  // Members of the real budget of the same name see its staging copy; nobody else does.
  await q.query(
    `insert into public.budget_members (budget_id, user_id)
     select $1, m.user_id from public.budget_members m join public.budgets b on b.id = m.budget_id
     where b.name = $2 and not b.is_staging
     on conflict do nothing`, [budgetId, name])
  const { rows } = await q.query<{ id: string }>(
    `insert into public.categories (budget_id, name, is_inflow, sort_order) values ($1, 'Inflow: Ready to Assign', true, -1) returning id`,
    [budgetId])
  return { budgetId, inflowId: rows[0]!.id, replaced: old.length > 0 }
}

async function prepareCutover(q: Queryable, exp: ExportFile, name: string): Promise<{ budgetId: string; inflowId: string }> {
  const { rows } = await q.query<{ id: string }>(
    `select b.id from public.budgets b where b.name = $1 and not b.is_staging for update`, [name])
  if (rows.length !== 1) {
    throw new MigrationError(`the cutover loads into the real budget "${name}", which must exist once (prod-bootstrap.sql, SETUP.md "Core setup", setup.ts bootstrap); found ${rows.length}`)
  }
  const budgetId = rows[0]!.id
  const { rows: busy } = await q.query<{ what: string }>(
    `select 'accounts' as what where exists (select 1 from public.accounts where budget_id = $1)
     union all select 'transactions' where exists (select 1 from public.transactions where budget_id = $1)
     union all select 'assignments' where exists (select 1 from public.assignments where budget_id = $1)
     union all select 'targets' where exists (select 1 from public.targets where budget_id = $1)
     union all select 'payees' where exists (select 1 from public.payees where budget_id = $1)`,
    [budgetId])
  if (busy.length) {
    throw new MigrationError(`refusing the cutover: budget "${name}" already has ${busy.map((r) => r.what).join(', ')}; it must be as the bootstrap left it`)
  }
  // An unused budget created with starterCategories = true holds only untouched categories and
  // groups; clear those so YNAB's own groups and categories replace them cleanly.
  await q.query(`delete from public.categories where budget_id = $1 and not is_inflow`, [budgetId])
  await q.query(`delete from public.category_groups where budget_id = $1`, [budgetId])
  const { rows: inflow } = await q.query<{ id: string }>(
    `select c.id from public.categories c where c.budget_id = $1 and c.is_inflow`, [budgetId])
  if (!inflow[0]) throw new MigrationError(`budget "${name}" has no Inflow: Ready to Assign; run the bootstrap SQL first`)
  await q.query(`update public.budgets set first_month = $2::date where id = $1`, [budgetId, exp.plan.first_month.slice(0, 7) + '-01'])
  return { budgetId, inflowId: inflow[0].id }
}

async function writeRows(q: Queryable, budgetId: string, m: Mapped): Promise<Record<string, number>> {
  const b = (rows: object[]) => rows.map((r) => ({ ...r, budget_id: budgetId }))
  await insertRows(q, 'category_groups', 'id, budget_id, name, hidden, sort_order',
    'x.id::uuid, x.budget_id::uuid, x.name, x.hidden::boolean, x.sort_order::int', b(m.groups))
  await insertRows(q, 'categories', 'id, budget_id, group_id, name, hidden, note, sort_order',
    'x.id::uuid, x.budget_id::uuid, x.group_id::uuid, x.name, x.hidden::boolean, x.note, x.sort_order::int', b(m.categories))
  await insertRows(q, 'accounts', 'id, budget_id, name, kind, on_budget, currency, opened_on, cutover_on, note, sort_order',
    `x.id::uuid, x.budget_id::uuid, x.name, x.kind::public.account_kind, x.on_budget::boolean, x.currency, x.opened_on::date,
     x.cutover_on::date, x.note, x.sort_order::int`, b(m.accounts.map((a) => ({ ...a, currency: 'EUR' }))))
  await insertRows(q, 'payees', 'id, budget_id, name', 'x.id::uuid, x.budget_id::uuid, x.name', b(m.payees))
  await insertRows(q, 'transfers', 'id, budget_id, date', 'x.id::uuid, x.budget_id::uuid, x.date::date', b(m.transfers))
  const txns = [...m.transactions, ...m.adjustments].map((t) => ({ ...t, source_ref: t.source_ref ? JSON.stringify(t.source_ref) : null }))
  await insertRows(q, 'transactions',
    'id, budget_id, account_id, date, payee_id, amount, amount_budget, category_id, transfer_id, is_split, cleared, approved, kind, memo, import_source, source_id, source_ref',
    `x.id::uuid, x.budget_id::uuid, x.account_id::uuid, x.date::date, x.payee_id::uuid, x.amount::bigint, x.amount::bigint,
     x.category_id::uuid, x.transfer_id::uuid, x.is_split::boolean, x.cleared::public.cleared_state, x.approved::boolean,
     x.kind::public.transaction_kind, x.memo, 'ynab'::public.import_source, x.source_id, x.source_ref::jsonb`,
    b(txns))
  await insertRows(q, 'transaction_lines', 'id, transaction_id, budget_id, amount, amount_budget, category_id, transfer_id, memo, sort_order',
    `x.id::uuid, x.transaction_id::uuid, x.budget_id::uuid, x.amount::bigint, x.amount::bigint, x.category_id::uuid,
     x.transfer_id::uuid, x.memo, x.sort_order::int`, b(m.lines))
  await insertRows(q, 'assignments', 'budget_id, category_id, month, amount, updated_by',
    `x.budget_id::uuid, x.category_id::uuid, x.month::date, x.amount::bigint, x.updated_by`,
    b(m.assignments.map((a) => ({ ...a, updated_by: 'migrate-ynab' }))))
  await insertRows(q, 'targets', 'category_id, budget_id, type, amount, mode, weekday, due_month, repeat, created_month',
    `x.category_id::uuid, x.budget_id::uuid, x.type::public.target_type, x.amount::bigint, x.mode::public.target_mode,
     x.weekday::smallint, x.due_month::date, x.repeat::public.target_repeat, x.created_month::date`, b(m.targets))

  // Closed in YNAB: closed here too, at a zero balance only (rules §10).
  let closed = 0
  for (const a of m.accounts.filter((x) => x.closed)) {
    const { rows } = await q.query<{ native: unknown; budget: unknown }>(
      `select coalesce(sum(amount), 0) as native, coalesce(sum(amount_budget), 0) as budget
       from public.transactions where account_id = $1 and deleted_at is null`, [a.id])
    if (Number(rows[0]!.native) === 0 && Number(rows[0]!.budget) === 0) {
      await q.query(`update public.accounts set closed_at = now() where id = $1`, [a.id])
      closed += 1
    } else {
      m.warnings.push(`account "${a.name}" is closed in YNAB but its balance is not zero; it stays open here`)
    }
  }
  return {
    category_groups: m.groups.length, categories: m.categories.length, accounts: m.accounts.length, closed_accounts: closed,
    payees: m.payees.length, transfers: m.transfers.length, transactions: m.transactions.length, split_lines: m.lines.length,
    assignments: m.assignments.length, targets: m.targets.length, balance_adjustments: m.adjustments.length,
    fixups: m.fixups.length,
  }
}

async function requirePostgres(q: Queryable): Promise<void> {
  const { rows: who } = await q.query<{ s: string; c: string }>(`select session_user::text as s, current_user::text as c`)
  if (who[0]?.s !== 'postgres' || who[0]?.c !== 'postgres') {
    throw new MigrationError(`the load runs as postgres (the session pooler's postgres user), not ${who[0]?.c}`)
  }
}

/**
 * Deletes one staging budget by id once the cutover is done (data-model.md decision 12), with
 * the reload's refusals; one 'bulk' audit row records it. Real budgets are never deleted here.
 */
export async function deleteStaging(db: Db, budgetId: string): Promise<{ name: string }> {
  return db.transaction(async (q) => {
    await requirePostgres(q)
    await q.query(`select set_config('app.skip_audit', 'on', true)`)
    const { rows } = await q.query<{ name: string; is_staging: boolean }>(
      `select b.name, b.is_staging from public.budgets b where b.id = $1 for update`, [budgetId])
    const b = rows[0]
    if (!b) throw new MigrationError(`no budget ${budgetId}`)
    if (!b.is_staging) throw new MigrationError(`budget "${b.name}" (${budgetId}) is a real budget; only staging budgets are deleted here`)
    const problem = await holdsImportedRows(q, budgetId)
    if (problem) throw new MigrationError(`refusing to delete staging budget "${b.name}" (${budgetId}): ${problem}`)
    await deleteBudget(q, budgetId)
    await q.query(
      `insert into public.audit_log (budget_id, actor, table_name, row_key, action, old)
       values ($1, private.actor(), 'budgets', jsonb_build_object('id', $1::uuid), 'bulk', $2::jsonb)`,
      [budgetId, JSON.stringify({ job: 'migrate-ynab', deleted: true, staging: true, name: b.name })])
    return { name: b.name }
  })
}

export async function load(db: Db, exp: ExportFile, opts: LoadOptions): Promise<LoadResult> {
  const name = opts.budgetName.trim()
  if (!name) throw new MigrationError('--budget-name is empty')
  const today = opts.today ?? exp.today
  return db.transaction(async (q) => {
    await requirePostgres(q)
    // Bulk load: per-row audit off for this transaction only; one summary row below (decision 9).
    await q.query(`select set_config('app.skip_audit', 'on', true), set_config('statement_timeout', '15min', true)`)
    let budgetId: string
    let inflowId: string
    let replaced = false
    if (opts.staging) {
      ({ budgetId, inflowId, replaced } = await prepareStaging(q, exp, name))
    } else {
      ({ budgetId, inflowId } = await prepareCutover(q, exp, name))
    }
    const mapped = mapPlan(exp, budgetId, inflowId, today)
    const counts = await writeRows(q, budgetId, mapped)
    await q.query(
      `insert into public.audit_log (budget_id, actor, table_name, row_key, action, new)
       values ($1, private.actor(), 'budgets', jsonb_build_object('id', $1::uuid), 'bulk', $2::jsonb)`,
      [budgetId, JSON.stringify({
        job: 'migrate-ynab', source: 'ynab', staging: opts.staging, replaced, plan_id: exp.plan_id,
        server_knowledge: exp.server_knowledge, fetched_at: exp.fetched_at || null, today, counts,
      })])
    // The month numbers the deferred transfer and split checks would refuse at commit are
    // checked now, so the report never runs on rows the commit would reject.
    await q.query(`set constraints all immediate`)
    await q.query(`set constraints all deferred`)
    const report = await parity(q, budgetId, exp, today)
    report.warnings = mapped.warnings
    if (!opts.staging && report.diffs.length) throw new CutoverBlocked(budgetId, report)
    return { budgetId, staging: opts.staging, replaced, counts, parity: report }
  })
}

export interface UsdCutoverResult {
  oldAccountId: string
  newAccountId: string
  transferId: string | null
  movedEur: number
  arrivedUsd: number
  onBudget: boolean
  categoryId: string | null
}

/**
 * A USD account at cutover (bank-sync.md §11 step 7, data-model.md §7, rules §12): YNAB
 * tracked it in euros, so it migrates as an EUR account. This opens the real USD account (same
 * kind; on- or off-budget like the old one, or off-budget with `tracking`, opened on `today`),
 * moves the migrated balance into it with one cross-currency transfer priced from the EUR side
 * (the USD side arrives as `usd` cents and stores the implied rate), and closes the migrated
 * account at zero. When an on-budget balance moves into a tracking account the EUR side is an
 * outflow from the budget and needs `category` (rules §8, §12). Ordinary audited writes as postgres, in one transaction.
 * Returns the ids and amounts.
 */
export async function usdCutover(db: Db, opts: {
  budgetId: string; account: string; usd: number; newName?: string; today: string; tracking?: boolean; category?: string
}): Promise<UsdCutoverResult> {
  if (!Number.isSafeInteger(opts.usd) || opts.usd < 0) throw new MigrationError('the USD balance must be a whole, non-negative number of cents')
  return db.transaction(async (q) => {
    await requirePostgres(q)
    const { rows } = await q.query<{ id: string; kind: string; on_budget: boolean; currency: string; closed: boolean; sort_order: number }>(
      `select a.id, a.kind::text, a.on_budget, a.currency::text, a.closed_at is not null as closed, a.sort_order
       from public.accounts a where a.budget_id = $1 and a.name = $2 for update`, [opts.budgetId, opts.account])
    if (rows.length !== 1) throw new MigrationError(`budget ${opts.budgetId} has ${rows.length} accounts named "${opts.account}"; expected one`)
    const old = rows[0]!
    if (old.currency !== 'EUR' || old.closed) throw new MigrationError(`account "${opts.account}" must be an open EUR account (the migrated one)`)
    const { rows: [bal] } = await q.query<{ native: unknown }>(
      `select coalesce(sum(amount), 0) as native from public.transactions where account_id = $1 and deleted_at is null`, [old.id])
    const eur = Number(bal!.native)
    if (eur < 0) throw new MigrationError(`account "${opts.account}" is overdrawn (${eur} cents); move it by hand`)
    if ((eur === 0) !== (opts.usd === 0)) throw new MigrationError('the EUR and USD balances must both be zero or both be positive')
    const onBudget = opts.tracking ? false : old.on_budget
    const leavesBudget = old.on_budget && !onBudget
    let categoryId: string | null = null
    if (leavesBudget && eur > 0) {
      if (!opts.category) {
        throw new MigrationError('moving an on-budget balance into a tracking account is an outflow from the budget (rules §8, §12): '
          + 'name the category it leaves through with --category')
      }
      const { rows: cats } = await q.query<{ id: string }>(
        `select c.id from public.categories c where c.budget_id = $1 and c.name = $2 and c.deleted_at is null and not c.is_inflow`,
        [opts.budgetId, opts.category])
      if (cats.length !== 1) throw new MigrationError(`budget ${opts.budgetId} has ${cats.length} categories named "${opts.category}"; expected one`)
      categoryId = cats[0]!.id
    } else if (opts.category && !leavesBudget) {
      throw new MigrationError('--category applies only when an on-budget balance moves into a tracking account (--tracking)')
    }
    const name = (opts.newName ?? `${opts.account} USD`).trim()
    const { rows: [acct] } = await q.query<{ id: string }>(
      `insert into public.accounts (budget_id, name, kind, on_budget, currency, opened_on, sort_order)
       values ($1, $2, $3::public.account_kind, $4, 'USD', $5::date, $6) returning id`,
      [opts.budgetId, name, old.kind, onBudget, opts.today, old.sort_order])
    let transferId: string | null = null
    if (eur > 0) {
      const { rows: [t] } = await q.query<{ id: string }>(
        `insert into public.transfers (budget_id, date) values ($1, $2::date) returning id`, [opts.budgetId, opts.today])
      transferId = t!.id
      // the EUR side first, so the USD side is priced from it (rules §12); only the on-budget side
      // of a move into a tracking account carries a category (rules §8)
      for (const [account, amount, category] of [[old.id, -eur, categoryId], [acct!.id, opts.usd, null]] as const) {
        await q.query(
          `insert into public.transactions (budget_id, account_id, date, amount, amount_budget, transfer_id, cleared, approved,
                                            import_source, memo, category_id)
           values ($1, $2, $3::date, $4, $4, $5, 'cleared', true, 'manual', 'Cutover: the balance moves to the USD account (migration)', $6)`,
          [opts.budgetId, account, opts.today, amount, transferId, category])
      }
    }
    await q.query(`set constraints all immediate`)
    await q.query(`update public.accounts set closed_at = now() where id = $1`, [old.id])
    return { oldAccountId: old.id, newAccountId: acct!.id, transferId, movedEur: eur, arrivedUsd: opts.usd, onBudget, categoryId }
  })
}
