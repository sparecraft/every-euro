// Spending trends: spending per month as stacked columns, the biggest groups (or categories) in
// their colours and the rest as Other, with the monthly average as a dashed line. A month picked
// on the chart (tap, click, or the arrow keys) lists what it was spent on beside its colour, and
// the table says how each month compares with the average. The Categories filter counts only the
// categories chosen, and the average says how many.
import { useState, type ReactNode } from 'react'
import { ChartIcon } from '../components/icons'
import { Card, EmptyState, LoadError, Loading, Money } from '../components/ui'
import type { Month } from '../lib/dates'
import { CategoryFilter, FilterNote, NarrowedEmpty, useCategoryFilter } from './CategoryFilter'
import { StackedColumns, Swatch } from './charts'
import { DimensionSwitch, HiddenToggle } from './filters'
import { colourBasis, monthLong, rangeLabel, spendingTrends, type Dimension, type MonthRange } from './model'
import { Change, Headline } from './parts'
import { Toolbar } from './Toolbar'
import { useTrendRows } from './useReports'

export function SpendingTrends({ budgetId, range, current, wide, currency, rangeControl, header, cats, onCats }: {
  budgetId: string; range: MonthRange; current: Month; wide: boolean; currency: string; rangeControl: ReactNode
  header: (actions?: ReactNode) => ReactNode
  /** the Categories filter's choice, as the address writes it (search.ts) */
  cats: string | undefined; onCats: (cats: string | undefined) => void
}) {
  const [by, setBy] = useState<Dimension>('group')
  const [hidden, setHidden] = useState(false)
  const [picked, setPicked] = useState<Month | null>(null)
  const [preview, setPreview] = useState<number | null>(null)
  const trend = useTrendRows(budgetId, range, current)
  const { rows, isPending, error } = trend
  const filter = useCategoryFilter(cats, onCats, trend, hidden)

  const hiddenToggle = <HiddenToggle on={hidden} onChange={setHidden} compact={!wide} />
  const toolbar = (
    <>
      {header(hiddenToggle)}
      <Toolbar range={rangeControl} wide={wide} actions={hiddenToggle}>
        <DimensionSwitch value={by} onChange={setBy} className={wide ? '' : 'min-w-0 flex-1'} />
        <CategoryFilter filter={filter} wide={wide} param={cats} />
      </Toolbar>
    </>
  )
  if (isPending) return <>{toolbar}<Loading rows={5} /></>
  if (error) return <>{toolbar}<LoadError error={error} /></>

  const t = spendingTrends(rows, range, by, { hidden, categories: filter.counted }, colourBasis(rows, by, filter.counted))
  const label = rangeLabel(range)
  if (t.total === 0) {
    return (
      <>
        {toolbar}
        {filter.narrowed ? <NarrowedEmpty icon={<ChartIcon size={26} />} count={filter.count} label={label} onAll={() => filter.onChange(null)} /> : (
          <Card><EmptyState icon={<ChartIcon size={26} />} title={`No spending in ${label}`}>Categorised spending shows here as it comes in.</EmptyState></Card>
        )}
      </>
    )
  }
  const pickedIndex = picked ? t.months.indexOf(picked) : -1
  // a month under the pointer from a longer range (the range changed by keyboard) no longer counts
  const sel = preview !== null && preview < t.months.length ? preview : pickedIndex >= 0 ? pickedIndex : t.months.length - 1
  const month = t.months[sel]!
  const monthTotal = t.totals[sel]!
  const parts = t.series.filter((s) => s.values[sel]! > 0).sort((a, b) => b.values[sel]! - a.values[sel]!)
  const n = t.months.length

  const chart = (
    <StackedColumns months={t.months} series={t.series} totals={t.totals} average={n > 1 ? t.average : undefined}
                    height={wide ? 300 : 196} axis={wide ? 'left' : 'right'} currency={currency} selected={sel}
                    onSelect={(i) => setPicked(t.months[i]!)} onPreview={wide ? setPreview : undefined} maxBar={wide ? 40 : 24}
                    label={`Spending per month, ${label}`} />
  )

  const detail = (
    <div className="mt-4 border-t border-line pt-4" data-testid="trend-month" aria-live="polite">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <p className="text-body font-semibold text-ink">{monthLong(month)}</p>
        <p className="flex items-baseline gap-2 text-body">
          <Money cents={monthTotal} currency={currency} className="font-semibold" />
          {n > 1 ? <span className="text-footnote text-ink-2"><Change cents={monthTotal - t.average} currency={currency} upIsGood={false} /> vs average</span> : null}
        </p>
      </div>
      <ul className={`mt-3 grid gap-x-10 gap-y-2 ${wide ? 'grid-cols-[repeat(auto-fill,minmax(15rem,17rem))]' : 'grid-cols-1'}`} aria-label={`Spending in ${monthLong(month)}`}>
        {parts.map((s) => (
          <li key={s.key} className="flex min-w-0 items-center gap-2 text-footnote">
            <Swatch slot={s.slot} />
            <span className="min-w-0 flex-1 truncate text-ink">{s.name}</span>
            <Money cents={s.values[sel]!} currency={currency} className="text-ink-2" />
          </li>
        ))}
        {parts.length === 0 ? <li className="text-footnote text-ink-2">Nothing spent.</li> : null}
      </ul>
      {n > 1 ? (
        <p className="mt-3 flex items-center gap-2 text-caption text-ink-2">
          <svg width="18" height="4" aria-hidden="true"><line x1="0" x2="18" y1="2" y2="2" strokeWidth={1.5} strokeDasharray="4 3" className="stroke-ink-2" /></svg>
          <span>Monthly average, <Money cents={t.average} currency={currency} /></span>
        </p>
      ) : null}
    </div>
  )

  const table = n > 1 ? (
    <section aria-label="Months" className="mt-6">
      <div className={`mb-2 flex items-end justify-between gap-3 text-footnote font-semibold tracking-wide text-ink-2 uppercase ${wide ? 'px-4' : 'px-1'}`}>
        <h2>Month</h2>
        <span className="flex gap-6"><span>Spent</span>{wide ? <span className="w-44 text-right">Compared to average</span> : null}</span>
      </div>
      <ul className="divide-y divide-line overflow-hidden rounded-card bg-surface shadow-card">
        {t.months.map((m, i) => ({ m, i })).reverse().map(({ m, i }) => (
          <li key={m}>
            <button type="button" onClick={() => setPicked(m)} aria-pressed={i === sel}
                    className={`flex min-h-12 w-full items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-sunken ${i === sel ? 'bg-sunken' : ''}`}>
              <span className="min-w-0 flex-1">
                <span className="block text-body text-ink">{monthLong(m)}</span>
                {wide ? null : <span className="block text-caption"><Change cents={t.totals[i]! - t.average} currency={currency} upIsGood={false} /></span>}
              </span>
              <Money cents={t.totals[i]!} currency={currency} className="text-body font-semibold" />
              {wide ? <span className="w-44 text-right text-footnote"><Change cents={t.totals[i]! - t.average} currency={currency} upIsGood={false}
                                                                                percent={t.average ? ((t.totals[i]! - t.average) / t.average) * 100 : null} /></span> : null}
            </button>
          </li>
        ))}
      </ul>
    </section>
  ) : null

  return (
    <>
      {toolbar}
      <Card className={wide ? 'p-6' : 'p-4'}>
        <div className={`flex flex-wrap items-end justify-between gap-x-8 gap-y-2 ${filter.narrowed ? '' : 'mb-4'}`}>
          <Headline label={n > 1 ? 'Average per month' : `Spent in ${monthLong(t.months[0]!)}`} cents={n > 1 ? t.average : t.total} currency={currency}
                    size={wide ? 'hero' : 'large'} testId="trends-average" />
          {n > 1 ? (
            <div className={wide ? 'text-right' : ''} data-testid="trends-total">
              <p className="text-footnote font-medium text-ink-2">Total, {label}</p>
              <Money cents={t.total} currency={currency} className="text-title font-semibold" />
            </div>
          ) : null}
        </div>
        {/* under the figures, so the total stays level with the average */}
        {filter.narrowed ? <p className="mt-0.5 mb-4"><FilterNote count={filter.count} /></p> : null}
        {chart}
        {detail}
      </Card>
      {table}
    </>
  )
}
