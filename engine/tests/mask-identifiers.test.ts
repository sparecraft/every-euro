// Migration 20261024110400 (docs/bank-sync.md §5 "Payee identity (2026-10-24)"): the account
// identifiers in rows stored before eb-rows.ts masked them are masked as maskAccounts() masks a new
// row, in transactions.source_ref.raw, bank_rows.payload.raw, finished runs' pending rows and the
// audit log's copies; a second run changes nothing. The identifiers here are invented (MOCK).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { maskAccounts } from '../../supabase/functions/_shared/eb-rows.ts'
import type { Transaction } from '../../supabase/functions/_shared/eb-client.ts'
import { freshDb } from './harness'
import { seedWorld, type World } from './seed'

const MIGRATION = readFileSync(join(fileURLToPath(new URL('.', import.meta.url)),
  '../../supabase/migrations/20261024110400_mask_stored_identifiers.sql'), 'utf8')

let db: PGlite
let world: World
beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
})
const pg = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows

/** A bank row as rows were stored before the masking: both sides' accounts in full. */
const unmasked = (n: string) => ({
  entry_reference: `old-${n}`, transaction_amount: { currency: 'EUR', amount: '40.00' }, credit_debit_indicator: 'DBIT',
  status: 'BOOK', booking_date: '2026-10-01', creditor: { name: 'OLD LANDLORD' },
  creditor_account: { iban: `IE00 MOCK 9900 0000 0000 ${n}`, currency: 'EUR' },
  debtor_account: { other: { identification: `BKIE 9000 1712 34${n}`, scheme_name: 'BBAN' } },
}) as unknown as Transaction

describe('masking the identifiers already stored', () => {
  test('source_ref.raw, held rows, finished runs and the audit log; a running run is left alone; twice changes nothing', async () => {
    const W = world.budgets.W
    // as postgres with the audit on: the insert's audit row keeps the identifiers too
    const [{ id: txn }] = await pg<{ id: string }>(
      `insert into public.transactions (budget_id, account_id, date, amount, cleared, approved, import_source, source_ref)
       values ($1, $2, '2026-10-01', -4000, 'cleared', false, 'enable_banking', jsonb_build_object('raw', $3::jsonb, 'line', 1))
       returning id`, [W.budget, W.current, JSON.stringify(unmasked('55'))])
    const masked = maskAccounts(unmasked('56'))
    const [{ id: already }] = await pg<{ id: string }>(
      `insert into public.transactions (budget_id, account_id, date, amount, cleared, approved, import_source, source_ref)
       values ($1, $2, '2026-10-01', -4100, 'cleared', false, 'enable_banking', jsonb_build_object('raw', $3::jsonb))
       returning id`, [W.budget, W.current, JSON.stringify(masked)])
    const [{ id: held }] = await pg<{ id: string }>(
      `insert into public.bank_rows (bank_account_id, bank_status, booking_date, amount, currency, payload, held_reason)
       select ba.id, 'booked', '2026-10-01', -4000, 'EUR', jsonb_build_object('raw', $1::jsonb, 'key', 'eb:old'), 'unmapped'
       from public.bank_accounts ba where ba.account_id is null limit 1 returning id`, [JSON.stringify(unmasked('57'))])
    const state = (n: string) => JSON.stringify({ v: 1, psu: null, accounts: [
      { id: 'a', uid: null, hash: 'h', step: 'pending', pending: [{ date: '2026-10-01', amount: -4000, raw: unmasked(n) }] },
      { id: 'b', uid: null, hash: 'h2', step: 'done' }] })
    const [{ id: done }] = await pg<{ id: string }>(
      `insert into public.sync_runs (job, status, state) values ('fx-rates', 'ok', $1::jsonb) returning id`, [state('58')])
    const [{ id: running }] = await pg<{ id: string }>(
      `insert into public.sync_runs (job, status, state) values ('fx-rates', 'running', $1::jsonb) returning id`, [state('59')])
    const versions = async () => (await pg<{ version: number }>(
      `select version from public.transactions where id in ($1, $2) order by id`, [txn, already])).map((r) => r.version)
    const before = await versions()
    // the insert's audit row holds it, as the rows stored before the masking do
    expect(await pg(`select count(*)::int as n from public.audit_log a where a::text ~ 'IE00 MOCK 9900 0000 0000 55'`))
      .toEqual([{ n: 1 }])

    await db.exec(MIGRATION)
    const raw = (await pg<{ raw: Transaction }>(`select source_ref -> 'raw' as raw from public.transactions where id = $1`, [txn]))[0]!.raw
    // exactly what eb-rows.ts keeps for a new row
    expect(raw).toEqual(maskAccounts(unmasked('55')))
    expect(raw.creditor_account).toEqual({ iban: 'IE00…0055' })
    expect(raw.debtor_account).toEqual({ other: { identification: '…3455', scheme_name: 'BBAN' } })
    expect((await pg<{ ref: Record<string, unknown> }>(`select source_ref as ref from public.transactions where id = $1`, [txn]))[0]!.ref)
      .toMatchObject({ line: 1 })
    expect((await pg<{ raw: unknown }>(`select payload -> 'raw' as raw from public.bank_rows where id = $1`, [held]))[0]!.raw)
      .toEqual(maskAccounts(unmasked('57')))
    const runRaw = async (id: string) => (await pg<{ raw: unknown }>(
      `select state #> '{accounts,0,pending,0,raw}' as raw from public.sync_runs where id = $1`, [id]))[0]!.raw
    expect(await runRaw(done)).toEqual(maskAccounts(unmasked('58')))
    expect(await runRaw(running)).toEqual(unmasked('59'))
    expect((await pg(`select state -> 'accounts' -> 1 as b from public.sync_runs where id = $1`, [done]))[0])
      .toEqual({ b: { id: 'b', uid: null, hash: 'h2', step: 'done' } })
    // nothing stored still holds the masked identifiers, the running run's own aside; no audit row was added
    const tables = await pg<{ t: string }>(
      `select table_schema || '.' || quote_ident(table_name) as t from information_schema.tables
       where table_schema in ('public', 'private') and table_type = 'BASE TABLE'`)
    for (const { t } of tables) {
      expect({ t, rows: await pg(`select 1 from ${t} x where x::text ~ 'IE00 MOCK 9900 0000 0000 5[578]|1712 345[578]' limit 1`) })
        .toEqual({ t, rows: [] })
    }
    expect(await pg(`select count(*)::int as n from public.audit_log where table_name = 'transactions' and action = 'update'
                     and row_key ->> 'id' in ($1, $2)`, [txn, already])).toEqual([{ n: 0 }])
    // the row masked by eb-rows.ts was not written; the other changed once
    const after = await versions()
    expect(after.filter((v, i) => v !== before[i]).length).toBe(1)

    await db.exec(MIGRATION)
    expect(await versions()).toEqual(after)
    expect(await runRaw(done)).toEqual(maskAccounts(unmasked('58')))
  })
})
