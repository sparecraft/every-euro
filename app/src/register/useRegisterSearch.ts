// The register search's data for a view (RegisterView, CombinedRegisterView), as hooks called
// before the view's early returns. A search runs over the budget's whole history
// (useSearchPool) cut to the view's accounts, with the adds waiting on this phone among them;
// until the history is in, or when it cannot be read (offline), over the rows the view has
// loaded. Results are drawn SEARCH_BATCH at a time ("Show more"). The work is memoised and the
// typed text deferred: a keystroke answers in the field first and filters the rows a moment after.
import { useDeferredValue, useMemo, useState } from 'react'
import type { Category, RegisterRow } from '../api/types'
import type { IsoDate } from '../lib/dates'
import { withQueued, type ListRow } from '../offline/rows'
import { effectiveFilters, useSearchState } from './RegisterSearch'
import { applyFilters, counter, filterKey, summarise, type Filter } from './searchModel'
import { useSearchPool } from './useRegister'

export const SEARCH_BATCH = 200

export interface SearchFound {
  /** chips, or something typed */
  searching: boolean
  /** the rows to draw: the found ones up to the batch, else the view's own */
  rows: ListRow[]
  /** how many more were found than are drawn */
  rest: number
  showMore: () => void
  summary: { count: number; out: number; in: number } | null
  /** a suggestion's rows beside the chips, once the whole history is in */
  count: ((f: Filter) => number) | null
  /** each payee's rows among those searched, to rank the payees offered */
  payeeUse: Map<string, number> | undefined
  /** the whole history is still on its way */
  loading: boolean
  /** the history could not be read (offline): only the loaded rows are searched */
  partial: boolean
  /** the history went on past what the search reads */
  capped: boolean
}

/**
 * The search's state (`scope`: the account, or the combined scope) and what it finds among the
 * view's rows. `scopeKey` names the accounts `inScope` keeps; `budgetAmounts` sums and compares
 * each row's budget-currency amount (rows of several currencies).
 */
export function useRegisterSearch(budgetId: string, scope: string, { loaded, queued, inScope, scopeKey, today, categories, budgetAmounts }: {
  /** the view's rows with the queued ones */
  loaded: ListRow[]
  queued: ListRow[]
  inScope: (row: RegisterRow) => boolean
  scopeKey: string
  today: IsoDate
  categories: Category[]
  budgetAmounts: boolean
}) {
  const search = useSearchState(budgetId, scope)
  const pool = useSearchPool(budgetId, search.active)
  const typed = useDeferredValue(search.text)
  const [more, setMore] = useState({ key: '', shown: SEARCH_BATCH })
  const history = pool.data
  // eslint-disable-next-line react-hooks/exhaustive-deps -- inScope is named by scopeKey
  const base = useMemo<ListRow[]>(() => (history ? withQueued(history.rows.filter(inScope), queued) : loaded), [history, queued, loaded, scopeKey])
  const filters = effectiveFilters({ filters: search.filters, text: typed })
  const key = filters.map(filterKey).join('|')
  const chipsKey = search.filters.map(filterKey).join('|')
  const opts = { budgetAmounts }
  const searching = filters.length > 0
  // eslint-disable-next-line react-hooks/exhaustive-deps -- filters are named by key
  const found = useMemo(() => (searching ? applyFilters(base, filters, today, categories, opts) : loaded), [base, key, today, categories, budgetAmounts, loaded])
  // eslint-disable-next-line react-hooks/exhaustive-deps -- filters are named by key
  const summary = useMemo(() => (searching ? summarise(found, filters, categories, budgetAmounts) : null), [found, key, categories, budgetAmounts])
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the chips are named by chipsKey
  const count = useMemo(() => (history ? counter(base, search.filters, today, categories, opts) : null), [history, base, chipsKey, today, categories, budgetAmounts])
  const payeeUse = useMemo(() => {
    if (!history) return undefined
    const use = new Map<string, number>()
    for (const r of base) if (r.payee_id) use.set(r.payee_id, (use.get(r.payee_id) ?? 0) + 1)
    return use
  }, [history, base])
  const shown = more.key === key ? more.shown : SEARCH_BATCH
  const result: SearchFound = {
    searching,
    rows: searching ? found.slice(0, shown) : loaded,
    rest: searching ? Math.max(0, found.length - shown) : 0,
    showMore: () => setMore({ key, shown: shown + SEARCH_BATCH }),
    summary, count, payeeUse,
    loading: search.active && !history && !pool.isError && pool.fetchStatus !== 'paused',
    partial: !history && (pool.isError || pool.fetchStatus === 'paused'),
    capped: history?.capped ?? false,
  }
  return { search, found: result }
}
