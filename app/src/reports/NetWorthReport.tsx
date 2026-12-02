// Net worth: what is owned against what is owed at the end of each month (v_net_worth_monthly),
// assets up and debts down from zero with net worth as a line, the change over the range from the
// end of the month before it, and below it today's balances account by account (v_net_worth, the
// former Net worth page). Accounts can be left out of the history. Until the live database has
// the monthly view (migration 20261023010000), the history says it needs the next database update
// and the rest still works.
import { useState, type ReactNode } from 'react'
import { addMonths, monthName, type Month } from '../lib/dates'
import { SlidersIcon, TrendIcon } from '../components/icons'
import { Button, Card, Check, EmptyState, ErrorText, LoadError, Loading, Money, Sheet } from '../components/ui'
import { messageOf } from '../lib/errors'
import { formatCents } from '../lib/money'
import { CurrencyNote, NetWorthAccounts, netWorthToday } from '../register/NetWorthView'
import { NetWorthChart } from './charts'
import { monthLong, monthShortYear, netWorthAccounts, netWorthHistory, rangeLabel, type MonthRange } from './model'
import { Change, Headline, NeedsUpdate } from './parts'
import { Toolbar } from './Toolbar'
import { useNetWorthNow, useNetWorthRows } from './useReports'

export function NetWorthReport({ budgetId, range, current, wide, currency, rangeControl, header, onOpenAccount }: {
  budgetId: string; range: MonthRange; current: Month; wide: boolean; currency: string; rangeControl: ReactNode
  header: (actions?: ReactNode) => ReactNode; onOpenAccount?: (accountId: string) => void
}) {
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set())
  const [choosing, setChoosing] = useState(false)
  const [picked, setPicked] = useState<Month | null>(null)
  const [preview, setPreview] = useState<number | null>(null)
  const history = useNetWorthRows(budgetId, range, current)
  const now = useNetWorthNow(budgetId)
  const rows = history.rows
  const accounts = rows ? netWorthAccounts(rows) : []
  const shown = accounts.filter((a) => !excluded.has(a.id)).length

  // also with one account in the months read while it is left out, so it can be put back
  const accountsButton = accounts.length > 1 || accounts.some((a) => excluded.has(a.id)) ? (
    <Button size="sm" variant={shown === accounts.length ? 'secondary' : 'tinted'} onClick={() => setChoosing(true)} aria-haspopup="dialog"
            icon={<SlidersIcon size={16} />}>
      {shown === accounts.length ? 'All accounts' : `${shown} of ${accounts.length} accounts`}
    </Button>
  ) : null
  const toolbar = (
    <>
      {header(accountsButton)}
      <Toolbar range={rangeControl} wide={wide} actions={accountsButton} />
    </>
  )

  const today = now.data ?? []
  const breakdown = (
    <section aria-label="Accounts today" className="mt-6">
      {now.isPending ? <Loading rows={3} /> : now.error ? <ErrorText error={messageOf(now.error)} /> : (
        <>
          <h2 className="mb-3 px-1 text-headline font-semibold text-ink">Accounts today</h2>
          {today.length === 0 ? <Card><EmptyState icon={<TrendIcon size={26} />} title="No open accounts yet" /></Card> : (
            <div className="space-y-5">
              <NetWorthAccounts list={today} currency={currency} onOpen={onOpenAccount} wide={wide} />
              <CurrencyNote list={today} currency={currency} />
            </div>
          )}
        </>
      )}
    </section>
  )

  // the toolbar stays while a new range loads, so the picker just used keeps its place and focus
  if (history.isPending) return <>{toolbar}<Loading hero rows={3} /></>
  if (history.error) return <>{toolbar}<LoadError error={history.error} />{breakdown}</>

  if (rows === null || rows === undefined) {
    // today's figure only once today's balances are in: never a €0.00 while they load or after they fail
    const note = <NeedsUpdate what="The month-by-month history arrives with the next database update. Today's balances are below." />
    if (now.isPending) return <>{header()}<Loading hero rows={3} /></>
    if (now.error) return <>{header()}<LoadError error={now.error} />{note}</>
    const t = netWorthToday(today)
    return (
      <>
        {header()}
        <Card className={`mb-4 ${wide ? 'p-6' : 'p-5'}`}>
          <Headline label="Net worth today" cents={t.total} currency={currency} kind="balance" testId="nw-total" size={wide ? 'hero' : 'large'} />
          {t.debts < 0 ? <AssetsDebts assets={t.assets} debts={t.debts} currency={currency} /> : null}
        </Card>
        {note}
        {breakdown}
      </>
    )
  }

  const h = netWorthHistory(rows, range, excluded)
  const months = h.points.map((p) => p.month)
  const pickedIndex = picked ? months.indexOf(picked) : -1
  // a month under the pointer from a longer range (the range changed by keyboard) no longer counts
  const sel = preview !== null && preview < months.length ? preview : pickedIndex >= 0 ? pickedIndex : months.length - 1
  const point = h.points[sel]!
  const prev = sel > 0 ? h.points[sel - 1]! : h.before
  const endsNow = range.to === current
  const since = h.before ? monthShortYear(h.before.month) : monthShortYear(range.from)

  const choose = choosing ? (
    <Sheet title="Accounts in the history" onClose={() => setChoosing(false)}
           footer={<Button variant="primary" className="w-full" onClick={() => setChoosing(false)}>Done</Button>}>
      <p className="mb-2 text-footnote text-ink-2">Leave an account out to see net worth without it. Closed accounts count for the months they were open.</p>
      <ul className="divide-y divide-line">
        {accounts.map((a) => (
          <li key={a.id}>
            <Check label={a.name} hint={a.closed ? 'Closed' : a.onBudget ? 'Cash account' : 'Tracking account'} checked={!excluded.has(a.id)}
                   onChange={(e) => {
                     const next = new Set(excluded)
                     if (e.target.checked) next.delete(a.id)
                     else next.add(a.id)
                     setExcluded(next)
                   }} />
          </li>
        ))}
      </ul>
      {excluded.size > 0 ? <Button variant="ghost" className="mt-2" onClick={() => setExcluded(new Set())}>Count every account</Button> : null}
    </Sheet>
  ) : null

  return (
    <>
      {toolbar}
      <Card className={wide ? 'p-6' : 'p-4'}>
        <div className={`flex flex-wrap gap-x-10 gap-y-3 ${wide ? 'items-end' : 'flex-col'}`}>
          <Headline label={endsNow ? 'Net worth' : `Net worth, end of ${monthLong(range.to)}`} cents={h.last.net} currency={currency}
                    kind="balance" testId="nw-total" size={wide ? 'hero' : 'large'} />
          <dl className={`grid gap-x-8 gap-y-2 text-footnote ${wide ? 'grid-flow-col' : 'grid-cols-2'}`}>
            <Stat label="Assets" swatch="bg-chart-asset"><Money cents={h.last.assets} currency={currency} className="text-body font-semibold" /></Stat>
            <Stat label="Debts" swatch="bg-chart-debt"><Money cents={h.last.debts} currency={currency} className="text-body font-semibold" /></Stat>
            <Stat label={`Change since ${since}`} wide={!wide}>
              <span data-testid="nw-change"><Change cents={h.change} percent={h.changePercent} currency={currency} className="text-body" /></span>
            </Stat>
          </dl>
        </div>
        <div className="mt-5">
          <NetWorthChart points={h.points} height={wide ? 300 : 200} axis={wide ? 'left' : 'right'} currency={currency} selected={sel}
                         onSelect={(i) => setPicked(months[i]!)} onPreview={wide ? setPreview : undefined} maxBar={wide ? 36 : 20}
                         label={`Net worth at the end of each month, ${rangeLabel(range)}`} />
        </div>
        <div className="mt-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-t border-line pt-4" data-testid="nw-month" aria-live="polite">
          <p className="text-body font-semibold text-ink">End of {monthLong(point.month)}</p>
          <p className="flex flex-wrap items-baseline gap-x-3 text-footnote text-ink-2">
            <Money cents={point.net} currency={currency} kind="balance" className="text-body font-semibold" />
            {prev ? <span><Change cents={point.net - prev.net} currency={currency} /> from {monthName(addMonths(point.month, -1))}</span> : null}
          </p>
          <p className="w-full text-caption text-ink-2">
            Assets {formatCents(point.assets, currency)} · Debts {formatCents(point.debts, currency)}
          </p>
        </div>
      </Card>
      {breakdown}
      {choose}
    </>
  )
}

function Stat({ label, swatch, wide = false, children }: { label: string; swatch?: string; wide?: boolean; children: ReactNode }) {
  return (
    <div className={wide ? 'col-span-2' : ''}>
      <dt className="flex items-center gap-1.5 text-ink-2">
        {swatch ? <span aria-hidden="true" className={`size-2.5 rounded-[3px] ${swatch}`} /> : null}{label}
      </dt>
      <dd className="mt-0.5">{children}</dd>
    </div>
  )
}

/** Today's assets against debts, for the state without the history. */
function AssetsDebts({ assets, debts, currency }: { assets: number; debts: number; currency: string }) {
  return (
    <div className="mt-3 flex gap-8 text-footnote">
      <p><span className="block text-ink-2">Assets</span><Money cents={assets} currency={currency} className="text-body font-semibold" /></p>
      <p><span className="block text-ink-2">Debts</span><Money cents={debts} currency={currency} className="text-body font-semibold" /></p>
    </div>
  )
}

