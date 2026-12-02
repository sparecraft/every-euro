// Income v expense: money in by source (payee) and money out by group and category, month by
// month, with each group's subtotal, the totals and net income; a wide screen adds Average and
// Total columns and keeps the names in view while the months scroll. On the phone one column at
// a time: the chart of income against spending picks the month (or Average, or Total) and the
// list below shows it. Spending is activity: negative, a refund positive (data-model.md §5). The
// Categories filter narrows the expenses (income is by payee, so it stays whole), and net income
// with them; the figures say how many categories they count.
import { useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, ScaleIcon } from '../components/icons'
import { Card, EmptyState, LoadError, Loading } from '../components/ui'
import type { Month } from '../lib/dates'
import { amountTone, formatCents } from '../lib/money'
import { CategoryFilter, FilterNote, useCategoryFilter } from './CategoryFilter'
import { PairedColumns } from './charts'
import { ChipRow, HiddenToggle } from './filters'
import { incomeExpense, monthLong, monthShort, monthShortYear, rangeLabel, type IncomeExpense as Table, type Line, type MonthRange } from './model'
import { Headline } from './parts'
import { Toolbar } from './Toolbar'
import { useBudgetOrder, useIncomeRows, useTrendRows } from './useReports'

/** A column: a month's index, or the average or total over the range. */
type Column = number | 'average' | 'total'

const valueOf = (l: Line, c: Column) => (c === 'average' ? l.average : c === 'total' ? l.total : l.values[c]!)

export function IncomeExpense({ budgetId, range, current, wide, currency, rangeControl, header, cats, onCats }: {
  budgetId: string; range: MonthRange; current: Month; wide: boolean; currency: string; rangeControl: ReactNode
  header: (actions?: ReactNode) => ReactNode
  /** the Categories filter's choice, as the address writes it (search.ts) */
  cats: string | undefined; onCats: (cats: string | undefined) => void
}) {
  const [hidden, setHidden] = useState(false)
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [picked, setPicked] = useState<Month | 'average' | 'total' | null>(null)
  const income = useIncomeRows(budgetId, range, current)
  const trends = useTrendRows(budgetId, range, current)
  const order = useBudgetOrder(budgetId)
  const filter = useCategoryFilter(cats, onCats, trends, hidden)

  const hiddenToggle = <HiddenToggle on={hidden} onChange={setHidden} compact={!wide} />
  const toolbar = (
    <>
      {header(hiddenToggle)}
      <Toolbar range={rangeControl} wide={wide} actions={hiddenToggle}>
        <CategoryFilter filter={filter} wide={wide} param={cats} roomy />
      </Toolbar>
    </>
  )
  if (income.isPending || trends.isPending) return <>{toolbar}<Loading rows={6} /></>
  const error = income.error ?? trends.error
  if (error) return <>{toolbar}<LoadError error={error} /></>

  const t = incomeExpense(income.rows, trends.rows, range, { hidden, categories: filter.counted }, order)
  const note = filter.narrowed ? filter.count : null
  const label = rangeLabel(range)
  if (t.income.length === 0 && t.groups.length === 0) {
    return (
      <>
        {toolbar}
        <Card><EmptyState icon={<ScaleIcon size={26} />} title={`Nothing in or out in ${label}`}>Income and categorised spending show here as they come in.</EmptyState></Card>
      </>
    )
  }
  // groups start open on a wide screen and closed on the phone
  const isOpen = (key: string) => open[key] ?? wide
  const toggle = (key: string) => setOpen((o) => ({ ...o, [key]: !isOpen(key) }))

  if (wide) return <>{toolbar}<WideTable t={t} currency={currency} isOpen={isOpen} toggle={toggle} note={note} /></>

  const n = t.months.length
  const pickedIndex = typeof picked === 'string' && picked !== 'average' && picked !== 'total' ? t.months.indexOf(picked) : -1
  // Average and Total exist only over more than one month, and a picked month only inside the
  // range: a column the new range does not have goes back to the last month, and stays there
  // when the range grows again
  const summary = (picked === 'average' || picked === 'total') && n > 1
  if (picked !== null && !summary && pickedIndex < 0) setPicked(null)
  const column: Column = summary ? (picked as 'average' | 'total') : pickedIndex >= 0 ? pickedIndex : n - 1
  const spending = t.expenseTotal.values.map((v) => Math.max(0, -v))
  const columnName = column === 'average' ? 'Average per month' : column === 'total' ? `Total, ${label}` : monthLong(t.months[column]!)

  return (
    <>
      {toolbar}
      <Card className="p-4">
        <p className="text-headline font-semibold text-ink" data-testid="ive-sentence">{verdict(t, note !== null)}</p>
        <div className="mt-3">
          <Headline label={n > 1 ? 'Net income per month' : 'Net income'} cents={n > 1 ? t.net.average : t.net.total} currency={currency} kind="signed" size="large">
            {note !== null ? <FilterNote count={note} prefix="Spending in " className="mt-0.5 block" /> : null}
          </Headline>
        </div>
        <div className="mt-4">
          <PairedColumns months={t.months} income={t.incomeTotal.values} spending={spending} height={176} axis="right" currency={currency}
                         selected={typeof column === 'number' ? column : null} onSelect={(i) => setPicked(t.months[i]!)} maxBar={14}
                         label={`Income and spending per month, ${label}`} />
        </div>
        <p className="mt-3 flex justify-center gap-5 text-caption text-ink-2">
          <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="size-2.5 rounded-full bg-chart-income" />Income</span>
          <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="size-2.5 rounded-full bg-chart-spend" />Spending</span>
        </p>
      </Card>

      <ChipRow label="Column" className="mt-4" value={column === 'average' || column === 'total' ? column : t.months[column]!}
               onChange={setPicked}
               options={[...t.months.map((m) => ({ value: m as Month | 'average' | 'total', label: chipLabel(m, t.months) })),
                 ...(n > 1 ? [{ value: 'average' as const, label: 'Average' }, { value: 'total' as const, label: 'Total' }] : [])]} />

      <h2 className="mt-5 mb-2 px-1 text-footnote font-semibold tracking-wide text-ink-2 uppercase" data-testid="ive-column">{columnName}</h2>
      <div className="space-y-4">
        <ul className="divide-y divide-line overflow-hidden rounded-card bg-surface shadow-card" aria-label="Income">
          <li className="px-4 pt-3 pb-2 text-footnote font-semibold text-ink-2">Income</li>
          {t.income.filter((l) => valueOf(l, column) !== 0).map((l) => <PhoneRow key={l.key} name={l.name} cents={valueOf(l, column)} currency={currency} indent />)}
          <PhoneRow name="Total income" cents={valueOf(t.incomeTotal, column)} currency={currency} strong />
        </ul>
        <ul className="divide-y divide-line overflow-hidden rounded-card bg-surface shadow-card" aria-label="Expenses">
          <li className="px-4 pt-3 pb-2 text-footnote font-semibold text-ink-2">Expenses</li>
          {t.groups.filter((g) => g.categories.some((c) => valueOf(c, column) !== 0)).map((g) => (
            <li key={g.key}>
              <button type="button" onClick={() => toggle(g.key)} aria-expanded={isOpen(g.key)}
                      className="flex min-h-12 w-full items-center gap-2 px-4 py-2.5 text-left hover:bg-sunken">
                {isOpen(g.key) ? <ChevronDown size={16} className="text-muted" /> : <ChevronRight size={16} className="text-muted" />}
                <span className="min-w-0 flex-1 truncate text-body font-semibold text-ink">{g.name}</span>
                <Amount cents={valueOf(g.subtotal, column)} currency={currency} className="text-body font-semibold" />
              </button>
              {isOpen(g.key) ? (
                <ul className="divide-y divide-line border-t border-line">
                  {g.categories.filter((c) => valueOf(c, column) !== 0).map((c) => <PhoneRow key={c.key} name={c.name} cents={valueOf(c, column)} currency={currency} indent />)}
                </ul>
              ) : null}
            </li>
          ))}
          <PhoneRow name="Total expenses" cents={valueOf(t.expenseTotal, column)} currency={currency} strong />
        </ul>
        <div className="flex min-h-14 items-center justify-between gap-3 rounded-card bg-surface px-4 shadow-card" data-testid="ive-net">
          <span className="text-body font-semibold text-ink">Net income</span>
          <Amount cents={valueOf(t.net, column)} currency={currency} signed className="text-headline font-bold" />
        </div>
      </div>
    </>
  )
}

/**
 * The phone's sentence over the figure: whether income covers spending, on average or in the one
 * month; with only some categories counted, whether it covers those.
 */
function verdict(t: Table, narrowed: boolean): string {
  if (t.months.length > 1) {
    const ahead = t.net.average >= 0
    if (narrowed) return ahead ? 'On average your income covers these categories.' : 'On average these categories cost more than you earn.'
    return ahead ? 'On average you spend less than you earn.' : 'On average you spend more than you earn.'
  }
  const month = monthLong(t.months[0]!)
  const ahead = t.net.total >= 0
  if (narrowed) return ahead ? `Your income covered these categories in ${month}.` : `These categories cost more than you earned in ${month}.`
  return ahead ? `You spent less than you earned in ${month}.` : `You spent more than you earned in ${month}.`
}

/** "Oct" within one year, "Oct ’25" when the range crosses one. */
function chipLabel(m: Month, months: Month[]): string {
  const oneYear = months[0]!.slice(0, 4) === months[months.length - 1]!.slice(0, 4)
  return oneYear ? monthShort(m) : `${monthShort(m)} ’${m.slice(2, 4)}`
}

/** An amount in a table: zero as a quiet dash (said as €0.00), net income coloured by its sign. */
function Amount({ cents, currency, signed = false, className = '' }: { cents: number; currency: string; signed?: boolean; className?: string }) {
  if (cents === 0) {
    return <span className={`num text-muted ${className}`}><span aria-hidden="true">–</span><span className="sr-only">{formatCents(0, currency)}</span></span>
  }
  return <span className={`num whitespace-nowrap ${signed ? amountTone(cents, 'signed') : ''} ${className}`}>{formatCents(cents, currency)}</span>
}

function PhoneRow({ name, cents, currency, indent = false, strong = false }: {
  name: string; cents: number; currency: string; indent?: boolean; strong?: boolean
}) {
  return (
    <li className={`flex min-h-11 items-center gap-3 py-2.5 pr-4 ${indent ? 'pl-10' : 'pl-4'} ${strong ? 'bg-sunken/60' : ''}`}>
      <span className={`min-w-0 flex-1 truncate text-body ${strong ? 'font-semibold text-ink' : 'text-ink'}`}>{name}</span>
      <Amount cents={cents} currency={currency} className={`text-body ${strong ? 'font-semibold' : ''}`} />
    </li>
  )
}

function WideTable({ t, currency, isOpen, toggle, note }: {
  t: Table; currency: string; isOpen: (key: string) => boolean; toggle: (key: string) => void
  /** the categories counted, when the filter narrows them */
  note: number | null
}) {
  const many = t.months.length > 1
  const cells = (l: Line, cls = '', signed = false) => (
    <>
      {l.values.map((v, i) => <td key={i} className={`px-3 py-2.5 text-right ${cls}`}><Amount cents={v} currency={currency} signed={signed} /></td>)}
      {many ? (
        <>
          <td className={`border-l border-line px-3 py-2.5 text-right ${cls}`}><Amount cents={l.average} currency={currency} signed={signed} /></td>
          <td className={`py-2.5 pr-5 pl-3 text-right ${cls}`}><Amount cents={l.total} currency={currency} signed={signed} /></td>
        </>
      ) : null}
    </>
  )
  const first = 'sticky left-0 z-10 bg-surface px-4 py-2.5 text-left'
  const section = (title: string, aside?: ReactNode) => (
    <tr>
      <th scope="colgroup" className="sticky left-0 z-10 bg-surface px-4 pt-5 pb-2 text-left text-footnote font-semibold tracking-wide text-ink-2 uppercase">
        {title}{aside}
      </th>
      <td colSpan={t.months.length} />
      {many ? <td colSpan={2} className="border-l border-line" /> : null}
    </tr>
  )
  const total = (l: Line, signed = false, big = false) => (
    <tr className={`border-t border-line-strong font-semibold ${big ? 'text-body' : ''}`}>
      <th scope="row" className={`${first} font-semibold`}>{l.name}</th>
      {cells(l, '', signed)}
    </tr>
  )
  return (
    <Card className="overflow-hidden">
      <div className="relative overflow-x-auto">
        <table className="w-full min-w-max border-collapse text-footnote" data-testid="ive-table">
          <thead>
            <tr className="border-b border-line text-caption font-semibold tracking-wide text-ink-2 uppercase">
              <th scope="col" className={`${first} min-w-56 text-left`}><span className="sr-only">Row</span></th>
              {t.months.map((m) => <th key={m} scope="col" className="min-w-28 px-3 py-3 text-right">{monthShortYear(m)}</th>)}
              {many ? (
                <>
                  <th scope="col" className="min-w-28 border-l border-line px-3 py-3 text-right">Average</th>
                  <th scope="col" className="min-w-28 py-3 pr-5 pl-3 text-right">Total</th>
                </>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {section('Income')}
            {t.income.map((l) => (
              <tr key={l.key} className="border-t border-line">
                <th scope="row" className={`${first} max-w-72 truncate pl-8 font-normal text-ink`}>{l.name}</th>
                {cells(l)}
              </tr>
            ))}
            {total(t.incomeTotal)}
            {section('Expenses', note !== null ? <FilterNote count={note} className="ml-2 tracking-normal normal-case" /> : undefined)}
            {t.groups.map((g) => (
              <GroupRows key={g.key} name={g.name} open={isOpen(g.key)} onToggle={() => toggle(g.key)}
                         subtotal={cells(g.subtotal, 'font-semibold')}>
                {g.categories.map((c) => (
                  <tr key={c.key} className="border-t border-line">
                    <th scope="row" className={`${first} max-w-72 truncate pl-12 font-normal text-ink`}>{c.name}</th>
                    {cells(c)}
                  </tr>
                ))}
              </GroupRows>
            ))}
            {total(t.expenseTotal)}
            {total(t.net, true, true)}
          </tbody>
        </table>
      </div>
    </Card>
  )
}

function GroupRows({ name, open, onToggle, subtotal, children }: {
  name: string; open: boolean; onToggle: () => void; subtotal: ReactNode; children: ReactNode
}) {
  return (
    <>
      <tr className="border-t border-line bg-sunken">
        <th scope="row" className="sticky left-0 z-10 bg-sunken p-0 text-left font-semibold">
          <button type="button" onClick={onToggle} aria-expanded={open}
                  className="flex min-h-10 w-full items-center gap-1.5 px-4 py-2 text-left text-ink hover:text-accent-ink">
            {open ? <ChevronDown size={15} className="text-muted" /> : <ChevronRight size={15} className="text-muted" />}
            <span className="max-w-64 truncate">{name}</span>
          </button>
        </th>
        {subtotal}
      </tr>
      {open ? children : null}
    </>
  )
}
