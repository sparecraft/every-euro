// Reports (2026-10-23): Spending breakdown, Spending trends, Net worth and Income v expense, after
// YNAB's Reflect. On the phone the Reports tab is a list of cards (ReportsHome) and each report is
// its own screen with a way back; on a wide screen one page with the four as tabs across the top
// and the filters in a bar under them. The months are the address's (?range=…), and so are the
// categories the spending reports count (?cats=…, shared by the three and remembered for the tab's
// session when an address comes without them); the rest is each report's own. Offline a note over
// the report says it is what was last loaded, and when (pwa/OfflineNote). Lazy: none of this is in
// the first bundle.
import { useEffect, type ComponentType, type ReactNode } from 'react'
import { BudgetIcon, ChartIcon, ScaleIcon, TrendIcon, type IconProps } from '../components/icons'
import { PageHeader } from '../components/ui'
import type { Month } from '../lib/dates'
import { useBreakpoint } from '../lib/media'
import { OfflineNote } from '../pwa/OfflineNote'
import { IncomeExpense } from './IncomeExpense'
import { DEFAULT_PRESET, REPORTS, type MonthRange, type ReportKey } from './model'
import { NetWorthReport } from './NetWorthReport'
import { PresetChips, RangeControl, resolveRange } from './filters'
import { ReportsHome } from './ReportsHome'
import { recallCats, rememberCats, type RangeSearch, type ReportSearch } from './search'
import { SpendingBreakdown } from './SpendingBreakdown'
import { SpendingTrends } from './SpendingTrends'
import { useBudgetCurrency } from './useReports'

const ICONS: Record<ReportKey, ComponentType<IconProps>> = {
  breakdown: BudgetIcon, trends: ChartIcon, 'net-worth': TrendIcon, 'income-expense': ScaleIcon,
}

export function ReportsPage({ budgetId, report, search, current, onReport, onSearch, onBack, onOpenAccount }: {
  budgetId: string
  /** null: the phone's list of cards; a wide screen shows Spending breakdown */
  report: ReportKey | null
  search: ReportSearch
  current: Month
  onReport: (report: ReportKey) => void
  onSearch: (search: ReportSearch) => void
  onBack: () => void
  onOpenAccount?: (accountId: string) => void
}) {
  const breakpoint = useBreakpoint()
  const wide = breakpoint !== 'phone'
  const currency = useBudgetCurrency(budgetId)
  // an address that names the categories is the tab's choice from now on; one without them opens with it
  useEffect(() => { if (search.cats !== undefined) rememberCats(budgetId, search.cats) }, [budgetId, search.cats])
  const cats = search.cats === 'all' ? undefined : search.cats ?? recallCats(budgetId)
  if (!wide && report === null) return <ReportsHome budgetId={budgetId} current={current} currency={currency} onOpen={onReport} />

  const key = report ?? 'breakdown'
  const { preset, range } = resolveRange(search, DEFAULT_PRESET[key], current)
  // a new range keeps the categories, and new categories the range
  const withCats = (next: RangeSearch): ReportSearch => (cats === undefined ? next : { ...next, cats })
  const custom = (r: MonthRange) => onSearch(withCats({ range: 'custom', from: r.from, to: r.to }))
  const rangeControl = wide
    ? <RangeControl preset={preset} range={range} current={current} onPreset={(p) => onSearch(withCats({ range: p }))} onCustom={custom} />
    : <PresetChips value={preset} onChange={(p) => onSearch(withCats({ range: p }))} />
  const onCats = (next: string | undefined) => {
    rememberCats(budgetId, next)
    const { range: r, from, to } = search
    const keep: RangeSearch = r === undefined ? {} : r === 'custom' ? { range: r, from, to } : { range: r }
    onSearch(next === undefined ? keep : { ...keep, cats: next })
  }
  const title = REPORTS.find((r) => r.key === key)!.title
  // offline, what is on screen is what was last loaded; the note says when
  const reportsPrefix = ['budget', budgetId, 'reports'] as const
  // the phone's title with a way back and the report's toggles; a wide screen has the tabs instead
  const header = (actions?: ReactNode) => wide ? null : (
    <>
      <PageHeader title={title} back={{ label: 'Reports', onClick: onBack }} actions={actions} />
      <OfflineNote prefix={reportsPrefix} className="mb-4" />
    </>
  )
  const props = { budgetId, range, current, wide, currency, rangeControl, header }
  const categories = { cats, onCats }
  const body = key === 'breakdown' ? <SpendingBreakdown key={key} {...props} {...categories} />
    : key === 'trends' ? <SpendingTrends key={key} {...props} {...categories} />
      : key === 'net-worth' ? <NetWorthReport key={key} {...props} onOpenAccount={onOpenAccount} />
        : <IncomeExpense key={key} {...props} {...categories} />

  if (!wide) return <div>{body}</div>
  return (
    <div>
      <PageHeader title="Reports" className="mb-3" />
      <nav aria-label="Reports" className="relative mb-5 flex gap-1 overflow-x-auto border-b border-line [scrollbar-width:none]">
        {REPORTS.map((r) => {
          const on = r.key === key
          const Icon = ICONS[r.key]
          return (
            <button key={r.key} type="button" onClick={() => onReport(r.key)} aria-current={on ? 'page' : undefined}
                    className={`relative -mb-px inline-flex min-h-11 shrink-0 items-center gap-2 border-b-2 px-3 text-body whitespace-nowrap transition-colors ${on
                      ? 'border-accent font-semibold text-ink' : 'border-transparent font-medium text-ink-2 hover:text-ink'}`}>
              {breakpoint === 'desktop' ? <Icon size={18} strokeWidth={on ? 2 : 1.75} className={on ? 'text-accent' : ''} /> : null}
              {breakpoint === 'desktop' ? r.title : r.short}
            </button>
          )
        })}
      </nav>
      <OfflineNote prefix={reportsPrefix} className="mb-4" />
      {body}
    </div>
  )
}
