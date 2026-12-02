// The floating "+ Transaction" of the budget and accounts screens: the add-transaction sheet
// (TransactionForm) for any open account, starting on the account a row was last added to on
// this device, else the first cash account.
import { useQuery } from '@tanstack/react-query'
import { budgetKeys, fetchCategories, fetchGroups } from '../api/budget'
import { useDb } from '../api/db'
import { fetchPayees, registerKeys } from '../api/register'
import type { AccountBalance } from '../api/types'
import { ErrorText, Loading, Sheet } from '../components/ui'
import type { IsoDate } from '../lib/dates'
import { messageOf } from '../lib/errors'
import { recall } from '../lib/storage'
import { useBudgets } from '../pages/AppShell'
import { lastAccountKey, TransactionForm } from './TransactionForm'
import { useAccounts } from './useRegister'

/** The account a new row starts on: the last one used here if it is still open, else the first cash account. */
export function startAccount(accounts: AccountBalance[], last: string | null): AccountBalance | undefined {
  const open = accounts.filter((a) => !a.closed)
  return open.find((a) => a.account_id === last) ?? open.find((a) => a.on_budget) ?? open[0]
}

export function QuickAdd({ budgetId, today, onClose }: { budgetId: string; today: IsoDate; onClose: () => void }) {
  const db = useDb()
  const accounts = useAccounts(budgetId)
  const categories = useQuery({ queryKey: budgetKeys.categories(budgetId), queryFn: () => fetchCategories(db, budgetId) })
  const groups = useQuery({ queryKey: budgetKeys.groups(budgetId), queryFn: () => fetchGroups(db, budgetId) })
  const payees = useQuery({ queryKey: registerKeys.payees(budgetId), queryFn: () => fetchPayees(db, budgetId) })
  const currency = (useBudgets().data ?? []).find((b) => b.id === budgetId)?.currency ?? 'EUR'
  const loading = [accounts, categories, groups, payees].some((q) => q.isPending)
  const account = startAccount(accounts.data ?? [], recall(lastAccountKey(budgetId)))
  if (loading || !account) {
    return (
      <Sheet title="Add transaction" onClose={onClose}>
        {loading ? <Loading rows={3} /> : accounts.error ? <ErrorText error={`Your accounts did not load: ${messageOf(accounts.error)}`} /> : (
          <p className="py-6 text-center text-body text-ink-2">Open an account first, on the Accounts screen.</p>
        )}
      </Sheet>
    )
  }
  return (
    <TransactionForm budgetId={budgetId} account={account} accounts={accounts.data ?? []} categories={categories.data ?? []}
                     groups={groups.data ?? []} payees={payees.data ?? []} today={today} row={null} budgetCurrency={currency}
                     onClose={onClose} pickAccount />
  )
}
