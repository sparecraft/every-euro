// Reports' queries. Each reads a window of months (model.fetchWindow): the last twelve, so every
// preset inside them shares one read and switching is instant, or a custom range on its own. All
// keys sit under the budget's, so the other phone's changes refetch them (BudgetLayout).
import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { accountKeys, fetchNetWorth } from '../api/accounts'
import { budgetKeys, fetchCategories, fetchGroups } from '../api/budget'
import { useDb } from '../api/db'
import { fetchIncomeRows, fetchNetWorthMonths, fetchTrendRows, reportKeys } from '../api/reports'
import type { Month } from '../lib/dates'
import { useBudgets } from '../pages/AppShell'
import { fetchWindow, withHiddenGroups, type MonthRange, type Order } from './model'

const STALE = 60_000

/** Categories' activity per month; a category of a hidden group counts as hidden (model.withHiddenGroups). */
export function useTrendRows(budgetId: string, range: MonthRange, current: Month) {
  const db = useDb()
  const w = fetchWindow(range, current)
  const q = useQuery({ queryKey: reportKeys.trends(budgetId, w.from, w.to), queryFn: () => fetchTrendRows(db, budgetId, w.from, w.to), staleTime: STALE })
  // shared with the budget screen's reads
  const categories = useQuery({ queryKey: budgetKeys.categories(budgetId), queryFn: () => fetchCategories(db, budgetId) })
  const groups = useQuery({ queryKey: budgetKeys.groups(budgetId), queryFn: () => fetchGroups(db, budgetId) })
  const rows = useMemo(() => withHiddenGroups(q.data ?? [], categories.data ?? [], groups.data ?? []),
    [q.data, categories.data, groups.data])
  return {
    rows, window: w, isPending: q.isPending || categories.isPending || groups.isPending,
    error: q.error ?? categories.error ?? groups.error,
    // the Categories filter's list (reports/categorySelection.ts)
    categories: categories.data, groups: groups.data,
  }
}

export function useIncomeRows(budgetId: string, range: MonthRange, current: Month) {
  const db = useDb()
  const w = fetchWindow(range, current)
  const q = useQuery({ queryKey: reportKeys.income(budgetId, w.from, w.to), queryFn: () => fetchIncomeRows(db, budgetId, w.from, w.to), staleTime: STALE })
  return { rows: q.data ?? [], isPending: q.isPending, error: q.error }
}

/** Month-end balances from the month before the range (the change starts there); null: the view is missing. */
export function useNetWorthRows(budgetId: string, range: MonthRange, current: Month) {
  const db = useDb()
  const w = fetchWindow(range, current, 1)
  const q = useQuery({ queryKey: reportKeys.netWorth(budgetId, w.from, w.to), queryFn: () => fetchNetWorthMonths(db, budgetId, w.from, w.to), staleTime: STALE })
  return { rows: q.data, isPending: q.isPending, error: q.error }
}

/** Today's balances (v_net_worth), shared with the accounts' breakdown. */
export function useNetWorthNow(budgetId: string) {
  const db = useDb()
  return useQuery({ queryKey: accountKeys.netWorth(budgetId), queryFn: () => fetchNetWorth(db, budgetId) })
}

/** The budget's order of groups and categories, shared with the budget screen's reads. */
export function useBudgetOrder(budgetId: string): Order | undefined {
  const db = useDb()
  const categories = useQuery({ queryKey: budgetKeys.categories(budgetId), queryFn: () => fetchCategories(db, budgetId) })
  const groups = useQuery({ queryKey: budgetKeys.groups(budgetId), queryFn: () => fetchGroups(db, budgetId) })
  if (!categories.data || !groups.data) return undefined
  const groupSort = new Map(groups.data.map((g) => [g.name, g.sort_order]))
  const categorySort = new Map(categories.data.map((c) => [c.id, c.sort_order]))
  return {
    group: (name) => groupSort.get(name) ?? Number.MAX_SAFE_INTEGER,
    category: (id) => categorySort.get(id) ?? Number.MAX_SAFE_INTEGER,
  }
}

export function useBudgetCurrency(budgetId: string): string {
  return (useBudgets().data ?? []).find((b) => b.id === budgetId)?.currency ?? 'EUR'
}
