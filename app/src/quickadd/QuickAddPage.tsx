// The quick-add link's screen (/b/<budget>/add?…, and /add for the budget last opened here): the
// add-transaction sheet (register/TransactionForm) filled in from the link (parse.ts), on the
// account the link names. What the link gave that could not be used is said in a notice ("No
// category is called …, so it is Uncategorised"). Adding the row goes on to that account's
// register (the account the row went to, also when it was changed in the form); closing the sheet
// without adding goes to Accounts. Signed out, the app's AuthGate shows the login first and this
// screen follows at the same address.
// Whether the sheet closed because a row was added is read from the mutation cache (the form's own
// add, with the account in its input), so the form needs no hook for it.
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useRef } from 'react'
import { budgetKeys, fetchCategories, fetchGroups } from '../api/budget'
import { useDb } from '../api/db'
import { fetchPayees, registerKeys } from '../api/register'
import { ErrorText, Loading, PageHeader, Sheet, useNotice } from '../components/ui'
import type { IsoDate } from '../lib/dates'
import { messageOf } from '../lib/errors'
import { recall } from '../lib/storage'
import { useBudgets } from '../pages/AppShell'
import { lastAccountKey, TransactionForm } from '../register/TransactionForm'
import { useAccounts } from '../register/useRegister'
import { parseQuickAdd, resolveQuickAdd, startSummary } from './parse'

/** The account of a row added since `since` (ms): a settled add's input names it; null when none was added. */
export function addedSince(qc: QueryClient, since: number): string | null {
  for (const m of qc.getMutationCache().getAll()) {
    if (m.state.status !== 'success' || m.state.submittedAt < since) continue
    const input = (m.state.variables as { input?: { accountId?: unknown } } | undefined)?.input
    if (typeof input?.accountId === 'string') return input.accountId
  }
  return null
}

export function QuickAddPage({ budgetId, search, today, onAdded, onCancel }: {
  budgetId: string
  search: Record<string, unknown>
  today: IsoDate
  /** a row was added to this account */
  onAdded: (accountId: string) => void
  onCancel: () => void
}) {
  const db = useDb()
  const qc = useQueryClient()
  const { notify } = useNotice()
  const opened = useRef(Date.now())
  const accounts = useAccounts(budgetId)
  const categories = useQuery({ queryKey: budgetKeys.categories(budgetId), queryFn: () => fetchCategories(db, budgetId) })
  const groups = useQuery({ queryKey: budgetKeys.groups(budgetId), queryFn: () => fetchGroups(db, budgetId) })
  const payees = useQuery({ queryKey: registerKeys.payees(budgetId), queryFn: () => fetchPayees(db, budgetId) })
  const currency = (useBudgets().data ?? []).find((b) => b.id === budgetId)?.currency ?? 'EUR'
  const loading = [accounts, categories, groups, payees].some((q) => q.isPending)
  const failed = [accounts, categories, groups, payees].find((q) => q.error)?.error

  // the form takes its first values when it opens; a later reload of the accounts changes nothing in it
  const request = useMemo(() => parseQuickAdd(search, today), [search, today])
  const start = useMemo(() => loading || failed ? null : resolveQuickAdd(request, {
    accounts: accounts.data ?? [], categories: categories.data ?? [], currency, last: recall(lastAccountKey(budgetId)),
  }), [loading, failed, request, accounts.data, categories.data, currency, budgetId])

  const told = useRef(false)
  useEffect(() => {
    if (!start || told.current) return
    told.current = true
    for (const issue of start.issues) notify(issue, 'info')
  }, [start, notify])

  const close = () => {
    const added = addedSince(qc, opened.current)
    if (added) onAdded(added)
    else onCancel()
  }

  const header = (
    <PageHeader title="Quick add" subtitle={start ? startSummary(start, currency) || 'A new transaction from a link.' : 'A new transaction from a link.'} />
  )
  if (!start || !start.account) {
    return (
      <>
        {header}
        <Sheet title="Add transaction" onClose={onCancel}>
          {loading ? <Loading rows={3} /> : failed ? <ErrorText error={`This budget did not load: ${messageOf(failed)}`} /> : (
            <p className="py-6 text-center text-body text-ink-2">Open an account first, on the Accounts screen.</p>
          )}
        </Sheet>
      </>
    )
  }
  return (
    <>
      {header}
      <TransactionForm budgetId={budgetId} account={start.account} accounts={accounts.data ?? []} categories={categories.data ?? []}
                       groups={groups.data ?? []} payees={payees.data ?? []} today={today} row={null} prefill={start.prefill}
                       budgetCurrency={currency} onClose={close} pickAccount />
    </>
  )
}
