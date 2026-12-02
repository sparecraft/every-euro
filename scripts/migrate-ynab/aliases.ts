// `aliases`: the bank texts YNAB saw become name keys of the loaded budget's payees (docs/bank-sync.md
// §5 "Payee identity (2026-10-24)", §11; data-model.md §2 payee_keys), so the first bank or CSV
// rows after the cutover land on the payees the plan already had.
//
// YNAB keeps, on each imported transaction, the payee text as the bank sent it
// (import_payee_name_original) and before its renaming rules (import_payee_name). Each text's
// payee_key (computed in the database, source 'ynab', as the import computes it) becomes a name key
// of the payee the transaction has, found in the budget by its migrated name. A key that YNAB gave
// to more than one payee is left out (no guess), and so is a key that is already the payee's own.
// Written as postgres in one transaction like `load`: app.skip_audit on, one 'bulk' audit row when
// anything was written, `on conflict do nothing`, so a second run writes nothing. Prints counts,
// never rows.
import type { Db, Queryable } from './db.ts'
import { cleanName } from './mapping.ts'
import { MigrationError, type ExportFile } from './ynab.ts'

export interface AliasCounts {
  /** live, non-transfer transactions with a payee and a bank text */
  transactions: number
  /** distinct payee keys among their texts */
  keys: number
  /** written now */
  written: number
  /** the payee's own key already: nothing to learn */
  own_key: number
  /** the budget already gives the key to a payee */
  known: number
  /** YNAB gave the key to more than one payee: left out */
  ambiguous: number
  /** the payee's name is not in the budget */
  payee_missing: number
}

interface Text {
  raw: string
  payee: string
  n: number
}

/** The (bank text, payee name) pairs of the plan, with how many transactions carry each. */
export function bankTexts(exp: ExportFile): { texts: Text[]; transactions: number } {
  const plan = exp.plan
  const payeeName = new Map<string, string>()
  for (const p of plan.payees) {
    if (p.transfer_account_id || /^Transfer : /.test(p.name)) continue
    const name = cleanName(p.name)
    if (name) payeeName.set(p.id, name)
  }
  const counts = new Map<string, Text>()
  let transactions = 0
  for (const t of plan.transactions) {
    if (t.deleted || t.transfer_account_id) continue
    const payee = cleanName(t.payee_name) || (t.payee_id ? payeeName.get(t.payee_id) : undefined)
    if (!payee || /^Transfer : /.test(payee)) continue
    const raws = [...new Set([t.import_payee_name_original, t.import_payee_name]
      .map((x) => (typeof x === 'string' ? x.replace(/\s+/g, ' ').trim() : ''))
      .filter((x) => x !== ''))]
    if (raws.length === 0) continue
    transactions += 1
    for (const raw of raws) {
      const k = JSON.stringify([raw, payee])
      const e = counts.get(k) ?? { raw, payee, n: 0 }
      e.n += 1
      counts.set(k, e)
    }
  }
  return { texts: [...counts.values()], transactions }
}

async function requirePostgres(q: Queryable): Promise<void> {
  const { rows } = await q.query<{ s: string; c: string }>(`select session_user::text as s, current_user::text as c`)
  if (rows[0]?.s !== 'postgres' || rows[0]?.c !== 'postgres') {
    throw new MigrationError(`aliases runs as postgres (the session pooler's postgres user), not ${rows[0]?.c}`)
  }
}

export async function loadAliases(db: Db, exp: ExportFile, budgetId: string): Promise<AliasCounts> {
  const { texts, transactions } = bankTexts(exp)
  return db.transaction(async (q) => {
    await requirePostgres(q)
    const { rows: budget } = await q.query<{ id: string }>(`select id from public.budgets where id = $1 for update`, [budgetId])
    if (!budget[0]) throw new MigrationError(`no budget ${budgetId}`)
    await q.query(`select set_config('app.skip_audit', 'on', true)`)
    const { rows: [c] } = await q.query<Omit<AliasCounts, 'transactions'>>(
      `with x as (
         select private.payee_key(r.raw, 'ynab') as key, r.payee, sum(r.n)::int as n
         from jsonb_to_recordset($2::jsonb) as r(raw text, payee text, n int)
         group by 1, 2
       ), k as (
         select x.key, min(x.payee) as payee, count(*) > 1 as ambiguous
         from x where x.key is not null group by x.key
       ), m as (
         select k.key, k.ambiguous, p.id as payee_id, p.key as own_key,
                exists (select 1 from public.payee_keys e where e.budget_id = $1 and e.kind = 'name' and e.key = k.key) as known
         from k left join public.payees p on p.budget_id = $1 and p.name = k.payee and not k.ambiguous
       ), w as (
         insert into public.payee_keys (budget_id, kind, key, payee_id, source, created_by)
         select $1, 'name', m.key, m.payee_id, 'ynab', 'migrate-ynab' from m
         where not m.ambiguous and m.payee_id is not null and m.key is distinct from m.own_key and not m.known
         on conflict (budget_id, kind, key) do nothing
         returning 1
       )
       select (select count(*) from k)::int as keys,
              (select count(*) from w)::int as written,
              (select count(*) from m where not m.ambiguous and m.payee_id is not null and m.key = m.own_key)::int as own_key,
              (select count(*) from m where not m.ambiguous and m.payee_id is not null and m.key is distinct from m.own_key
                                        and m.known)::int as known,
              (select count(*) from m where m.ambiguous)::int as ambiguous,
              (select count(*) from m where not m.ambiguous and m.payee_id is null)::int as payee_missing`,
      [budgetId, JSON.stringify(texts)])
    const counts: AliasCounts = { transactions, ...c! }
    if (counts.written > 0) {
      await q.query(
        `insert into public.audit_log (budget_id, actor, table_name, row_key, action, new)
         values ($1, private.actor(), 'payee_keys', jsonb_build_object('budget_id', $1::uuid), 'bulk', $2::jsonb)`,
        [budgetId, JSON.stringify({ job: 'migrate-ynab', command: 'aliases', plan_id: exp.plan_id, today: exp.today, counts })])
    }
    return counts
  })
}
