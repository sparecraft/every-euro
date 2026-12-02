// Register queries (one account's, or the combined one of a scope's accounts), and mutations that
// reload the whole budget afterwards (every engine number may depend on the row) and explain
// EE409 in words. Everything lives under the budget's query key, so the budget's Realtime
// subscription (BudgetLayout) refetches either register when the other phone changes a row.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { accountKeys, fetchOverriddenIn } from '../api/accounts'
import { budgetKeys, fetchCategories, fetchGroups } from '../api/budget'
import { useDb } from '../api/db'
import {
  fetchAccounts, fetchCombinedRegister, fetchPayees, fetchRegister, fetchSearchPool, fetchUnclearedBudget, inScope, registerKeys,
  scopeTotals, type AccountScope, type SearchPool,
} from '../api/register'
import { useNotice } from '../components/ui'
import { isConflict, messageOf } from '../lib/errors'
import { useInvalidateBudget } from '../budget/useBudget'

export function useAccounts(budgetId: string) {
  const db = useDb()
  return useQuery({ queryKey: registerKeys.accounts(budgetId), queryFn: () => fetchAccounts(db, budgetId) })
}

/**
 * Every row of the budget for the register's search, read while a search is open
 * (fetchSearchPool): in full the first time, then only what changed, each time the budget's
 * writes or the other phone's (Realtime) touch it. Not refetched on focus: a search typed on
 * the bus does not reread the history when the app comes back.
 */
export function useSearchPool(budgetId: string, enabled: boolean) {
  const db = useDb()
  const qc = useQueryClient()
  const key = registerKeys.searchPool(budgetId)
  return useQuery({
    queryKey: key,
    queryFn: () => fetchSearchPool(db, budgetId, qc.getQueryData<SearchPool>(key)),
    // a few megabytes of rows: let go of them half an hour after the last register screen closes
    enabled, refetchOnWindowFocus: false, gcTime: 30 * 60_000,
  })
}

export function useRegisterData(budgetId: string, accountId: string) {
  const db = useDb()
  const accounts = useAccounts(budgetId)
  const rows = useQuery({ queryKey: registerKeys.register(budgetId, accountId), queryFn: () => fetchRegister(db, budgetId, accountId) })
  const categories = useQuery({ queryKey: budgetKeys.categories(budgetId), queryFn: () => fetchCategories(db, budgetId) })
  const groups = useQuery({ queryKey: budgetKeys.groups(budgetId), queryFn: () => fetchGroups(db, budgetId) })
  const payees = useQuery({ queryKey: registerKeys.payees(budgetId), queryFn: () => fetchPayees(db, budgetId) })
  const all = [accounts, rows, categories, groups, payees]
  return {
    accounts: accounts.data ?? [],
    account: accounts.data?.find((a) => a.account_id === accountId) ?? null,
    rows: rows.data ?? [],
    categories: categories.data ?? [],
    groups: groups.data ?? [],
    payees: payees.data ?? [],
    loading: all.some((q) => q.isPending),
    error: all.find((q) => q.error)?.error ?? null,
  }
}

/**
 * The combined register: the newest `limit` rows of the scope's open accounts, and the scope's
 * totals in the budget currency. A foreign-currency account in the scope adds two small reads:
 * its uncleared rows' budget-currency amounts (for the cleared total) and the rows whose amount
 * was set by hand. While a bigger page loads the rows already shown stay.
 */
export function useCombinedRegisterData(budgetId: string, scope: AccountScope, limit: number, budgetCurrency: string) {
  const db = useDb()
  const accounts = useAccounts(budgetId)
  const scoped = (accounts.data ?? []).filter((a) => inScope(a, scope))
  const ids = scoped.map((a) => a.account_id)
  const foreignIds = scoped.filter((a) => a.currency !== budgetCurrency).map((a) => a.account_id)
  const rows = useQuery({
    queryKey: registerKeys.combined(budgetId, scope, ids, limit),
    queryFn: () => fetchCombinedRegister(db, budgetId, ids, limit),
    enabled: ids.length > 0,
    // "Load more" keeps the rows on screen; another scope starts afresh
    placeholderData: (previous, previousQuery) => previousQuery?.queryKey[4] === scope ? previous : undefined,
  })
  const uncleared = useQuery({
    queryKey: registerKeys.unclearedForeign(budgetId, foreignIds),
    queryFn: () => fetchUnclearedBudget(db, foreignIds),
    enabled: foreignIds.length > 0,
  })
  const overridden = useQuery({
    queryKey: accountKeys.overriddenIn(budgetId, foreignIds),
    queryFn: () => fetchOverriddenIn(db, foreignIds),
    enabled: foreignIds.length > 0,
  })
  const categories = useQuery({ queryKey: budgetKeys.categories(budgetId), queryFn: () => fetchCategories(db, budgetId) })
  const groups = useQuery({ queryKey: budgetKeys.groups(budgetId), queryFn: () => fetchGroups(db, budgetId) })
  const payees = useQuery({ queryKey: registerKeys.payees(budgetId), queryFn: () => fetchPayees(db, budgetId) })
  const frame = [accounts, categories, groups, payees, ...(foreignIds.length > 0 ? [uncleared] : [])]
  return {
    accounts: accounts.data ?? [],
    scoped,
    totals: scopeTotals(scoped, budgetCurrency, uncleared.data ?? new Map()),
    rows: rows.data ?? [],
    setByHand: overridden.data ?? new Set<string>(),
    categories: categories.data ?? [],
    groups: groups.data ?? [],
    payees: payees.data ?? [],
    /** the accounts, categories and payees (the frame of the screen) */
    loading: frame.some((q) => q.isPending),
    /** the rows of this scope, before the first page is in */
    rowsLoading: ids.length > 0 && rows.isPending,
    /** a bigger page (or a refetch) is on its way */
    fetching: rows.isFetching,
    error: [...frame, rows].find((q) => q.error)?.error ?? null,
  }
}

/** A write that reloads the budget whatever happens, and says what went wrong. */
export function useBudgetWrite<A, R>(budgetId: string, fn: (db: ReturnType<typeof useDb>, args: A) => Promise<R>) {
  const db = useDb()
  const invalidate = useInvalidateBudget(budgetId)
  const { notify } = useNotice()
  return useMutation({
    mutationFn: (args: A) => fn(db, args),
    onSettled: () => invalidate(),
    onError: (e) => notify(isConflict(e) ? 'This row changed on the other phone a moment ago. It is reloaded; try again.' : messageOf(e), 'error'),
  })
}
