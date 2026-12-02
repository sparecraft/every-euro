// The Scheduled page (/b/$budgetId/scheduled; More on the phone, the sidebar on a desktop): every
// schedule of the budget by its next date (data-model.md §4 "Scheduled transactions"), with what
// the next 30 days bring in and take out. Each one opens its sheet (ScheduleForm): edit, Enter now,
// Skip this one, Pause or Resume, Delete; "New" adds one, a transaction or a transfer.
//   phone, tablet  grouped rows under the month of their next date (a due one first, paused ones
//                  last), each with its calendar tile, cadence, category and account
//   desktop        one table: next date, payee, category, account, how it repeats, amount, and a ⋯
//                  with Enter now, Skip this one, Pause or Resume
// Until the database has scheduled transactions (a draft before its db push) the page says so
// instead of failing.
import { useQuery } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { budgetKeys, fetchCategories, fetchGroups } from '../api/budget'
import { useDb } from '../api/db'
import { fetchPayees, registerKeys } from '../api/register'
import type { Scheduled } from '../api/scheduled'
import { CheckIcon, EditIcon, MoreIcon, PauseIcon, PlayIcon, PlusIcon, RepeatIcon, SkipIcon } from '../components/icons'
import { Badge, Button, Card, EmptyState, LoadError, Loading, Money, OverflowMenu, PageHeader, SectionLabel } from '../components/ui'
import { monthLabel, monthOf, type IsoDate } from '../lib/dates'
import { useBreakpoint } from '../lib/media'
import { recall } from '../lib/storage'
import { useBudgets } from '../pages/AppShell'
import { startAccount } from '../register/QuickAdd'
import { lastAccountKey } from '../register/TransactionForm'
import { useAccounts } from '../register/useRegister'
import { scheduleName, useScheduleActions } from './actions'
import { addDays, cadence, frequencyLabel, occurrencesThrough, relativeLabel, UPCOMING_DAYS } from './occurrences'
import { DateTile } from './parts'
import { ScheduleForm } from './ScheduleForm'
import { useScheduled } from './useScheduled'

type Panel = { kind: 'new' } | { kind: 'edit'; schedule: Scheduled }

/** A schedule's title: its payee, or the transfer's direction and other account. */
export function titleOf(s: Scheduled): string {
  if (s.transfer_account_id) return `${s.amount < 0 ? 'To' : 'From'} ${s.transfer_account_name ?? 'another account'}`
  return s.payee_name ?? 'No payee'
}

/** What a row says under its title: the category (or Transfer), and the account. */
function detailOf(s: Scheduled): string {
  const what = s.transfer_account_id ? (s.category_name ?? 'Transfer') : (s.category_name ?? (s.on_budget ? 'Uncategorised' : null))
  return [what, s.account_name].filter(Boolean).join(' · ')
}

interface Group {
  key: string
  label: string
  rows: Scheduled[]
}

/** Due (the next date has passed) first, then by the month of the next date, paused ones last. */
export function groupSchedules(schedules: Scheduled[], today: IsoDate): Group[] {
  const groups: Group[] = []
  const due = schedules.filter((s) => !s.paused && s.next_date < today)
  if (due.length > 0) groups.push({ key: 'due', label: 'Due', rows: due })
  for (const s of schedules.filter((x) => !x.paused && x.next_date >= today)) {
    const m = monthOf(s.next_date)
    const last = groups[groups.length - 1]
    if (last && last.key === m) last.rows.push(s)
    else groups.push({ key: m, label: monthLabel(m), rows: [s] })
  }
  const paused = schedules.filter((s) => s.paused)
  if (paused.length > 0) groups.push({ key: 'paused', label: 'Paused', rows: paused })
  return groups
}

/** The next 30 days in the budget's currency: what goes out, what comes in (transfers apart), and how many. */
export function nextThirtyDays(schedules: Scheduled[], today: IsoDate, currency: string) {
  const until = addDays(today, UPCOMING_DAYS)
  let out = 0
  let into = 0
  let count = 0
  let transfers = 0
  for (const s of schedules) {
    if (s.paused || s.account_closed) continue
    const n = occurrencesThrough(s, until).length
    if (n === 0) continue
    count += n
    if (s.transfer_account_id) { transfers += n; continue }
    if (s.account_currency !== currency || !s.on_budget) continue
    if (s.amount < 0) out += s.amount * n
    else into += s.amount * n
  }
  return { out, into, count, transfers }
}

export function ScheduledPage({ budgetId, today }: { budgetId: string; today: IsoDate }) {
  const db = useDb()
  const data = useScheduled(budgetId)
  const accounts = useAccounts(budgetId)
  const categories = useQuery({ queryKey: budgetKeys.categories(budgetId), queryFn: () => fetchCategories(db, budgetId) })
  const groups = useQuery({ queryKey: budgetKeys.groups(budgetId), queryFn: () => fetchGroups(db, budgetId) })
  const payees = useQuery({ queryKey: registerKeys.payees(budgetId), queryFn: () => fetchPayees(db, budgetId) })
  const currency = (useBudgets().data ?? []).find((b) => b.id === budgetId)?.currency ?? 'EUR'
  const layout = useBreakpoint()
  const [panel, setPanel] = useState<Panel | null>(null)
  const actions = useScheduleActions(budgetId)
  const grouped = useMemo(() => groupSchedules(data.schedules, today), [data.schedules, today])
  const soon = useMemo(() => nextThirtyDays(data.schedules, today, currency), [data.schedules, today, currency])

  const frame = [accounts, categories, groups, payees]
  if (data.loading || frame.some((q) => q.isPending)) return <Loading rows={6} />
  const error = data.error ?? frame.find((q) => q.error)?.error
  if (error) return <LoadError error={error} />
  if (!data.supported) {
    return (
      <div className="max-w-2xl">
        <PageHeader title="Scheduled" />
        <Card>
          <EmptyState icon={<RepeatIcon size={26} />} title="Coming with the next database update">
            Once the database has it, the bills, income and transfers that repeat live here.
          </EmptyState>
        </Card>
      </div>
    )
  }
  const formProps = {
    budgetId, accounts: accounts.data ?? [], categories: categories.data ?? [], groups: groups.data ?? [], payees: payees.data ?? [],
    today, onClose: () => setPanel(null),
  }
  const startId = startAccount(accounts.data ?? [], recall(lastAccountKey(budgetId)))?.account_id ?? ''
  const add = () => setPanel({ kind: 'new' })
  const edit = (s: Scheduled) => setPanel({ kind: 'edit', schedule: s })
  const empty = data.schedules.length === 0

  return (
    <div className="max-w-5xl">
      <PageHeader title="Scheduled"
                  subtitle="Bills, income and transfers that repeat. Each is entered on its day, approved and not yet cleared."
                  actions={!empty ? <Button variant="primary" icon={<PlusIcon size={18} />} onClick={add}>New</Button> : undefined} />
      {empty ? (
        <Card>
          <EmptyState icon={<RepeatIcon size={26} />} title="Nothing scheduled yet"
                      action={<Button variant="primary" icon={<PlusIcon size={18} />} onClick={add}>New scheduled transaction</Button>}>
            Rent, salary, a monthly transfer to savings: add it once and it enters itself on the day. Or choose Repeat when you add a
            transaction.
          </EmptyState>
        </Card>
      ) : (
        <>
          <Soon {...soon} currency={currency} />
          {layout === 'desktop'
            ? <ScheduleTable groups={grouped} today={today} onEdit={edit} actions={actions} />
            : grouped.map((g) => (
              <section key={g.key} aria-label={g.label} className="mb-6">
                <SectionLabel trailing={g.rows.length === 1 ? '1 schedule' : `${g.rows.length} schedules`}>{g.label}</SectionLabel>
                <ul className="divide-y divide-line overflow-hidden rounded-card bg-surface shadow-card">
                  {g.rows.map((s) => (
                    <li key={s.id}>
                      <button type="button" onClick={() => edit(s)} aria-label={`Edit ${titleOf(s)}, next on ${s.next_date}`}
                              className="flex min-h-[4.25rem] w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-sunken active:bg-sunken">
                        <DateTile date={s.next_date} muted={s.paused} />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-baseline justify-between gap-3">
                            <span className={`truncate text-body font-semibold ${s.paused ? 'text-ink-2' : 'text-ink'}`}>{titleOf(s)}</span>
                            <Money cents={s.amount} currency={s.account_currency} kind="flow"
                                   className={`shrink-0 text-body font-semibold ${s.paused ? 'opacity-60' : ''}`} />
                          </span>
                          <span className="mt-0.5 flex items-center gap-1.5 text-footnote text-ink-2">
                            <RepeatIcon size={13} className="text-muted" />
                            {/* the tile has the day; the sheet and the desktop's Repeats column say it in full */}
                            <span className="truncate">{frequencyLabel(s.frequency)} · {detailOf(s)}</span>
                            <StateBadge s={s} />
                          </span>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
        </>
      )}
      {panel?.kind === 'new' ? <ScheduleForm {...formProps} schedule={null} defaultAccountId={startId} /> : null}
      {panel?.kind === 'edit' ? <ScheduleForm {...formProps} schedule={panel.schedule} /> : null}
    </div>
  )
}

/** An account of the schedule is closed: nothing is entered (paused and due ones have their own group). */
function StateBadge({ s }: { s: Scheduled }) {
  return s.account_closed ? <Badge tone="caution" className="ml-auto shrink-0">Account closed</Badge> : null
}

/** The next 30 days: one card on the phone, three side by side from 640 px. */
function Soon({ out, into, count, transfers, currency }: { out: number; into: number; count: number; transfers: number; currency: string }) {
  const card = 'min-w-0 sm:rounded-card sm:bg-surface sm:px-4 sm:py-3 sm:shadow-card'
  return (
    <dl aria-label="The next 30 days"
        className="mb-6 grid grid-cols-2 gap-x-4 gap-y-2.5 rounded-card bg-surface px-4 py-3 shadow-card sm:max-w-3xl sm:grid-cols-3 sm:gap-2 sm:rounded-none sm:bg-transparent sm:p-0 sm:shadow-none">
      <div className={card}>
        <dt className="text-caption font-semibold text-ink-2">Going out · 30 days</dt>
        <dd><Money cents={out} currency={currency} kind="flow" className="font-display text-title font-bold" /></dd>
      </div>
      <div className={card}>
        <dt className="text-caption font-semibold text-ink-2">Coming in · 30 days</dt>
        <dd><Money cents={into} currency={currency} kind="flow" className="font-display text-title font-bold" /></dd>
      </div>
      <div className={`col-span-2 border-t border-line pt-2.5 sm:col-span-1 sm:border-0 ${card}`}>
        <dt className="text-caption font-semibold text-ink-2">Entered in 30 days</dt>
        <dd className="flex items-baseline gap-1.5">
          <span className="num font-display text-title font-bold text-ink">{count}</span>
          <span className="min-w-0 truncate text-footnote text-ink-2">
            {count === 1 ? 'time' : 'times'}{transfers > 0 ? `, ${transfers} of them ${transfers === 1 ? 'a transfer' : 'transfers'}` : ''}
          </span>
        </dd>
      </div>
    </dl>
  )
}

type Actions = ReturnType<typeof useScheduleActions>

function ScheduleTable({ groups, today, onEdit, actions }: { groups: Group[]; today: IsoDate; onEdit: (s: Scheduled) => void; actions: Actions }) {
  const th = 'py-2.5 text-caption font-semibold tracking-wide text-muted uppercase'
  return (
    <div className="rounded-card bg-surface shadow-card">
      <table className="w-full table-fixed border-collapse text-footnote" aria-label="Scheduled transactions">
        <colgroup>
          <col className="w-40" /><col /><col className="w-[18%]" /><col className="w-[16%]" /><col className="w-48" />
          <col className="w-32" /><col className="w-14" />
        </colgroup>
        <thead>
          <tr className="border-b border-line">
            <th scope="col" className={`${th} pl-4 text-left`}>Next</th>
            <th scope="col" className={`${th} px-2 text-left`}>Payee</th>
            <th scope="col" className={`${th} px-2 text-left`}>Category</th>
            <th scope="col" className={`${th} px-2 text-left`}>Account</th>
            <th scope="col" className={`${th} px-2 text-left`}>Repeats</th>
            <th scope="col" className={`${th} px-2 text-right`}>Amount</th>
            <th scope="col" className={th}><span className="sr-only">Actions</span></th>
          </tr>
        </thead>
        {groups.map((g) => (
          <tbody key={g.key} aria-label={g.label}>
            <tr>
              <th scope="colgroup" colSpan={7}
                  className="border-b border-line bg-sunken/60 py-1.5 pl-4 text-left text-caption font-semibold tracking-wide text-ink-2 uppercase">
                {g.label}
              </th>
            </tr>
            {g.rows.map((s) => (
              <tr key={s.id} data-testid={`schedule-${s.id}`} onClick={() => onEdit(s)}
                  className={`cursor-pointer border-b border-line transition-colors hover:bg-sunken/70 ${s.paused ? 'text-ink-2' : 'text-ink'}`}>
                <td className="py-2 pl-4">
                  <span className="flex items-center gap-3">
                    <DateTile date={s.next_date} muted={s.paused} size="sm" />
                    <span className={`text-footnote ${s.next_date < today && !s.paused ? 'font-semibold text-caution' : 'text-ink-2'}`}>
                      {relativeLabel(s.next_date, today)}
                    </span>
                  </span>
                </td>
                <td className="px-2 py-2">
                  <span className="block truncate text-body font-medium">{titleOf(s)}</span>
                  {s.memo ? <span className="block truncate text-caption text-ink-2">{s.memo}</span> : null}
                </td>
                <td className="truncate px-2 py-2 text-ink-2">{s.transfer_account_id ? (s.category_name ?? 'Transfer') : (s.category_name ?? '—')}</td>
                <td className="truncate px-2 py-2 text-ink-2">{s.account_name}</td>
                <td className="px-2 py-2 text-ink-2">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate">{cadence(s)}</span>
                    <StateBadge s={s} />
                  </span>
                </td>
                <td className="px-2 py-2 text-right">
                  <Money cents={s.amount} currency={s.account_currency} kind="flow" className={`text-body font-semibold ${s.paused ? 'opacity-60' : ''}`} />
                </td>
                <td className="py-1 pr-1.5 text-center" onClick={(e) => e.stopPropagation()}>
                  <OverflowMenu label={`Actions for ${titleOf(s)}`} icon={<MoreIcon size={18} />} className="inline-block text-left [&>button]:size-9"
                                items={[
                                  { label: 'Enter now', icon: <CheckIcon size={18} />, onSelect: () => actions.enter(s),
                                    disabled: actions.busy || s.account_closed },
                                  { label: 'Skip this one', icon: <SkipIcon size={18} />, onSelect: () => actions.skip(s), disabled: actions.busy },
                                  s.paused
                                    ? { label: 'Resume', icon: <PlayIcon size={18} />, onSelect: () => actions.setPaused(s, false), disabled: actions.busy }
                                    : { label: 'Pause', icon: <PauseIcon size={18} />, onSelect: () => actions.setPaused(s, true), disabled: actions.busy },
                                  { label: 'Edit', icon: <EditIcon size={18} />, onSelect: () => onEdit(s) },
                                ]} />
                </td>
              </tr>
            ))}
          </tbody>
        ))}
      </table>
      <p className="px-4 py-2 text-caption text-ink-2">
        Entered at night on its day, approved and not yet cleared; the bank's own row then claims it. {scheduleCount(groups)}
      </p>
    </div>
  )
}

const scheduleCount = (groups: Group[]) => {
  const n = groups.reduce((t, g) => t + g.rows.length, 0)
  return n === 1 ? '1 schedule.' : `${n} schedules.`
}

export { scheduleName }
