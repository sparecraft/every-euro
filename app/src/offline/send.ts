// Sending an add with its client id, and telling the three outcomes apart: in (a row id),
// unreachable (no connection, or no answer in time: keep it on the phone and try again later),
// or refused by the database (a closed account, a missing category: say why and let the person
// change it). Shared by the forms (an add tried at once) and sync.ts (an add sent from the queue).
import type { Db } from '../api/db'
import { addTransaction, saveTransfer, type TransactionInput, type TransferInput } from '../api/register'
import { isMissingFunction, isNetworkError } from '../lib/errors'
import { offlineAddsSupport, queueUser, setOfflineAddsSupport } from './queue'

/** What a form says when it kept an add on the phone. */
export const KEPT_NOTICE = 'Saved on this phone. It goes to the budget when you are back online.'

/**
 * add_transaction with the client id when the database takes one. A database without it
 * (PGRST202: the migration not applied, or taken back) is remembered and the add goes without.
 * Returns the row's id.
 */
export async function addOnce(db: Db, input: TransactionInput, clientId: string): Promise<string> {
  if (offlineAddsSupport() !== true) return addTransaction(db, input)
  try {
    return await addTransaction(db, input, clientId)
  } catch (e) {
    if (!isMissingFunction(e)) throw e
    setOfflineAddsSupport(false)
    return addTransaction(db, input)
  }
}

/** save_transfer for a new transfer, as addOnce. Returns the transfer's id. */
export async function transferOnce(db: Db, t: TransferInput, clientId: string): Promise<string> {
  if (offlineAddsSupport() !== true || t.transferId !== null) return saveTransfer(db, t)
  try {
    return await saveTransfer(db, t, clientId)
  } catch (e) {
    if (!isMissingFunction(e)) throw e
    setOfflineAddsSupport(false)
    return saveTransfer(db, t)
  }
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : typeof e === 'object' && e !== null ? String((e as { message?: unknown }).message ?? '') : '')
const codeOf = (e: unknown) => (typeof e === 'object' && e !== null && typeof (e as { code?: unknown }).code === 'string'
  ? (e as { code: string }).code : '')

/** No connection, or no answer in time (the add may or may not have arrived: sending it again is safe). */
export function isUnreachable(e: unknown): boolean {
  return isNetworkError(e) || /^(AbortError|TimeoutError)\b/.test(messageOf(e))
}

/** Faults that pass by themselves: two writes meeting, the server busy or restarting, an expired login. */
const PASSING = new Set(['EE409', '40P01', '40001', '55P03', 'PGRST000', 'PGRST001', 'PGRST002', 'PGRST003', 'PGRST301', 'PGRST302', 'PGRST303'])

/**
 * The database said no to this add (it has a code and it is not a passing fault): only a change to
 * the add helps. Anything else (no connection, a passing fault, an answer without a code) waits.
 */
export function isRefusal(e: unknown): boolean {
  if (isUnreachable(e)) return false
  const code = codeOf(e)
  if (!code || PASSING.has(code) || /^(08|53|57)/.test(code)) return false
  // the request went without a session (its refresh failed a moment ago)
  if (code === '42501' && /signed-in user is required/i.test(messageOf(e))) return false
  return true
}

/** An add that failed this way may wait on the phone: unreachable, the database takes client ids, and someone is signed in. */
export function canQueue(e: unknown): boolean {
  return isUnreachable(e) && offlineAddsSupport() === true && queueUser() !== null
}
