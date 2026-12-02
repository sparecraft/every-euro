// migrate-ynab aliases (docs/bank-sync.md §5 "Payee identity (2026-10-24)", §11): the bank texts
// the synthetic plan's imported rows carry (import_payee_name_original, import_payee_name) become
// name keys of the loaded budget's payees, through main() with PGlite behind the database
// variable; counts only, idempotent, and the next CSV row with such a text lands on the payee.
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { asUser, freshDb } from '../../engine/tests/harness.ts'
import { bankTexts } from '../../scripts/migrate-ynab/aliases.ts'
import { main } from '../../scripts/migrate-ynab/cli.ts'
import { GOOD, fixture, io, pgliteDb, realBudget, rows, users } from './helpers.ts'

const env = { MIGRATE_DB_URL: 'postgresql://postgres:not-a-real-password@localhost:5432/postgres' }

let db: PGlite
let w: string
let budget: string
const withDb = () => ({ openDb: async () => pgliteDb(db) })
beforeAll(async () => {
  db = await freshDb()
  ;({ w } = await users(db))
  await realBudget(db, 'Alice', [w])
  const c = io(env, withDb())
  expect(await main(['load', '--from', GOOD, '--budget-name', 'Alice', '--db', 'MIGRATE_DB_URL'], c.io)).toBe(0)
  budget = /budget "Alice" ([0-9a-f-]{36})/.exec(c.out[0]!)![1]!
})

describe('aliases', () => {
  test('the texts: live, non-transfer rows with a payee, both of YNAB\'s names, counted per pair', () => {
    const { texts, transactions } = bankTexts(fixture())
    expect(transactions).toBe(8)
    expect(texts.find((t) => t.raw === 'ACME PAYROLL')).toEqual({ raw: 'ACME PAYROLL', payee: 'Salary', n: 1 })
    expect(texts.filter((t) => t.raw === 'MARKET')).toEqual([{ raw: 'MARKET', payee: 'Market', n: 1 }])
  })

  test('writes a name key per text, leaves out own keys and keys of two payees, prints counts only, and is idempotent', async () => {
    const c = io(env, withDb())
    expect(await main(['aliases', '--budget', budget, '--from', GOOD, '--db', 'MIGRATE_DB_URL'], c.io)).toBe(0)
    expect(c.out).toEqual([
      `Payee aliases for budget ${budget} from plan 90000000-0000-4000-8000-000000000001: 8 transactions with a bank payee text, 14 keys.`,
      'written 5, already known 0, the payee\'s own key 8, more than one payee (left out) 1, payee not in the budget 0',
    ])
    expect(c.out.join('\n')).not.toMatch(/SYNTH|ACME|not-a-real-password/)
    expect(await rows(db, `select k.key, p.name as payee, k.source, k.created_by from public.payee_keys k
                           join public.payees p on p.id = k.payee_id where k.budget_id = $1 order by k.key`, [budget])).toEqual([
      { key: 'ACME PAYROLL', payee: 'Salary', source: 'ynab', created_by: 'migrate-ynab' },
      { key: 'DUNNES STORES SYNTH', payee: 'Dunnes', source: 'ynab', created_by: 'migrate-ynab' },
      { key: 'SUPERVALU SYNTH', payee: 'SuperValu', source: 'ynab', created_by: 'migrate-ynab' },
      { key: 'SYNTH LANDLORD', payee: 'Landlord', source: 'ynab', created_by: 'migrate-ynab' },
      { key: 'SYNTH MERCHANT', payee: 'Unknown Merchant', source: 'ynab', created_by: 'migrate-ynab' },
    ])
    // one bulk audit row, no row per key
    expect(await rows(db, `select table_name, action, new -> 'counts' ->> 'written' as written from public.audit_log
                           where budget_id = $1 and table_name = 'payee_keys'`, [budget]))
      .toEqual([{ table_name: 'payee_keys', action: 'bulk', written: '5' }])

    const again = io(env, withDb())
    expect(await main(['aliases', '--budget', budget, '--from', GOOD, '--db', 'MIGRATE_DB_URL'], again.io)).toBe(0)
    expect(again.out[1]).toBe('written 0, already known 5, the payee\'s own key 8, more than one payee (left out) 1, payee not in the budget 0')
    expect(await rows(db, `select count(*)::int as n from public.audit_log where budget_id = $1 and table_name = 'payee_keys'`, [budget]))
      .toEqual([{ n: 1 }])
  })

  test('the bank\'s next row with such a text lands on the migrated payee', async () => {
    const [{ id: account }] = await rows<{ id: string }>(db,
      `select id from public.accounts where budget_id = $1 and name = 'Current'`, [budget])
    await asUser(db, w, (tx) => tx.query(`select public.import_rows(gen_random_uuid(), $1::jsonb, true)`, [JSON.stringify({
      account_id: account, file_name: 'after-cutover.csv', today: '2027-03-05',
      rows: [{ line: 2, date: '2027-03-01', amount: 210000, payee_raw: 'ACME PAYROLL MAR' },
             { line: 3, date: '2027-03-02', amount: -4550, payee_raw: 'VDP-SUPERVALU SYNTH 2207' }],
    })]))
    expect(await rows(db, `select p.name as payee, t.source_ref ->> 'payee_match' as how from public.transactions t
                           join public.payees p on p.id = t.payee_id
                           where t.account_id = $1 and t.import_source = 'csv' order by t.date`, [account])).toEqual([
      { payee: 'Salary', how: 'name key' },  // ACME PAYROLL, the month dropped
      { payee: 'SuperValu', how: 'name key' },
    ])
  })

  test('refused: a budget that is not an id, a budget that does not exist', async () => {
    const bad = io(env, withDb())
    expect(await main(['aliases', '--budget', 'Alice', '--from', GOOD, '--db', 'MIGRATE_DB_URL'], bad.io)).toBe(2)
    const none = io(env, withDb())
    expect(await main(['aliases', '--budget', '11111111-2222-4333-8444-555555555555', '--from', GOOD, '--db', 'MIGRATE_DB_URL'],
                      none.io)).toBe(1)
    expect(none.err[0]).toMatch(/no budget 11111111/)
  })
})
