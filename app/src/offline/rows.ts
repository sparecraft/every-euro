// The queue's entries (queue.ts) as rows of a register, so an add made offline shows where it
// will be: at its date in its account's register and in the combined one, newest first within
// the day (it is the latest entered). A transfer shows on both sides. Each such row carries
// `queued` (its entry and state) and an id of its own; once the database has the row (its id is
// the entry's client id, a transfer's id the entry's), the server's row is shown and the queued
// one is not, so a row never shows twice while the queue lets go of it.
import type { AccountBalance, Category, RegisterRow, SplitLineView } from '../api/types'
import type { QueuedAdd } from './queue'

export interface QueuedMark {
  /** the entry's client id */
  id: string
  state: 'waiting' | 'attention' | 'sending'
  error: string | null
  createdAt: number
}

/** A register row, or a queued add drawn as one. */
export type ListRow = RegisterRow & { queued?: QueuedMark }

const base = {
  payee_id: null, transfer_id: null, transfer_account_id: null, transfer_account_name: null, fx_rate_micro: null, approved: true,
  kind: 'normal', is_split: false, lines: null, version: 0, bank_payee_raw: null, bank_status: null,
} as const

/** The entries of `budgetId` as rows of the accounts in `accountIds`. */
export function queuedRows(entries: QueuedAdd[], sending: string | null, budgetId: string, accountIds: Iterable<string>,
                           accounts: AccountBalance[], categories: Category[]): ListRow[] {
  const shown = new Set(accountIds)
  const account = (id: string) => accounts.find((a) => a.account_id === id)
  const category = (id: string | null) => (id ? categories.find((c) => c.id === id) : undefined)
  const out: ListRow[] = []
  for (const e of entries) {
    if (e.budgetId !== budgetId) continue
    const queued: QueuedMark = { id: e.id, state: sending === e.id ? 'sending' : e.state, error: e.error, createdAt: e.createdAt }
    if (e.kind === 'transaction') {
      const a = account(e.input.accountId)
      if (!a || !shown.has(a.account_id)) continue
      const cat = category(e.input.categoryId)
      const lines: SplitLineView[] | null = e.lines?.map((l, i) => ({
        id: `${e.id}:${i}`, amount: l.amount, amount_budget: l.amount, category_id: l.category_id,
        category_name: category(l.category_id)?.name ?? null, transfer_id: l.transfer_account_id ? `${e.id}:${i}` : null,
        transfer_account_name: l.transfer_account_id ? account(l.transfer_account_id)?.account_name ?? null : null, memo: l.memo,
      })) ?? null
      out.push({
        ...base, id: `queued:${e.id}`, date: e.input.date, account_id: a.account_id, account_name: a.account_name, on_budget: a.on_budget,
        account_currency: a.currency, payee_name: e.input.payee, category_id: lines ? null : e.input.categoryId,
        category_name: lines ? null : cat?.name ?? null,
        role: !a.on_budget ? 'off_budget' : lines ? 'activity' : cat?.is_inflow ? 'income' : cat ? 'activity' : 'uncategorised',
        amount: e.input.amount, amount_budget: e.input.amount, memo: e.input.memo, cleared: e.input.cleared,
        is_split: lines !== null, lines, queued,
      })
      continue
    }
    const from = account(e.input.fromAccountId)
    const to = account(e.input.toAccountId)
    if (!from || !to) continue
    const sides: [AccountBalance, AccountBalance, number][] = [[from, to, -e.input.amount], [to, from, e.input.toAmount ?? e.input.amount]]
    for (const [side, other, amount] of sides) {
      if (!shown.has(side.account_id)) continue
      const cat = side.on_budget && !other.on_budget ? category(e.input.categoryId) : undefined
      out.push({
        ...base, id: `queued:${e.id}:${amount < 0 ? 'from' : 'to'}`, date: e.input.date, account_id: side.account_id,
        account_name: side.account_name, on_budget: side.on_budget, account_currency: side.currency, payee_name: null,
        category_id: cat?.id ?? null, category_name: cat?.name ?? null, role: 'transfer', transfer_id: e.id,
        transfer_account_id: other.account_id, transfer_account_name: other.account_name, amount, amount_budget: amount,
        memo: e.input.memo, cleared: 'uncleared', queued,
      })
    }
  }
  return out
}

/**
 * The register's rows with the queued ones at their dates (date descending; within a day the
 * queued first, newest first), leaving out a queued row the server already has.
 */
export function withQueued(rows: RegisterRow[], queued: ListRow[]): ListRow[] {
  if (queued.length === 0) return rows
  const known = new Set<string>()
  for (const r of rows) {
    known.add(r.id)
    if (r.transfer_id) known.add(r.transfer_id)
  }
  const pending = queued.filter((q) => !known.has(q.queued!.id))
    .sort((a, b) => b.date.localeCompare(a.date) || b.queued!.createdAt - a.queued!.createdAt)
  const out: ListRow[] = []
  let i = 0
  for (const r of rows) {
    while (i < pending.length && pending[i]!.date >= r.date) out.push(pending[i++]!)
    out.push(r)
  }
  while (i < pending.length) out.push(pending[i++]!)
  return out
}

/**
 * The adds of these rows still waiting on the phone (a transfer within them counts once), and what
 * they move: `total` is meaningful when `currencies` has one entry.
 */
export function waitingSummary(rows: ListRow[]): { count: number; total: number; currencies: Set<string> } {
  const ids = new Set<string>()
  let total = 0
  const currencies = new Set<string>()
  for (const r of rows) {
    if (!r.queued) continue
    ids.add(r.queued.id)
    total += r.amount
    currencies.add(r.account_currency)
  }
  return { count: ids.size, total, currencies }
}
