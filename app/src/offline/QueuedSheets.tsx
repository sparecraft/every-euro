// The sheets of the adds kept on the phone (queue.ts):
//   QueuedEntrySheet  one add, opened from its register row or from the list: what it is, where it
//                     stands (saved on this phone at 08:12, being sent, or refused with the
//                     database's words), Edit (the add form, starting from it; saving sends it with
//                     its client id) and Discard (tap twice; it was never in the budget)
//   QueueListSheet    every add kept on the phone for this login, by budget (the offline strip's
//                     "2 waiting", "Review"); a row opens its sheet
// A kept add is not in the database, so nothing here changes a number; the sheet says so.
import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { budgetKeys, fetchCategories, fetchGroups } from '../api/budget'
import { useDb } from '../api/db'
import { fetchPayees, registerKeys } from '../api/register'
import type { AccountBalance } from '../api/types'
import { ChevronRight, CloudOffIcon, EditIcon, RefreshIcon, TransferIcon } from '../components/icons'
import { Banner, Button, Loading, Money, Sheet, useNotice } from '../components/ui'
import { dayLabel, todayDublin } from '../lib/dates'
import { useBudgets } from '../pages/AppShell'
import { describe, QueuedBadge } from '../register/RegisterRows'
import { TransactionForm } from '../register/TransactionForm'
import { TransferForm } from '../register/TransferForm'
import { useAccounts } from '../register/useRegister'
import { accountsOf, removeEntry, useQueue, type QueuedAdd } from './queue'
import { keptAt } from './when'
import { queuedRows, type ListRow } from './rows'

/** The lists the add forms need, for one budget (the registers' own queries, so usually cached). */
function useBudgetLists(budgetId: string) {
  const db = useDb()
  const accounts = useAccounts(budgetId)
  const categories = useQuery({ queryKey: budgetKeys.categories(budgetId), queryFn: () => fetchCategories(db, budgetId) })
  const groups = useQuery({ queryKey: budgetKeys.groups(budgetId), queryFn: () => fetchGroups(db, budgetId) })
  const payees = useQuery({ queryKey: registerKeys.payees(budgetId), queryFn: () => fetchPayees(db, budgetId) })
  const budget = (useBudgets().data ?? []).find((b) => b.id === budgetId)
  return {
    accounts: accounts.data ?? [], categories: categories.data ?? [], groups: groups.data ?? [], payees: payees.data ?? [],
    currency: budget?.currency ?? 'EUR', budgetName: budget?.name ?? null,
    loading: [accounts, categories, groups].some((q) => q.isPending),
  }
}

/**
 * An entry as the row its register shows (a transfer: its outflow side). An account not loaded
 * (offline, nothing kept of it) is named "Account", so the entry is still listed and can go.
 */
function rowOf(e: QueuedAdd, sending: string | null, accounts: AccountBalance[], lists: ReturnType<typeof useBudgetLists>): ListRow | undefined {
  const known = new Set(accounts.map((a) => a.account_id))
  const unknown = accountsOf(e).filter((id) => !known.has(id)).map((id): AccountBalance => ({
    account_id: id, account_name: 'Account', on_budget: true, currency: lists.currency, closed: false, balance_native: 0,
    balance_budget: 0, cleared_balance: 0, working_balance: 0,
  }))
  return queuedRows([e], sending, e.budgetId, accountsOf(e), [...accounts, ...unknown], lists.categories)[0]
}

export function QueuedEntrySheet({ budgetId, entryId, onClose }: { budgetId: string; entryId: string; onClose: () => void }) {
  const { entries, sending } = useQueue()
  const entry = entries.find((e) => e.id === entryId)
  const lists = useBudgetLists(budgetId)
  const [editing, setEditing] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const { notify } = useNotice()
  // sent (or discarded) while open: nothing left to show; an edit closes itself
  useEffect(() => { if (!entry && !editing) onClose() }, [entry, editing, onClose])
  if (!entry) return null
  const today = todayDublin()

  if (editing) {
    if (lists.loading) return <Sheet title="Edit transaction" onClose={onClose}><Loading rows={3} /></Sheet>
    if (entry.kind === 'transfer') {
      return (
        <TransferForm budgetId={budgetId} accountId={entry.input.fromAccountId} transferId={null} accounts={lists.accounts}
                      categories={lists.categories} groups={lists.groups} today={today} onClose={onClose} queued={entry} />
      )
    }
    const account = lists.accounts.find((a) => a.account_id === entry.input.accountId) ?? lists.accounts.find((a) => !a.closed)
    if (!account) return null
    return (
      <TransactionForm budgetId={budgetId} account={account} accounts={lists.accounts} categories={lists.categories}
                       groups={lists.groups} payees={lists.payees} today={today} row={null} budgetCurrency={lists.currency}
                       onClose={onClose} queued={entry} />
    )
  }

  const row = rowOf(entry, sending, lists.accounts, lists)
  const state = sending === entry.id ? 'sending' : entry.state
  const busy = state === 'sending'
  const title = state === 'attention' ? 'Needs attention' : state === 'sending' ? 'Sending…' : 'Waiting to sync'
  const discard = async () => {
    if (!confirm) return setConfirm(true)
    await removeEntry(entry.id)
    notify('Discarded. It was never in the budget.', 'info')
    onClose()
  }
  return (
    <Sheet title={title} onClose={onClose}>
      <div className="space-y-5">
        {row ? <Summary row={row} entry={entry} /> : null}
        {state === 'attention' ? (
          <Banner tone="negative" role="alert">
            <p className="font-semibold">The budget did not take it</p>
            <p className="mt-0.5 text-footnote text-ink-2">
              {entry.error ? `${entry.error.replace(/\.?$/, '.')} ` : ''}Change it and send it again, or discard it.
            </p>
          </Banner>
        ) : (
          <div className="flex items-start gap-3" role="status">
            <span className="grid size-10 shrink-0 place-items-center rounded-full bg-sunken text-ink-2">
              {busy ? <RefreshIcon size={19} className="animate-spin" /> : <CloudOffIcon size={20} />}
            </span>
            <div className="min-w-0 flex-1 pt-0.5">
              <p className="text-body font-semibold">{busy ? 'Sending it to the budget now' : `Saved on this phone ${keptAt(entry.createdAt)}`}</p>
              <p className="mt-0.5 text-footnote text-ink-2">
                It goes to the budget as soon as the phone is back online. Until then it is only on this phone: the budget,
                Ready to Assign and the account's balance do not count it yet.
              </p>
            </div>
          </div>
        )}
        <div className="space-y-2">
          <Button variant={state === 'attention' ? 'primary' : 'secondary'} size="lg" className="w-full" disabled={busy}
                  icon={<EditIcon size={18} />} onClick={() => setEditing(true)}>
            {state === 'attention' ? 'Change and send again' : 'Edit'}
          </Button>
          <Button variant="ghost" className="w-full text-negative hover:text-negative" disabled={busy} onClick={() => void discard()}>
            {confirm ? 'Tap again to discard' : 'Discard'}
          </Button>
        </div>
      </div>
    </Sheet>
  )
}

/** The add itself, as its register row reads: payee and amount, then account, day and category. */
function Summary({ row, entry }: { row: ListRow; entry: QueuedAdd }) {
  const transfer = entry.kind === 'transfer'
  const where = transfer ? `${row.account_name} → ${row.transfer_account_name ?? ''}` : row.account_name
  const what = transfer ? (row.category_name ?? '') : describe(row)
  return (
    <div className="rounded-card bg-sunken px-4 py-3.5" data-testid="queued-summary">
      <div className="flex items-baseline justify-between gap-3">
        <p className="flex min-w-0 items-center gap-2 text-headline font-semibold">
          {transfer ? <TransferIcon size={18} className="shrink-0 self-center text-ink-2" /> : null}
          <span className="truncate">{transfer ? 'Transfer' : row.payee_name ?? 'No payee'}</span>
        </p>
        <Money cents={transfer ? -row.amount : row.amount} currency={row.account_currency} kind={transfer ? 'plain' : 'flow'}
               className="shrink-0 font-display text-title font-bold" />
      </div>
      <p className="mt-1 text-footnote text-ink-2">{[where, dayLabel(row.date), what].filter(Boolean).join(' · ')}</p>
      {row.lines ? (
        <ul className="mt-2 space-y-0.5 border-t border-line pt-2 text-footnote">
          {row.lines.map((l) => (
            <li key={l.id} className="flex justify-between gap-3">
              <span className="min-w-0 truncate text-ink-2">{l.category_name ?? (l.transfer_account_name ? `To ${l.transfer_account_name}` : 'Uncategorised')}</span>
              <Money cents={l.amount} currency={row.account_currency} kind="flow" className="shrink-0" />
            </li>
          ))}
        </ul>
      ) : null}
      {row.memo ? <p className="mt-1 text-footnote text-ink-2">{row.memo}</p> : null}
    </div>
  )
}

/** Every add kept on the phone for this login, by budget; a row opens its sheet. */
export function QueueListSheet({ onClose }: { onClose: () => void }) {
  const { entries } = useQueue()
  const [open, setOpen] = useState<QueuedAdd | null>(null)
  const budgets = [...new Set(entries.map((e) => e.budgetId))]
  const attention = entries.filter((e) => e.state === 'attention').length
  return (
    <>
      <Sheet title="Saved on this phone" onClose={onClose}>
        <div className="space-y-5">
          <p className="text-footnote text-ink-2">
            {entries.length === 0 ? 'Nothing is waiting: every transaction is in the budget.'
              : `${attention > 0 ? 'The budget did not take the ones marked. ' : ''}These go to the budget when the phone is online, in the order they were added; until then the budget does not count them.`}
          </p>
          {budgets.map((b) => (
            <BudgetGroup key={b} budgetId={b} entries={entries.filter((e) => e.budgetId === b)} labelled={budgets.length > 1}
                         onOpen={setOpen} />
          ))}
        </div>
      </Sheet>
      {open ? <QueuedEntrySheet budgetId={open.budgetId} entryId={open.id} onClose={() => setOpen(null)} /> : null}
    </>
  )
}

function BudgetGroup({ budgetId, entries, labelled, onOpen }: {
  budgetId: string; entries: QueuedAdd[]; labelled: boolean; onOpen: (e: QueuedAdd) => void
}) {
  const lists = useBudgetLists(budgetId)
  const { sending } = useQueue()
  return (
    <section aria-label={lists.budgetName ?? 'Budget'}>
      {labelled ? <h3 className="mb-1.5 px-1 text-footnote font-semibold text-ink-2">{lists.budgetName ?? 'Budget'}</h3> : null}
      <ul className="divide-y divide-line overflow-hidden rounded-card bg-surface shadow-card">
        {entries.map((e) => {
          const row = rowOf(e, sending, lists.accounts, lists)
          if (!row) return null
          const transfer = e.kind === 'transfer'
          return (
            <li key={e.id}>
              <button type="button" onClick={() => onOpen(e)} aria-label={`Open ${transfer ? 'transfer' : row.payee_name ?? 'transaction'} on ${row.date}`}
                      className="flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-sunken active:bg-sunken">
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline justify-between gap-3">
                    <span className="truncate text-body font-medium">{transfer ? `To ${row.transfer_account_name ?? ''}` : row.payee_name ?? 'No payee'}</span>
                    <Money cents={row.amount} currency={row.account_currency} kind="flow" className="shrink-0 text-body font-semibold" />
                  </span>
                  <span className="mt-0.5 flex items-center justify-between gap-3 text-footnote text-ink-2">
                    <span className="truncate">{[row.account_name, dayLabel(row.date)].join(' · ')}</span>
                    <QueuedBadge state={row.queued!.state} />
                  </span>
                </span>
                <ChevronRight size={18} className="shrink-0 text-muted" />
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
