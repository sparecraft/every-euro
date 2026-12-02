// Spending breakdown (YNAB's Reflect): where the money went in a range, as a ring with the total
// in the middle and a list of groups by amount with their share. A group opens its categories
// (and Back returns); Groups or Categories lists all categories at once. Hidden categories are
// left out unless asked for, and the Categories filter counts only the categories chosen (the
// total says how many). Refunds net off inside a category over the range; a category with more
// coming back than going out is not spending and is mentioned under the list.
import { useState, type ReactNode } from 'react'
import { BudgetIcon, ChevronLeft } from '../components/icons'
import { Card, EmptyState, LoadError, Loading, Money } from '../components/ui'
import type { Month } from '../lib/dates'
import { formatCents } from '../lib/money'
import { CategoryFilter, FilterNote, NarrowedEmpty, useCategoryFilter } from './CategoryFilter'
import { Donut } from './charts'
import { DimensionSwitch, HiddenToggle } from './filters'
import {
  colourBasis, drillDown, formatShare, rangeLabel, segmentShare, segments, spendingBreakdown, type Breakdown, type Dimension, type MonthRange,
} from './model'
import { SpendRow } from './parts'
import { Toolbar } from './Toolbar'
import { useTrendRows } from './useReports'

export function SpendingBreakdown({ budgetId, range, current, wide, currency, rangeControl, header, cats, onCats }: {
  budgetId: string; range: MonthRange; current: Month; wide: boolean; currency: string; rangeControl: ReactNode
  header: (actions?: ReactNode) => ReactNode
  /** the Categories filter's choice, as the address writes it (search.ts) */
  cats: string | undefined; onCats: (cats: string | undefined) => void
}) {
  const [by, setBy] = useState<Dimension>('group')
  const [hidden, setHidden] = useState(false)
  const [drill, setDrill] = useState<string | null>(null)
  const [active, setActive] = useState<string | null>(null)
  const trend = useTrendRows(budgetId, range, current)
  const { rows, isPending, error } = trend
  // a group opened stays open while categories come and go, as long as it has any chosen
  const filter = useCategoryFilter(cats, onCats, trend, hidden)

  const hiddenToggle = <HiddenToggle on={hidden} onChange={setHidden} compact={!wide} />
  const toolbar = (
    <>
      {header(hiddenToggle)}
      <Toolbar range={rangeControl} wide={wide} actions={hiddenToggle}>
        <DimensionSwitch value={by} onChange={(d) => { setBy(d); setDrill(null); setActive(null) }} className={wide ? '' : 'min-w-0 flex-1'} />
        <CategoryFilter filter={filter} wide={wide} param={cats} />
      </Toolbar>
    </>
  )
  if (isPending) return <>{toolbar}<Loading rows={5} /></>
  if (error) return <>{toolbar}<LoadError error={error} /></>

  const all = spendingBreakdown(rows, range, by, { hidden, categories: filter.counted }, colourBasis(rows, by, filter.counted))
  const group = drill ? all.slices.find((s) => s.key === drill) : undefined
  const view: Breakdown = group ? drillDown(group) : all
  const label = rangeLabel(range)
  const activeSlice = view.slices.find((s) => s.key === active)
  // the share in the middle of the ring is the list's: Other's is its grey slices' shares added up
  const activeShare = active ? segmentShare(view.slices, active) : null
  const otherAmount = active === 'other' ? activeShare?.amount ?? 0 : 0
  const choose = by === 'group' && !group ? (key: string) => { setDrill(key); setActive(null) } : undefined

  if (all.total === 0) {
    return (
      <>
        {toolbar}
        {filter.narrowed ? <NarrowedEmpty icon={<BudgetIcon size={26} />} count={filter.count} label={label} onAll={() => filter.onChange(null)} /> : (
          <Card><EmptyState icon={<BudgetIcon size={26} />} title={`No spending in ${label}`}>
            {all.refunds > 0 ? `${formatCents(all.refunds, currency)} came back in refunds.` : 'Categorised spending shows here as it comes in.'}
          </EmptyState></Card>
        )}
      </>
    )
  }

  const middle = activeSlice || active === 'other' ? (
    <>
      <span className="line-clamp-2 text-footnote font-medium text-ink-2">{activeSlice?.name ?? 'Other'}</span>
      <Money cents={activeSlice?.amount ?? otherAmount} currency={currency} className={`font-display font-bold tracking-tight ${wide ? 'text-large' : 'text-title'}`} />
      <span className="num text-footnote text-ink-2">{formatShare(activeShare?.share ?? 0, activeShare?.amount ?? 0)}</span>
    </>
  ) : (
    <>
      <span className="line-clamp-2 text-footnote font-medium text-ink-2">{group ? group.name : 'Total spent'}</span>
      <Money cents={view.total} currency={currency} className={`font-display font-bold tracking-tight ${wide ? 'text-large' : 'text-title'}`} />
      {wide ? null : <span className="text-caption text-ink-2">{label}</span>}
      {filter.narrowed && !group ? <FilterNote count={filter.count} className={wide ? 'mt-0.5' : 'text-caption'} /> : null}
    </>
  )

  const donut = (
    <Donut segments={segments(view.slices)} size={wide ? 320 : 216} active={active} onActive={setActive} onChoose={choose}
           label={`${group ? group.name : 'Spending'} in ${label}: ${formatCents(view.total, currency)}`}>
      {middle}
    </Donut>
  )

  const listTitle = group ? group.name : by === 'group' ? 'Groups' : 'Categories'
  const list = (
    <section aria-label={listTitle}>
      <div className="mb-2 flex min-h-9 items-center justify-between gap-3 px-1">
        {group ? (
          <button type="button" onClick={() => { setDrill(null); setActive(null) }}
                  className="hit -ml-2 inline-flex min-h-9 items-center gap-0.5 rounded-control pr-2 text-body font-semibold text-accent-ink hover:bg-accent-soft">
            <ChevronLeft size={20} />All groups
          </button>
        ) : (
          <h2 className="text-footnote font-semibold tracking-wide text-ink-2 uppercase">{listTitle}</h2>
        )}
        {/* over the figures: they stop short of the chevron when the rows open */}
        <span className={`text-footnote text-ink-2 ${choose ? 'pr-8.5' : 'pr-3'}`}>{group ? <>{group.name} · <Money cents={group.amount} currency={currency} /></> : 'Spent'}</span>
      </div>
      <ul className="divide-y divide-line overflow-hidden rounded-card bg-surface shadow-card" data-testid="breakdown-list">
        {view.slices.map((s) => (
          <SpendRow key={s.key} testId={`slice-${s.name}`} slot={s.slot} name={s.name} cents={s.amount} currency={currency} percent={s.percent} share={s.share}
                    active={active === s.key} onHover={(on) => setActive(on ? s.key : null)}
                    onOpen={choose ? () => choose(s.key) : undefined} />
        ))}
      </ul>
      {!group && all.refunds > 0 ? (
        <p className="mt-2 px-1 text-footnote text-ink-2" data-testid="refunds-note">
          Not counted: {formatCents(all.refunds, currency)} more came back than went out in {all.refundCategories}{' '}
          {all.refundCategories === 1 ? 'category' : 'categories'}.
        </p>
      ) : null}
    </section>
  )

  if (!wide) {
    return (
      <>
        {toolbar}
        <Card className="mb-5 flex justify-center px-4 py-6">{donut}</Card>
        {list}
      </>
    )
  }
  return (
    <>
      {toolbar}
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,6fr)_minmax(0,5fr)]">
        <Card className="p-6 lg:sticky lg:top-8">
          <div className="flex items-baseline justify-between gap-3">
            <h2 className="text-headline font-semibold text-ink">{label}</h2>
            <span className="text-footnote text-ink-2">
              {view.slices.length} {group || by === 'category' ? (view.slices.length === 1 ? 'category' : 'categories') : (view.slices.length === 1 ? 'group' : 'groups')}
            </span>
          </div>
          <div className="mt-6 flex justify-center pb-4">{donut}</div>
        </Card>
        {list}
      </div>
    </>
  )
}
