// The phone's Reports tab (YNAB's Reflect): four cards, each with a small form of its chart and the
// one figure that matters, and each opening its full report. Spending breakdown shows this month,
// Spending trends and Income v expense the last six months, Net worth the last twelve; they share
// the reports' reads, so opening a card shows it at once. Offline they show what was last loaded,
// under a note that says when (pwa/OfflineNote).
import type { ComponentType, ReactNode } from 'react'
import { BudgetIcon, ChartIcon, ChevronRight, RefreshIcon, ScaleIcon, TrendIcon, type IconProps } from '../components/icons'
import { Button, Card, ErrorText, Money, PageHeader, Skeleton, useRetryFailed } from '../components/ui'
import type { Month } from '../lib/dates'
import { messageOf } from '../lib/errors'
import { OfflineNote } from '../pwa/OfflineNote'
import { netWorthToday } from '../register/NetWorthView'
import { NetWorthChart, PairedColumns, SegmentBar, StackedColumns, Swatch } from './charts'
import {
  colourBasis, incomeExpense, monthLong, netWorthHistory, presetRange, rangeLabel, segments, spendingBreakdown, spendingTrends,
  type ReportKey,
} from './model'
import { useIncomeRows, useNetWorthNow, useNetWorthRows, useTrendRows } from './useReports'

export function ReportsHome({ budgetId, current, currency, onOpen }: {
  budgetId: string; current: Month; currency: string; onOpen: (report: ReportKey) => void
}) {
  return (
    <div>
      <PageHeader title="Reports" />
      <div className="space-y-4">
        <OfflineNote prefix={['budget', budgetId, 'reports']} />
        <BreakdownCard budgetId={budgetId} current={current} currency={currency} onOpen={() => onOpen('breakdown')} />
        <TrendsCard budgetId={budgetId} current={current} currency={currency} onOpen={() => onOpen('trends')} />
        <NetWorthCard budgetId={budgetId} current={current} currency={currency} onOpen={() => onOpen('net-worth')} />
        <IncomeCard budgetId={budgetId} current={current} currency={currency} onOpen={() => onOpen('income-expense')} />
      </div>
    </div>
  )
}

/** A card whose title is the button: its hit area stretches over the whole card. */
function HomeCard({ icon: Icon, title, period, onOpen, testId, children }: {
  icon: ComponentType<IconProps>; title: string; period: string; onOpen: () => void; testId: string; children: ReactNode
}) {
  return (
    <Card className="relative p-4 transition-colors has-[button:active]:bg-sunken" data-testid={testId}>
      <h2>
        <button type="button" onClick={onOpen} className="flex w-full items-center gap-2 text-left after:absolute after:inset-0 after:rounded-card after:content-['']">
          <Icon size={18} strokeWidth={2} className="text-accent-ink" />
          <span className="flex-1 text-body font-semibold text-accent-ink">{title}</span>
          <ChevronRight size={18} className="text-muted" />
        </button>
      </h2>
      <p className="mt-2 text-footnote text-ink-2">{period}</p>
      {children}
    </Card>
  )
}

/** A card whose figures did not load: what went wrong and Try again, as the full reports have
 *  (above the card's own button, so tapping it does not open the report). */
function CardError({ error }: { error: unknown }) {
  const { busy, retry } = useRetryFailed()
  return (
    <div className="relative z-10 mt-1">
      <ErrorText error={messageOf(error)} />
      <Button variant="tinted" size="sm" icon={<RefreshIcon size={15} />} className="mt-3" disabled={busy} onClick={retry}>Try again</Button>
    </div>
  )
}

function CardLoading() {
  return <div className="mt-2 space-y-3" aria-busy="true"><Skeleton className="h-9 w-2/5" /><Skeleton className="h-20 w-full" /></div>
}

function BreakdownCard({ budgetId, current, currency, onOpen }: { budgetId: string; current: Month; currency: string; onOpen: () => void }) {
  const range = presetRange('this-month', current)
  const { rows, isPending, error } = useTrendRows(budgetId, range, current)
  const b = spendingBreakdown(rows, range, 'group', { hidden: false }, colourBasis(rows, 'group'))
  const top = b.slices.slice(0, 5)
  const rest = b.slices.slice(5).reduce((n, s) => n + s.amount, 0)
  return (
    <HomeCard icon={BudgetIcon} title="Spending breakdown" period={monthLong(current)} onOpen={onOpen} testId="card-breakdown">
      {isPending ? <CardLoading /> : error ? <CardError error={error} /> : (
        <>
          <Money cents={b.total} currency={currency} className="block font-display text-large font-bold tracking-tight" />
          {b.total === 0 ? <p className="mt-1 text-footnote text-ink-2">Nothing spent yet this month.</p> : (
            <>
              <div className="mt-3"><SegmentBar segments={segments(b.slices)} label={`Spending by group in ${monthLong(current)}`} /></div>
              <div className="mt-3 flex justify-between text-caption text-ink-2"><span>Top groups</span><span>Spent</span></div>
              <ul className="mt-1.5 space-y-1.5">
                {top.map((s) => <Row key={s.key} slot={s.slot} name={s.name} cents={s.amount} currency={currency} />)}
                {rest > 0 ? <Row slot={0} name="All others" cents={rest} currency={currency} /> : null}
              </ul>
            </>
          )}
        </>
      )}
    </HomeCard>
  )
}

function Row({ slot, name, cents, currency }: { slot: number; name: string; cents: number; currency: string }) {
  return (
    <li className="flex items-center gap-2.5 text-body">
      <Swatch slot={slot} shape="bar" />
      <span className="min-w-0 flex-1 truncate text-ink">{name}</span>
      <Money cents={cents} currency={currency} className="text-ink" />
    </li>
  )
}

function TrendsCard({ budgetId, current, currency, onOpen }: { budgetId: string; current: Month; currency: string; onOpen: () => void }) {
  const range = presetRange('last-6', current)
  const { rows, isPending, error } = useTrendRows(budgetId, range, current)
  const t = spendingTrends(rows, range, 'group', { hidden: false }, colourBasis(rows, 'group'))
  return (
    <HomeCard icon={ChartIcon} title="Spending trends" period={`Average per month, ${rangeLabel(range)}`} onOpen={onOpen} testId="card-trends">
      {isPending ? <CardLoading /> : error ? <CardError error={error} /> : (
        <>
          <Money cents={t.average} currency={currency} className="block font-display text-large font-bold tracking-tight" />
          {t.total === 0 ? <p className="mt-1 text-footnote text-ink-2">No spending in these months yet.</p> : <div className="mt-3">
            <StackedColumns months={t.months} series={t.series} totals={t.totals} average={t.average} height={120} axis="none"
                            currency={currency} maxBar={22} label={`Spending per month, ${rangeLabel(range)}`} />
          </div>}
        </>
      )}
    </HomeCard>
  )
}

function NetWorthCard({ budgetId, current, currency, onOpen }: { budgetId: string; current: Month; currency: string; onOpen: () => void }) {
  const range = presetRange('last-12', current)
  const history = useNetWorthRows(budgetId, range, current)
  const now = useNetWorthNow(budgetId)
  const pending = history.isPending || (history.rows === null && now.isPending)
  const error = history.error ?? (history.rows === null ? now.error : null)
  const h = history.rows ? netWorthHistory(history.rows, range) : null
  const today = netWorthToday(now.data ?? [])
  const net = h ? h.last.net : today.total
  const assets = h ? h.last.assets : today.assets
  const debts = h ? h.last.debts : today.debts
  const none = (now.data ?? []).length === 0 && (!h || h.points.every((p) => p.assets === 0 && p.debts === 0))
  return (
    <HomeCard icon={TrendIcon} title="Net worth" period={h ? rangeLabel(range) : 'Today'} onOpen={onOpen} testId="card-net-worth">
      {pending ? <CardLoading /> : error ? <CardError error={error} /> : none ? (
        <p className="text-footnote text-ink-2">No accounts yet. Open one from Accounts.</p>
      ) : (
        <>
          <Money cents={net} currency={currency} kind="balance" className="block font-display text-large font-bold tracking-tight" />
          <dl className="mt-2 grid grid-cols-2 gap-2 text-footnote">
            <div><dt className="flex items-center gap-1.5 text-ink-2"><span aria-hidden="true" className="size-2.5 rounded-[3px] bg-chart-asset" />Assets</dt>
              <dd><Money cents={assets} currency={currency} className="font-semibold" /></dd></div>
            <div><dt className="flex items-center gap-1.5 text-ink-2"><span aria-hidden="true" className="size-2.5 rounded-[3px] bg-chart-debt" />Debts</dt>
              <dd><Money cents={debts} currency={currency} className="font-semibold" /></dd></div>
          </dl>
          {h ? (
            <div className="mt-3">
              <NetWorthChart points={h.points} height={112} axis="none" currency={currency} maxBar={14} label={`Net worth per month, ${rangeLabel(range)}`} />
            </div>
          ) : (
            <p className="mt-3 rounded-control bg-sunken px-3 py-2 text-footnote text-ink-2" data-testid="needs-update">
              The month-by-month chart needs the next database update.
            </p>
          )}
        </>
      )}
    </HomeCard>
  )
}

function IncomeCard({ budgetId, current, currency, onOpen }: { budgetId: string; current: Month; currency: string; onOpen: () => void }) {
  const range = presetRange('last-6', current)
  const income = useIncomeRows(budgetId, range, current)
  const trends = useTrendRows(budgetId, range, current)
  const t = incomeExpense(income.rows, trends.rows, range, { hidden: false })
  const error = income.error ?? trends.error
  return (
    <HomeCard icon={ScaleIcon} title="Income v expense" period={rangeLabel(range)} onOpen={onOpen} testId="card-income-expense">
      {income.isPending || trends.isPending ? <CardLoading /> : error ? <CardError error={error} /> : (
        t.income.length === 0 && t.groups.length === 0 ? (
          <p className="text-footnote text-ink-2">Nothing in or out in these months yet.</p>
        ) : <>
          <p className="text-headline font-semibold text-ink">
            {t.net.average >= 0 ? 'On average you spend less than you earn.' : 'On average you spend more than you earn.'}
          </p>
          <p className="mt-0.5 text-footnote text-ink-2">
            Net income <Money cents={t.net.average} currency={currency} kind="signed" className="font-semibold" /> a month
          </p>
          <div className="mt-3">
            <PairedColumns months={t.months} income={t.incomeTotal.values} spending={t.expenseTotal.values.map((v) => Math.max(0, -v))}
                           height={112} axis="none" currency={currency} maxBar={12} label={`Income and spending per month, ${rangeLabel(range)}`} />
          </div>
          <p className="mt-2 flex justify-center gap-5 text-caption text-ink-2">
            <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="size-2.5 rounded-full bg-chart-income" />Income</span>
            <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="size-2.5 rounded-full bg-chart-spend" />Spending</span>
          </p>
        </>
      )}
    </HomeCard>
  )
}
