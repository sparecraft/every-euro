// CSV import (docs/bank-sync.md §4): the normalised rows go to import_rows() twice with the
// same new batch id, first as a dry run (p_commit false: counts and held rows, nothing written)
// and then, once the person confirms, for real. The file itself never leaves the phone.
import type { NormalisedRow } from '../import'
import type { IsoDate } from '../lib/dates'
import { check } from '../lib/errors'
import type { Db } from './db'

export interface HeldRow {
  line: number
  date: IsoDate
  amount: number
  payee_raw: string | null
  status: string
  reason: 'future_date' | 'before_opening' | string
}

/** What import_rows() did, or would do in a dry run. */
export interface ImportResult {
  batch_id: string
  committed: boolean
  rows: number
  /** inserted, pending ones included */
  new: number
  pending: number
  /** already in the register (or delivered by the bank) */
  duplicate: number
  /** rows entered by hand or pending ones that the file's rows became */
  matched: number
  /** pending rows the bank reverted, removed */
  reverted: number
  skipped: number
  held: number
  transfers: number
  ambiguous: number
  auto_approved: number
  /** new rows that may be a payment entered by hand: asked on the review list (absent before migration 20261026120000) */
  possible_match?: number
  held_rows: HeldRow[]
  /** the file's lines already in the register (duplicate and matched); absent before the 20261022120000 migration */
  duplicate_lines?: number[]
}

export interface ImportInput {
  batchId: string
  accountId: string
  fileName: string
  today: IsoDate
  rows: NormalisedRow[]
}

export async function importRows(db: Db, input: ImportInput, commit: boolean): Promise<ImportResult> {
  return check(await db.rpc('import_rows', {
    p_batch: input.batchId,
    p_rows: { account_id: input.accountId, file_name: input.fileName, today: input.today, source: 'csv', rows: input.rows },
    p_commit: commit,
  })) as ImportResult
}

/** A random batch id (crypto.randomUUID where the browser has it). */
export function newBatchId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const b = crypto.getRandomValues(new Uint8Array(16))
  b[6] = (b[6]! & 0x0f) | 0x40
  b[8] = (b[8]! & 0x3f) | 0x80
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}
