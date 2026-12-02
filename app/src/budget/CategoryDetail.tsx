// One category in one month: what is available and how it got there (carried in, assigned,
// activity), its target in words with its progress, the month's rows in it, and the ways to act:
// move money, set or edit the target, snooze it for the month (budget-rules.md §13; this month or
// a later one, once the database has snoozing), edit the category, and on the budget screen the
// quick-assign chips under the figures (§17). The desktop's right-hand panel and the phone's
// sheet show the same thing, on the budget screen and on the Underfunded list. With no category
// chosen the panel sums up the month.
import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { budgetKeys, fetchCategoryActivity } from '../api/budget'
import { useDb } from '../api/db'
import type { Target } from '../api/targets'
import type { MonthSummary } from '../api/types'
import { EditIcon, MoveIcon, SnoozeIcon, TargetIcon } from '../components/icons'
import { Button, Money, Skeleton } from '../components/ui'
import { addMonths, dayLabel, inMonth, monthLabel, monthName, type Month } from '../lib/dates'
import { amountTone, formatCents, type AmountKind } from '../lib/money'
import type { CategoryLine } from './model'
import { TargetLine } from './TargetLine'
import { describeTarget } from './targets'
import { useSnooze, useSnoozeSupport } from './useBudget'
import { CategoryUpcoming } from '../scheduled/CategoryUpcoming'

export function CategoryDetail({ budgetId, month, currentMonth, line, target, onMove, onTarget, onEdit, showTitle = true,
  quickAssign }: {
  budgetId: string
  month: Month
  /** snoozing is offered for this month and later ones */
  currentMonth: Month
  line: CategoryLine
  /** the stored parameters (for the sentence); the month's numbers are on line.target */
  target: Target | null
  onMove: () => void
  onTarget: () => void
  onEdit: () => void
  showTitle?: boolean
  /** the quick-assign chips under the assigned figure (budget-rules.md §17; QuickChips), where offered */
  quickAssign?: ReactNode
}) {
  const a = line.available
  return (
    <div className="space-y-5" aria-label={`${line.name} in ${monthLabel(month)}`}>
      <div>
        {showTitle ? (
          <>
            <p className="text-footnote font-medium text-ink-2">{line.groupName ?? 'Other'}{line.hidden ? ' · hidden' : ''}</p>
            <h2 className="font-display text-title font-bold tracking-tight">{line.name}</h2>
          </>
        ) : null}
        {/* the figure is what is available; the target's state is the chip in the Target card */}
        <p className={`mt-3 text-footnote font-semibold tracking-wide uppercase ${a < 0 ? 'text-negative' : 'text-ink-2'}`}>Available</p>
        <p className={`num font-display text-large font-bold tracking-tight ${amountTone(a, 'signed')}`}>{formatCents(a)}</p>
      </div>
      <dl className="grid grid-cols-3 gap-2">
        <Stat label="Carried in" cents={line.carryIn} />
        <Stat label="Assigned" cents={line.assigned} />
        <Stat label="Activity" cents={line.activity} kind="flow" />
      </dl>
      <CategoryUpcoming budgetId={budgetId} categoryId={line.id} month={month} />
      {quickAssign}
      <div className="grid grid-cols-2 gap-2">
        <Button variant="primary" className="whitespace-nowrap" icon={<MoveIcon size={17} />} onClick={onMove}
                aria-label={`Move money for ${line.name}`}>Move money</Button>
        <Button className="whitespace-nowrap" icon={<EditIcon size={17} />} onClick={onEdit} aria-label={`Edit category ${line.name}`}>Edit</Button>
      </div>
      <section className="rounded-card bg-sunken p-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="flex items-center gap-2 text-body font-semibold"><TargetIcon size={18} className="text-ink-2" />Target</h3>
          <Button variant="tinted" size="sm" onClick={onTarget}>{target || line.target ? 'Edit target' : 'Set a target'}</Button>
        </div>
        {target ? <p className="mt-2 text-body">{describeTarget(target)}</p> : null}
        {line.target ? <TargetLine line={line} name={`${line.name}-detail`} when={inMonth(month, currentMonth)} /> : (
          <p className="mt-2 text-footnote text-ink-2">A target says what to assign each month; it never moves money.</p>
        )}
        {line.target ? <SnoozeRow budgetId={budgetId} month={month} currentMonth={currentMonth} line={line} /> : null}
      </section>
      <Activity budgetId={budgetId} categoryId={line.id} month={month} />
    </div>
  )
}

/**
 * Snoozed · Unsnooze, or the offer to snooze this month (budget-rules.md §13). Nothing until the
 * database is known to have snoozing (useSnoozeSupport), and no offer for a month that has passed.
 */
function SnoozeRow({ budgetId, month, currentMonth, line }: { budgetId: string; month: Month; currentMonth: Month; line: CategoryLine }) {
  const supported = useSnoozeSupport(budgetId)
  const snooze = useSnooze(budgetId)
  const snoozed = line.target?.state === 'snoozed'
  if (!supported || (!snoozed && month < currentMonth)) return null
  const set = (on: boolean) => snooze.mutate({ categoryId: line.id, name: line.name, month, snoozed: on })
  const again = <p className="text-caption text-ink-2">It asks again in {monthName(addMonths(month, 1))}.</p>
  return (
    <div className="mt-3 flex items-center justify-between gap-3 border-t border-line pt-3" data-testid="snooze-row">
      {snoozed ? (
        <>
          <div className="min-w-0">
            <p className="flex items-center gap-1.5 text-footnote font-semibold text-ink-2">
              <SnoozeIcon size={15} className="text-muted" />Snoozed for {monthLabel(month)}
            </p>
            {again}
          </div>
          <Button size="sm" variant="ghost" className="-mr-2 shrink-0 text-accent-ink" disabled={snooze.isPending} onClick={() => set(false)}
                  aria-label={`Unsnooze the target of ${line.name}`}>Unsnooze</Button>
        </>
      ) : (
        <>
          <div className="min-w-0">
            <p className="text-footnote font-medium text-ink">Not needed in {monthName(month)}?</p>
            {again}
          </div>
          <Button size="sm" variant="plain" icon={<SnoozeIcon size={16} />} className="shrink-0" disabled={snooze.isPending}
                  onClick={() => set(true)} aria-label={`Snooze the target of ${line.name} for ${monthLabel(month)}`}>Snooze</Button>
        </>
      )}
    </div>
  )
}

function Stat({ label, cents, kind = 'balance' }: { label: string; cents: number; kind?: AmountKind }) {
  return (
    <div className="rounded-control bg-sunken px-3 py-2.5">
      <dt className="text-caption font-medium text-ink-2">{label}</dt>
      <dd><Money cents={cents} kind={kind} className="text-body font-semibold" /></dd>
    </div>
  )
}

function Activity({ budgetId, categoryId, month }: { budgetId: string; categoryId: string; month: Month }) {
  const db = useDb()
  const rows = useQuery({
    queryKey: budgetKeys.activity(budgetId, categoryId, month),
    queryFn: () => fetchCategoryActivity(db, budgetId, categoryId, month),
  })
  return (
    <section>
      <h3 className="mb-2 text-footnote font-semibold tracking-wide text-ink-2 uppercase">Activity in {monthLabel(month)}</h3>
      {rows.isPending ? (
        <div className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-9 w-full" />)}</div>
      ) : (rows.data ?? []).length === 0 ? (
        <p className="text-footnote text-ink-2">No rows in this category this month{rows.error ? ' could be read' : ''}.</p>
      ) : (
        <ul className="divide-y divide-line">
          {rows.data!.map((r) => (
            <li key={r.id} className="flex items-center justify-between gap-3 py-2">
              <span className="min-w-0">
                <span className="block truncate text-body">{r.payee_name ?? r.transfer_account_name ?? '—'}</span>
                <span className="block truncate text-caption text-ink-2">{dayLabel(r.date)} · {r.account_name}{r.memo ? ` · ${r.memo}` : ''}</span>
              </span>
              <Money cents={r.amount_budget} kind="flow" className="text-body" />
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

/** The panel with no category chosen: the month at a glance. */
export function MonthGlance({ month, summary, underfunded, onUnderfunded }: {
  month: Month; summary: MonthSummary | null; underfunded: number; onUnderfunded?: () => void
}) {
  return (
    <div className="space-y-5">
      <div>
        <p className="text-footnote font-medium text-ink-2">At a glance</p>
        <h2 className="font-display text-title font-bold tracking-tight">{monthLabel(month)}</h2>
      </div>
      {summary ? (
        <dl className="divide-y divide-line rounded-card bg-sunken px-4">
          <GlanceRow label="Income" cents={summary.income} />
          <GlanceRow label="Assigned" cents={summary.assigned_total} />
          <GlanceRow label="Activity" cents={summary.activity_total} kind="flow" />
          {summary.overspent !== 0 ? <GlanceRow label="Overspent" cents={-Math.abs(summary.overspent)} /> : null}
        </dl>
      ) : <p className="text-body text-ink-2">Nothing is budgeted before this month.</p>}
      {underfunded > 0 && onUnderfunded ? (
        <button type="button" onClick={onUnderfunded}
                className="flex w-full items-center justify-between rounded-card bg-caution-soft px-4 py-3 text-left">
          <span className="text-body font-semibold text-caution">Targets want {formatCents(underfunded)} more</span>
          <span className="text-footnote font-semibold text-caution">See them</span>
        </button>
      ) : null}
      <p className="text-footnote text-ink-2">Choose a category to see its target, its rows and to move money. Click an assigned
        amount to change it; Enter or Tab saves and moves on, Escape puts it back.</p>
    </div>
  )
}

function GlanceRow({ label, cents, kind = 'balance' }: { label: string; cents: number; kind?: AmountKind }) {
  return (
    <div className="flex items-center justify-between py-2.5">
      <dt className="text-body text-ink-2">{label}</dt>
      <dd><Money cents={cents} kind={kind} className="text-body font-semibold" /></dd>
    </div>
  )
}
