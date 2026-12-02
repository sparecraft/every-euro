// What every bank adapter produces (docs/bank-sync.md §1, §4): the normalised row that
// import_rows() takes, plus what the adapter could not use. Amounts are signed integer cents
// in the account's currency; dates are YYYY-MM-DD as the bank printed them.
import type { IsoDate } from '../lib/dates'

export type BankId = 'revolut' | 'aib' | 'boi' | 'ptsb'

export interface NormalisedRow {
  /** the line in the file, for messages and the held-rows list */
  line: number
  /** the bank's date for this row (Revolut: Completed Date when completed, Started Date otherwise) */
  date: IsoDate
  /** when the payment was made, if the bank says so separately (Revolut's Started Date) */
  transaction_date?: IsoDate
  amount: number
  /** as the file says; null when the file has no currency column */
  currency: string | null
  payee_raw: string
  memo: string | null
  status: 'booked' | 'pending' | 'reverted'
  /** a Revolut fee, imported as its own row */
  fee?: true
}

export interface SkippedLine {
  line: number
  reason: string
}

export interface ParseResult {
  bank: BankId
  bankName: string
  rows: NormalisedRow[]
  skipped: SkippedLine[]
  /** distinct currencies in the file (Revolut, AIB) */
  currencies: string[]
  /** things to tell the person before importing */
  warnings: string[]
}

/** A file the importer cannot read: the message is for the person. */
export class ImportError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ImportError'
  }
}
