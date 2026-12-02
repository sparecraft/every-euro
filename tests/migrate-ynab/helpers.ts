// Shared by the migrate-ynab tests: the synthetic exports, a PGlite database behind the
// script's Db interface, and the bootstrap's real budgets. Everything here is invented.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { PGlite } from '@electric-sql/pglite'
import { createUser } from '../../engine/tests/harness.ts'
import type { Db, Queryable } from '../../scripts/migrate-ynab/db.ts'
import { asExport, type ExportFile } from '../../scripts/migrate-ynab/ynab.ts'

export const GOOD = fileURLToPath(new URL('../fixtures/ynab/synthetic-plan.json', import.meta.url))
export const BAD = fileURLToPath(new URL('../fixtures/ynab/synthetic-plan-inconsistent.json', import.meta.url))

/** A fresh copy of a fixture, safe to modify. */
export const fixture = (path: string = GOOD): ExportFile => asExport(JSON.parse(readFileSync(path, 'utf8')))

/** The YNAB ids in the synthetic plan (tests/fixtures/README.md). */
export const Y = {
  current: 'a0000000-0000-4000-8000-000000000001',
  savings: 'a0000000-0000-4000-8000-000000000002',
  cash: 'a0000000-0000-4000-8000-000000000003',
  brokerage: 'a0000000-0000-4000-8000-000000000004',
  mortgage: 'a0000000-0000-4000-8000-000000000005',
  oldSavings: 'a0000000-0000-4000-8000-000000000006',
  groceries: 'c0000000-0000-4000-8000-000000000003',
  fun: 'c0000000-0000-4000-8000-000000000006',
  carInsurance: 'c0000000-0000-4000-8000-000000000011',
  oldGym: 'c0000000-0000-4000-8000-000000000020',
  txn: (n: number) => `e0000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
}

/** The script's Db over PGlite: one transaction per call, as node-postgres gives it. */
export function pgliteDb(db: PGlite): Db {
  return {
    transaction: (fn) => db.transaction((tx) => {
      const q: Queryable = { query: (sql, params) => tx.query(sql, params) as never }
      return fn(q)
    }),
    close: async () => {},
  }
}

/** A real budget as prod-bootstrap.sql leaves it: the budget, its Inflow and its members. */
export async function realBudget(db: PGlite, name: string, members: string[]): Promise<{ budget: string; inflow: string }> {
  const { rows: [b] } = await db.query<{ id: string }>(`insert into public.budgets (name) values ($1) returning id`, [name])
  const { rows: [c] } = await db.query<{ id: string }>(
    `insert into public.categories (budget_id, name, is_inflow, sort_order) values ($1, 'Inflow: Ready to Assign', true, -1) returning id`,
    [b!.id])
  for (const user of members) await db.query(`insert into public.budget_members (budget_id, user_id) values ($1, $2)`, [b!.id, user])
  return { budget: b!.id, inflow: c!.id }
}

export async function users(db: PGlite): Promise<{ w: string; s: string }> {
  return { w: await createUser(db, 'w@example.test'), s: await createUser(db, 's@example.test') }
}

export const rows = async <T>(db: PGlite, sql: string, params: unknown[] = []): Promise<T[]> => (await db.query<T>(sql, params)).rows

/** Captures what the CLI prints. */
export function io(env: Record<string, string | undefined>, extra: Record<string, unknown> = {}) {
  const out: string[] = []
  const err: string[] = []
  return { out, err, io: { env, out: (l: string) => out.push(l), err: (l: string) => err.push(l), ...extra } }
}
