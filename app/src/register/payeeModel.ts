// What the payee field offers (docs/bank-sync.md §7 "Transfers in the payee field"), as a pure
// function of the budget's accounts and payees, the row's own account and direction, and what is
// typed, as YNAB's payee field does:
//   transfers  "Payments and Transfers": "Transfer to <account>" (an outflow) or "Transfer from
//              <account>" (an inflow) for every other open account, in the budget's order; a
//              tracking (off-budget) account is marked
//   payees     "Saved payees": the names that start with what is typed first, then the rest, in
//              name order, at most PAYEE_LIMIT (`more` says how many were left out)
// Typing matches every word somewhere in the label, ignoring case and accents (pickerModel's
// fold); a transfer is also found by "transfer" or "payment".
import type { AccountBalance, Payee } from '../api/types'
import { fold } from './pickerModel'

export const PAYEE_LIMIT = 60

export type PayeeOption =
  | { kind: 'transfer'; key: string; accountId: string; label: string; tracking: boolean }
  | { kind: 'payee'; key: string; name: string }

export interface PayeeList {
  transfers: PayeeOption[]
  payees: PayeeOption[]
  /** saved payees that match but are not listed */
  more: number
}

/** "Transfer to Savings" for an outflow, "Transfer from Savings" for an inflow. */
export const transferLabel = (outflow: boolean, accountName: string) => `Transfer ${outflow ? 'to' : 'from'} ${accountName}`

export function payeeOptions({ accounts, payees, ownAccountId, outflow, query }: {
  accounts: AccountBalance[]
  payees: Payee[]
  ownAccountId: string
  outflow: boolean
  query: string
}): PayeeList {
  const words = fold(query).split(/\s+/).filter(Boolean)
  const hit = (text: string) => {
    const hay = fold(text)
    return words.every((w) => hay.includes(w))
  }
  const transfers: PayeeOption[] = accounts
    .filter((a) => !a.closed && a.account_id !== ownAccountId)
    .map((a) => ({ kind: 'transfer' as const, key: `transfer:${a.account_id}`, accountId: a.account_id,
                   label: transferLabel(outflow, a.account_name), tracking: !a.on_budget }))
    .filter((o) => hit(`${o.label} payments transfers`))
  const first = words[0]
  const starts = (name: string) => (first !== undefined && fold(name).startsWith(first) ? 0 : 1)
  const matching = payees.filter((p) => hit(p.name))
    .sort((a, b) => starts(a.name) - starts(b.name) || a.name.localeCompare(b.name))
  const shown = matching.slice(0, PAYEE_LIMIT)
  return {
    transfers,
    payees: shown.map((p) => ({ kind: 'payee' as const, key: `payee:${p.id}`, name: p.name })),
    more: matching.length - shown.length,
  }
}
