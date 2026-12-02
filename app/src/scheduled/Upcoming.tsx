// "Upcoming" at the top of a register (one account's, or the combined one of a scope): the next 30
// days of the schedules that touch its accounts, greyed, since an occurrence is not a transaction
// until the nightly run or Enter now makes it one (data-model.md §4 "Scheduled transactions"). A
// transfer shows in both accounts' registers, each from its own side. The schedule's next
// occurrence offers Enter now and Skip this one; a later one only leads to the schedule.
//   phone, tablet  a quiet card of rows, each with its calendar tile; a tap opens the occurrence
//                  (Enter now, Skip this one, Edit schedule); the first three, then "Show n more"
//   desktop        the register table's own columns (date, account, payee, category, memo,
//                  outflow, inflow), so the figures line up with the rows below; a click opens the
//                  occurrence, the ⋯ at the end of a row has its actions
// Nothing shows while the database has no scheduled transactions, or none is due in the window.
import { Link } from '@tanstack/react-router'
import { useMemo, useState, type ReactNode } from 'react'
import type { Scheduled } from '../api/scheduled'
import type { AccountBalance, Category, CategoryGroup, Payee } from '../api/types'
import { CheckIcon, ChevronRight, EditIcon, MoreIcon, RepeatIcon, SkipIcon } from '../components/icons'
import { Button, OverflowMenu, Sheet } from '../components/ui'
import { dayLabel, type IsoDate } from '../lib/dates'
import { formatCents, formatFlow } from '../lib/money'
import { useBreakpoint } from '../lib/media'
import { useScheduleActions } from './actions'
import { cadence, relativeLabel, upcomingFor, whenLabel, type Upcoming } from './occurrences'
import { DateTile } from './parts'
import { ScheduleForm } from './ScheduleForm'
import { useScheduled } from './useScheduled'

/** Rows shown before "Show n more": the phone's card, the desktop's table. */
const FIRST = { list: 3, table: 5 }

export function UpcomingSection({ budgetId, accountIds, today, accounts, categories, groups, payees, showAccount = false,
  selecting = false }: {
  budgetId: string
  /** the register's accounts */
  accountIds: string[]
  today: IsoDate
  accounts: AccountBalance[]
  categories: Category[]
  groups: CategoryGroup[]
  payees: Payee[]
  /** rows of several accounts: each names its own */
  showAccount?: boolean
  /** the register is ticking rows: the table keeps a tick column's room so the columns stay in line */
  selecting?: boolean
}) {
  const { schedules } = useScheduled(budgetId)
  const key = accountIds.join(',')
  const rows = useMemo(() => upcomingFor(schedules, new Set(key.split(',')), today), [schedules, key, today])
  const [open, setOpen] = useState<Upcoming | null>(null)
  const [editing, setEditing] = useState<Scheduled | null>(null)
  const [all, setAll] = useState(false)
  const layout = useBreakpoint()
  const actions = useScheduleActions(budgetId)
  if (rows.length === 0) return null
  const table = layout === 'desktop'
  const first = table ? FIRST.table : FIRST.list
  const shown = all ? rows : rows.slice(0, first)
  const more = rows.length - shown.length
  const toggle = rows.length > first ? (
    <button type="button" onClick={() => setAll((a) => !a)}
            className="w-full py-2.5 text-center text-footnote font-semibold text-accent-ink hover:bg-sunken/60">
      {all ? 'Show fewer' : `Show ${more} more`}
    </button>
  ) : null

  return (
    <section aria-label="Upcoming" className="mb-4">
      <div className="mb-2 flex items-end justify-between gap-3 px-1">
        <h2 className="flex items-center gap-1.5 text-footnote font-semibold tracking-wide text-ink-2 uppercase">
          <RepeatIcon size={14} strokeWidth={2} />Upcoming
          <span className="font-medium tracking-normal normal-case text-muted">· next 30 days</span>
        </h2>
        <Link to="/b/$budgetId/scheduled" params={{ budgetId }}
              className="hit -mr-1 inline-flex items-center gap-0.5 rounded-control px-1 text-footnote font-semibold text-accent-ink hover:underline">
          All scheduled<ChevronRight size={15} />
        </Link>
      </div>
      {table ? (
        <UpcomingTable rows={shown} today={today} showAccount={showAccount} selecting={selecting} onOpen={setOpen}
                       onEdit={(u) => setEditing(u.schedule)} actions={actions} footer={toggle} />
      ) : (
        <div className="rounded-card bg-surface/55 shadow-card">
          <ul className="divide-y divide-line">
            {shown.map((u) => (
              <li key={u.key}>
                <button type="button" onClick={() => setOpen(u)} aria-label={`Upcoming: ${u.title} on ${u.date}`}
                        className="flex min-h-15 w-full items-center gap-3 px-4 py-2.5 text-left transition-colors active:bg-sunken">
                  <DateTile date={u.date} muted size="sm" />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline justify-between gap-3">
                      <span className="truncate text-body font-medium text-ink-2">{u.title}</span>
                      <span className="num shrink-0 text-body font-semibold text-ink-2">{formatFlow(u.amount, u.currency)}</span>
                    </span>
                    <span className="flex items-center gap-1 text-footnote text-muted">
                      <span className="truncate">
                        {[relativeLabel(u.date, today), showAccount ? u.accountName : null, u.detail].filter(Boolean).join(' · ')}
                      </span>
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {toggle ? <div className="border-t border-line">{toggle}</div> : null}
        </div>
      )}
      {open ? (
        <OccurrenceSheet item={open} today={today} actions={actions} first={rows.find((r) => r.schedule.id === open.schedule.id && r.isNext)}
                         onClose={() => setOpen(null)} onEdit={() => { setEditing(open.schedule); setOpen(null) }} />
      ) : null}
      {editing ? (
        <ScheduleForm budgetId={budgetId} schedule={editing} accounts={accounts} categories={categories} groups={groups} payees={payees}
                      today={today} onClose={() => setEditing(null)} />
      ) : null}
    </section>
  )
}

type Actions = ReturnType<typeof useScheduleActions>

/** The desktop's rows, in the register table's columns. */
function UpcomingTable({ rows, today, showAccount, selecting, onOpen, onEdit, actions, footer }: {
  rows: Upcoming[]; today: IsoDate; showAccount: boolean; selecting: boolean; onOpen: (u: Upcoming) => void
  onEdit: (u: Upcoming) => void; actions: Actions; footer: ReactNode
}) {
  // the corners of the card's first and last rows follow its radius (no clipping: the ⋯ menu opens below a row)
  const corners = '[&>tr:first-child>td:first-child]:rounded-tl-card [&>tr:first-child>td:last-child]:rounded-tr-card ' +
    '[&>tr:last-child>td:first-child]:rounded-bl-card [&>tr:last-child>td:last-child]:rounded-br-card'
  const first = selecting ? 'pl-1' : 'pl-4'
  return (
    <div className="rounded-card bg-surface/55 shadow-card">
      <table className="w-full table-fixed border-collapse text-footnote" aria-label="Upcoming scheduled transactions">
        <colgroup>
          {selecting ? <col className="w-11" /> : null}
          <col className="w-[5.5rem]" />{showAccount ? <col className="hidden w-32 xl:table-column" /> : null}<col /><col />
          <col className="hidden w-[14%] xl:table-column" />
          <col className="w-28" /><col className="w-28" /><col className="w-14" />
        </colgroup>
        <tbody className={corners}>
          {rows.map((u) => (
            <tr key={u.key} data-testid={`upcoming-${u.key}`} onClick={() => onOpen(u)}
                className="group cursor-pointer border-b border-line text-ink-2 last:border-b-0">
              {selecting ? <td className="group-hover:bg-sunken/70" /> : null}
              <td className={`num py-2 ${first} whitespace-nowrap group-hover:bg-sunken/70`} title={whenLabel(u.date, today)}>{dayLabel(u.date)}</td>
              {showAccount ? <td className="hidden truncate px-2 py-2 group-hover:bg-sunken/70 xl:table-cell">{u.accountName}</td> : null}
              <td className="px-2 py-2 group-hover:bg-sunken/70">
                <span className="flex min-w-0 items-center gap-1.5">
                  <RepeatIcon size={14} className="text-muted" />
                  <span className="min-w-0 truncate text-body font-medium">{u.title}</span>
                </span>
                {showAccount ? <span className="block truncate pl-5 text-footnote xl:hidden">{u.accountName}</span> : null}
              </td>
              <td className="truncate px-2 py-2 group-hover:bg-sunken/70">{u.detail ?? <span className="text-muted">—</span>}</td>
              <td className="hidden truncate px-2 py-2 group-hover:bg-sunken/70 xl:table-cell">{u.schedule.memo}</td>
              <td className="px-2 py-2 text-right group-hover:bg-sunken/70">
                {u.amount < 0 ? <span className="num text-body whitespace-nowrap">{formatCents(-u.amount, u.currency)}</span> : null}
              </td>
              <td className="px-2 py-2 text-right group-hover:bg-sunken/70">
                {u.amount > 0 ? <span className="num text-body whitespace-nowrap">{formatCents(u.amount, u.currency)}</span> : null}
              </td>
              <td className="py-1 pr-1.5 text-center group-hover:bg-sunken/70" onClick={(e) => e.stopPropagation()}>
                <OverflowMenu label={`Actions for ${u.title} on ${u.date}`} icon={<MoreIcon size={18} />}
                              className="inline-block text-left [&>button]:size-8" items={u.isNext ? [
                                { label: 'Enter now', icon: <CheckIcon size={18} />, onSelect: () => actions.enter(u.schedule),
                                  disabled: actions.busy || u.schedule.account_closed },
                                { label: 'Skip this one', icon: <SkipIcon size={18} />, onSelect: () => actions.skip(u.schedule),
                                  disabled: actions.busy },
                                { label: 'Edit schedule', icon: <EditIcon size={18} />, onSelect: () => onEdit(u) },
                              ] : [
                                { label: 'Enter now', icon: <CheckIcon size={18} />, disabled: true, note: 'Later' },
                                { label: 'Edit schedule', icon: <EditIcon size={18} />, onSelect: () => onEdit(u) },
                              ]} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {footer ? <div className="border-t border-line">{footer}</div> : null}
    </div>
  )
}

/** One occurrence: what it is, and Enter now and Skip this one when it is the schedule's next. */
function OccurrenceSheet({ item, first, today, actions, onClose, onEdit }: {
  item: Upcoming; first: Upcoming | undefined; today: IsoDate; actions: Actions; onClose: () => void; onEdit: () => void
}) {
  const s = item.schedule
  const facts: [string, string][] = [
    ['Account', item.accountName],
    ...(item.detail ? [[s.transfer_account_id && item.detail === 'Transfer' ? 'Kind' : 'Category', item.detail] as [string, string]] : []),
    ['Repeats', cadence(s)],
    ...(s.memo ? [['Memo', s.memo] as [string, string]] : []),
  ]
  return (
    <Sheet title="Upcoming" onClose={onClose}>
      <div className="space-y-5">
        <div className="flex items-center gap-4">
          <DateTile date={item.date} size="lg" />
          <div className="min-w-0 flex-1">
            <p className="text-footnote font-medium text-ink-2">{whenLabel(item.date, today)}</p>
            <p className="truncate font-display text-title font-bold tracking-tight">{item.title}</p>
            <p className={`num font-display text-title font-semibold ${item.amount > 0 ? 'text-positive' : 'text-ink'}`}>
              {formatFlow(item.amount, item.currency)}
            </p>
          </div>
        </div>
        <dl className="divide-y divide-line rounded-card bg-sunken px-4">
          {facts.map(([k, v]) => (
            <div key={k} className="flex items-baseline justify-between gap-4 py-2.5">
              <dt className="shrink-0 text-body text-ink-2">{k}</dt>
              <dd className="min-w-0 truncate text-right text-body font-medium">{v}</dd>
            </div>
          ))}
        </dl>
        {item.isNext ? (
          <div>
            <div className="grid grid-cols-2 gap-2">
              <Button variant="primary" size="compact" className="whitespace-nowrap" icon={<CheckIcon size={18} />}
                      disabled={actions.busy || s.account_closed} onClick={() => actions.enter(s, onClose)}>Enter now</Button>
              <Button size="compact" className="whitespace-nowrap" icon={<SkipIcon size={18} />} disabled={actions.busy}
                      onClick={() => actions.skip(s, onClose)}>Skip this one</Button>
            </div>
            <p className="mt-2 text-caption text-ink-2">
              Enter now adds it to the register dated today. Otherwise it is entered on {dayLabel(item.date)}, approved and not yet cleared.
            </p>
          </div>
        ) : (
          <p className="rounded-card bg-sunken px-4 py-3 text-footnote text-ink-2">
            A later one{first ? `: the one on ${dayLabel(first.date)} comes first` : ''}. Each is entered on its day.
          </p>
        )}
        <Button variant="ghost" className="w-full" icon={<EditIcon size={18} />} onClick={onEdit}>Edit schedule</Button>
      </div>
    </Sheet>
  )
}
