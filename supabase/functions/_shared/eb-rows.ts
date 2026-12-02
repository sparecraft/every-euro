// Enable Banking transactions and balances → the normalised rows import_rows() takes
// (docs/bank-sync.md §1, §4; data-model.md §4). Pure functions, no I/O.
//
// * amount: transaction_amount.amount is unsigned text; DBIT is money out (negative), CRDT money
//   in. Integer cents, never through a float.
// * status: BOOK → booked, PDNG (and HOLD, a card reservation) → pending; any other status
//   (cancelled, rejected, scheduled, information) is skipped, and so is a row of amount 0 (a
//   card check: no money moved; bank-sync.md §4 "Migrated history and held rows").
// * date: a booked row's bank_date is its booking_date (else value_date, else transaction_date);
//   a pending row's is its transaction_date, else value_date (§4 step 4's first-seen date),
//   else booking_date, else the fetch's date.
// * bank_reference (booked rows only): eb:<identification_hash>:<entry_reference>; without an
//   entry_reference, eb:<identification_hash>:<booking_date>:<amount>:<n>, n counting the same
//   booking date and amount in this fetch (the counts travel with the run's state across pages
//   and hops). A pending row has none: import_rows() keys it by step 4's pending_key, which the
//   booked row that follows can claim. transaction_id is never used: it may change between
//   fetches (research.md §2).
// * payee_raw: the counterparty, creditor for money out and debtor for money in, else the
//   remittance information; bank_memo: the remittance information and note.
// * original_currency: exchange_rate.instructed_amount's currency when it differs, for step 2's
//   ±3%. raw: the bank's row as received, with every account identifier masked (maskIban).
// * counterparty_key: the other side's account (creditor_account for money out, debtor_account
//   for money in; an IBAN without spaces in capitals, else its other identification) as the
//   first 16 hex characters of its SHA-256, for the payee resolver (bank-sync.md §5 "Payee
//   identity"). The identifier itself leaves this function only masked.
// * merchant_category_code: the card merchant's category code (ISO 18245, four digits) when the bank
//   sends one, for the history signals of bank-sync.md §6 "Categories from history"; anything that
//   is not four digits is left out. CSV rows have none.
import type { AccountIdentification, Balance, Transaction } from './eb-client.ts'
import { sha256Hex } from './sha256.ts'

export interface BankRow {
  date: string
  transaction_date?: string
  value_date?: string
  amount: number
  currency: string
  status: 'booked' | 'pending'
  payee_raw: string | null
  memo: string | null
  bank_reference?: string
  entry_reference?: string
  original_currency?: string
  /** 16 hex characters of SHA-256 over the counterparty's account identifier */
  counterparty_key?: string
  /** the merchant's category code, four digits, when the bank sends one */
  merchant_category_code?: string
  raw: Transaction
}

const DATE = /^\d{4}-\d{2}-\d{2}$/
const day = (v: unknown): string | undefined => (typeof v === 'string' && DATE.test(v.slice(0, 10)) ? v.slice(0, 10) : undefined)

/** "12.30" → 1230, "-5" → -500, "0.005" → null (sub-cent amounts are not ours to round). */
export function toCents(text: unknown): number | null {
  if (typeof text !== 'string' && typeof text !== 'number') return null
  const m = /^([+-]?)(\d{1,13})(?:\.(\d{1,2})0*)?$/.exec(String(text).trim())
  if (!m) return null
  const cents = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0'))
  return m[1] === '-' ? -cents : cents
}

const clean = (s: unknown, max = 500): string | null => {
  if (typeof s !== 'string') return null
  const t = s.replace(/\s+/g, ' ').trim()
  return t ? t.slice(0, max) : null
}

/** Per fetch: how many booked rows without an entry_reference had this booking date and amount. */
export type NoRefCounts = Record<string, number>

export function normaliseTransaction(tx: Transaction, identificationHash: string, noref: NoRefCounts, today: string): BankRow | null {
  const status = tx.status === 'BOOK' ? 'booked' : tx.status === 'PDNG' || tx.status === 'HOLD' ? 'pending' : null
  if (!status) return null
  const unsigned = toCents(tx.transaction_amount?.amount)
  const currency = typeof tx.transaction_amount?.currency === 'string' ? tx.transaction_amount.currency.trim().toUpperCase() : ''
  if (unsigned === null || unsigned === 0 || !/^[A-Z]{3}$/.test(currency)) return null
  const amount = tx.credit_debit_indicator === 'DBIT' ? -Math.abs(unsigned)
    : tx.credit_debit_indicator === 'CRDT' ? Math.abs(unsigned) : unsigned

  const booking = day(tx.booking_date)
  const value = day(tx.value_date)
  const transaction = day(tx.transaction_date)
  const date = status === 'booked' ? booking ?? value ?? transaction : transaction ?? value ?? booking ?? today
  if (!date) return null

  const remittance = Array.isArray(tx.remittance_information)
    ? tx.remittance_information.filter((x): x is string => typeof x === 'string').join(' ') : ''
  const party = amount < 0 ? tx.creditor?.name : tx.debtor?.name
  const payee = clean(party, 200) ?? clean(remittance, 200)
  const memo = clean([remittance, typeof tx.note === 'string' ? tx.note : ''].filter((s) => s.trim() !== '').join(' / '))

  const row: BankRow = { date, amount, currency, status, payee_raw: payee, memo, raw: maskAccounts(tx) }
  if (status === 'booked') {
    if (transaction) row.transaction_date = transaction
  } else {
    row.transaction_date = transaction ?? value ?? date
  }
  if (value) row.value_date = value
  const entry = clean(tx.entry_reference, 200)
  if (entry) row.entry_reference = entry
  if (status === 'booked') {
    if (entry) row.bank_reference = `eb:${identificationHash}:${entry}`
    else {
      const k = `${date}:${amount}`
      noref[k] = (noref[k] ?? 0) + 1
      row.bank_reference = `eb:${identificationHash}:${date}:${amount}:${noref[k]}`
    }
  }
  const original = tx.exchange_rate?.instructed_amount?.currency
  if (typeof original === 'string' && /^[A-Za-z]{3}$/.test(original.trim()) && original.trim().toUpperCase() !== currency) {
    row.original_currency = original.trim().toUpperCase()
  }
  const key = counterpartyKey(tx, amount)
  if (key) row.counterparty_key = key
  const mcc = merchantCategoryCode(tx.merchant_category_code)
  if (mcc) row.merchant_category_code = mcc
  return row
}

/** "5411", 5411 or " 5411 " → "5411"; anything that is not four digits → undefined. */
export function merchantCategoryCode(v: unknown): string | undefined {
  const s = typeof v === 'number' && Number.isInteger(v) ? String(v).padStart(4, '0') : typeof v === 'string' ? v.trim() : ''
  return /^\d{4}$/.test(s) ? s : undefined
}

/** An account's identifier as one string: the IBAN without spaces in capitals, else the other identification. */
function accountIdentifier(account: AccountIdentification | null | undefined): string | null {
  if (!account || typeof account !== 'object') return null
  for (const v of [account.iban, account.other?.identification]) {
    if (typeof v === 'string') {
      const s = v.replace(/\s+/g, '').toUpperCase()
      if (s) return s
    }
  }
  return null
}

/**
 * The counterparty's account as 16 hex characters of SHA-256 (bank-sync.md §5 "Payee identity"):
 * the creditor's account for money out, the debtor's for money in; never the person's own side.
 */
export function counterpartyKey(tx: Transaction, amount: number): string | undefined {
  const id = accountIdentifier(amount < 0 ? tx.creditor_account : tx.debtor_account)
  return id ? sha256Hex(id).slice(0, 16) : undefined
}

/** "BKIE90001712345678" → "…5678": the last four characters of an identifier that is not an IBAN. */
function maskOther(id: unknown): string | null {
  if (typeof id !== 'string') return null
  const s = id.replace(/\s+/g, '')
  return s.length >= 8 ? `…${s.slice(-4)}` : null
}

/** The bank's row with both sides' account identifiers masked: what source_ref.raw and bank_rows keep. */
export function maskAccounts(tx: Transaction): Transaction {
  const out: Transaction = { ...tx }
  for (const side of ['creditor_account', 'debtor_account'] as const) {
    const account = tx[side]
    if (!account || typeof account !== 'object') continue
    const masked: AccountIdentification = {}
    if (account.iban !== undefined && account.iban !== null) masked.iban = maskIban(account.iban)
    if (account.other && typeof account.other === 'object') {
      masked.other = { identification: maskOther(account.other.identification) ?? undefined,
                       scheme_name: typeof account.other.scheme_name === 'string' ? account.other.scheme_name : undefined }
    }
    out[side] = masked
  }
  return out
}

export interface PickedBalance {
  amount: number
  type: string
  date: string | null
}

const BALANCE_PREFERENCE = ['CLBD', 'ITBD', 'CLAV']

/** CLBD, else ITBD, else CLAV, else the first one with a readable amount (bank-sync.md §8). */
export function pickBalance(balances: Balance[]): PickedBalance | null {
  const readable = balances.filter((b) => toCents(b.balance_amount?.amount) !== null && typeof b.balance_type === 'string')
  const best = BALANCE_PREFERENCE.map((t) => readable.find((b) => b.balance_type === t)).find((b) => b) ?? readable[0]
  if (!best) return null
  return {
    amount: toCents(best.balance_amount.amount)!,
    type: best.balance_type.slice(0, 8),
    date: day(best.reference_date) ?? day(best.last_change_date_time) ?? null,
  }
}

/** "IE00MOCK00000000000001" → "IE00…0001": enough to recognise an account, not to pay it. */
export function maskIban(iban: unknown): string | null {
  if (typeof iban !== 'string') return null
  const s = iban.replace(/\s+/g, '').toUpperCase()
  return s.length >= 8 ? `${s.slice(0, 4)}…${s.slice(-4)}` : null
}
