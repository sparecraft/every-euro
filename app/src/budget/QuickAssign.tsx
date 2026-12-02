// Quick assign (budget-rules.md §17), YNAB's quick-budget options, in two places:
//   the month    "Quick assign" in the budget screen's month menu opens a sheet listing the modes
//                for the whole month, each with the server's preview: what it would assign in all,
//                to how many categories, and Ready to Assign afterwards, in the caution colour with
//                a warning when it would over-assign (allowed, rules §2). The four from history
//                come first, then Reduce overfunding (2026-10-27, the one that reads targets), with
//                each category it would lower, before → after; then Reset. A mode that would change
//                nothing is shown but off, with the reason. Choosing one applies it (quick_assign)
//                and leaves a notice with an Undo for every changed category.
//   a category   in its detail, under the assigned figure, four chips: last month's assigned, last
//                month's spending, and the two three-month averages; the one equal to what is
//                assigned now is marked. Beneath them, while the category holds more than its
//                target asks, Reduce overfunding with what goes back and what stays available (down
//                to the target, so the amount may be below zero; 2026-11-01). A tap assigns that amount
//                (BudgetMonth: through assign() with the "+"'s guard, Cover from… when Ready to
//                Assign cannot pay an increase).
// Every figure is the server's (quick_assign_preview): nothing is averaged or rounded here.
import { Fragment, type ReactNode } from 'react'
import type { QuickAmountKey, QuickAmounts, QuickAssignMode, QuickAssignPreview, QuickModePreview } from '../api/budget'
import { CategoryName } from '../components/CategoryName'
import { AlertIcon, CheckIcon, ChevronRight, type IconProps } from '../components/icons'
import { Money, Sheet } from '../components/ui'
import { addMonths, monthName, type Month } from '../lib/dates'
import { formatCents } from '../lib/money'
import { useQuickAssign } from './useQuickAssign'

/** The menu's icon: a bolt, as YNAB draws its quick budget (24×24, the icon set's stroke). */
export function BoltIcon({ size = 20, strokeWidth = 1.75, className = '', ...rest }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth={strokeWidth}
         strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" className={`shrink-0 ${className}`}
         data-icon="bolt" {...rest}>
      <path d="M13.2 3.5 5.5 13.6h6l-1 6.9 7.9-10.3h-6.1z" />
    </svg>
  )
}

const shortMonths = new Intl.DateTimeFormat('en-IE', { month: 'short', timeZone: 'UTC' })
const shortName = (m: Month) => shortMonths.format(new Date(`${m}-01T00:00:00Z`)).replace('.', '')
/** "Dec–Feb": the three months the averages read, for March. */
export function averageRange(month: Month): string {
  return `${shortName(addMonths(month, -3))}–${shortName(addMonths(month, -1))}`
}

const count = (n: number) => `${n} ${n === 1 ? 'category' : 'categories'}`

/** A mode's name in the sheet, and the line that says where its amounts come from. */
export function modeTitle(mode: QuickAssignMode): string {
  switch (mode) {
    case 'assigned_last_month': return 'Assigned last month'
    case 'spent_last_month': return 'Spent last month'
    case 'average_assigned': return 'Average assigned'
    case 'average_spent': return 'Average spent'
    case 'reduce_overfunding': return 'Reduce overfunding'
    case 'reset': return 'Reset to zero'
  }
}

/** "February's amounts · 18 categories", or why it changes nothing. */
export function modeDetail(p: QuickModePreview, month: Month): string {
  if (p.mode === 'reduce_overfunding') {
    return p.changed === 0 ? `Nothing is overfunded in ${monthName(month)}`
      : `Takes ${formatCents(p.total_before - p.total_after)} back from ${count(p.changed)}`
  }
  if (p.changed === 0) return p.mode === 'reset' ? 'Nothing is assigned yet' : 'Every category already has this'
  if (p.mode === 'reset') return `Takes ${formatCents(p.total_before)} back from ${count(p.changed)}`
  const last = monthName(addMonths(month, -1))
  const sources: Record<QuickAmountKey, string> = {
    assigned_last_month: `As in ${last}`,
    spent_last_month: `What ${last} spent`,
    average_assigned: `Mean of ${averageRange(month)}`,
    average_spent: `Mean spent, ${averageRange(month)}`,
  }
  const source = sources[p.mode as QuickAmountKey]
  return p.nonzero === 0 ? `${source} · clears ${count(p.changed)}` : `${source} · ${count(p.nonzero)}`
}

export function QuickAssignSheet({ budgetId, month, preview, names, onClose }: {
  budgetId: string
  month: Month
  preview: QuickAssignPreview
  /** a category's name, for the notice */
  names: (categoryId: string) => string
  onClose: () => void
}) {
  const run = useQuickAssign(budgetId, month, names)
  const busy = run.isPending
  const apply = (mode: QuickAssignMode) => run.mutate(mode, { onSuccess: onClose })
  const fromHistory = preview.modes.filter((m) => m.mode !== 'reset')
  const reset = preview.modes.find((m) => m.mode === 'reset')
  // not on a database without migration 20261027100000
  const reduce = preview.target_modes?.find((m) => m.mode === 'reduce_overfunding')
  const lowered = preview.categories.filter((c) =>
    c.in_whole_month && c.reduce_overfunding !== undefined && c.reduce_overfunding !== c.assigned)
  const scope = preview.categories.filter((c) => c.in_whole_month).length

  return (
    <Sheet title="Quick assign" onClose={onClose}>
      <div className="space-y-5 pb-1" aria-busy={busy}>
        <div>
          <p className="text-body text-ink-2">
            Replaces what each of the {count(scope)} shown has in {monthName(month)}. Hidden categories keep theirs.
          </p>
          <div className="mt-3 flex items-baseline justify-between gap-3 rounded-card bg-sunken px-4 py-3">
            <span className="text-footnote font-medium text-ink-2">Ready to Assign now</span>
            {preview.rta === null ? <span className="text-body text-ink-2">—</span>
              : <Money cents={preview.rta} kind="signed" className="text-headline font-semibold" />}
          </div>
        </div>
        <ModeList label="From the last three months">
          {fromHistory.map((m) => <ModeRow key={m.mode} p={m} month={month} disabled={busy} onPick={() => apply(m.mode)} />)}
        </ModeList>
        {reduce ? (
          <ModeList label="From targets">
            <ModeRow p={reduce} month={month} disabled={busy} onPick={() => apply('reduce_overfunding')}
                     changes={lowered.map((c) => ({
                       id: c.category_id, name: names(c.category_id), before: c.assigned, after: c.reduce_overfunding!,
                     }))} />
          </ModeList>
        ) : null}
        {reset ? (
          <ModeList label="Start over">
            <ModeRow p={reset} month={month} disabled={busy} onPick={() => apply('reset')} />
          </ModeList>
        ) : null}
      </div>
    </Sheet>
  )
}

function ModeList({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section aria-label={label}>
      <h3 className="mb-1.5 px-1 text-footnote font-semibold tracking-wide text-ink-2 uppercase">{label}</h3>
      <ul className="divide-y divide-line overflow-hidden rounded-card border border-line">{children}</ul>
    </section>
  )
}

/** A category a mode would change, by name, from what it has to what it would get. */
interface Change { id: string; name: string; before: number; after: number }

/** At most this many changes are listed under a mode; the rest are counted. */
const CHANGES_SHOWN = 4

/**
 * One mode: its name and what it would assign in all, then where the amounts come from (or what
 * it takes back), then the categories it would change when given (Reduce overfunding's, before →
 * after), then Ready to Assign afterwards, or, in the caution colour, the warning that it would go
 * below zero.
 */
function ModeRow({ p, month, disabled, onPick, changes = [] }: {
  p: QuickModePreview; month: Month; disabled: boolean; onPick: () => void; changes?: Change[]
}) {
  const off = p.changed === 0
  const over = p.rta_after !== null && p.rta_after < 0
  const title = modeTitle(p.mode)
  const detail = modeDetail(p, month)
  const listed = off ? [] : changes
  const after = p.rta_after === null ? ''
    : over ? `; would leave Ready to Assign at ${formatCents(p.rta_after)}` : `; leaves ${formatCents(p.rta_after)} to assign`
  const each = listed.map((c) => `; ${c.name} ${formatCents(c.before)} to ${formatCents(c.after)}`).join('')
  return (
    <li>
      <button type="button" disabled={disabled || off} onClick={onPick} data-testid={`quick-${p.mode}`}
              aria-label={off ? `${title}: ${detail}` : `${title}: ${formatCents(p.total_after)}, ${detail}${each}${after}`}
              className="flex min-h-16 w-full items-center gap-3 px-4 py-3 text-left transition-colors enabled:hover:bg-sunken enabled:active:bg-sunken disabled:cursor-default">
        <span className={`min-w-0 flex-1 ${off ? 'opacity-55' : ''}`}>
          <span className="flex items-baseline justify-between gap-3">
            <span className="min-w-0 text-body font-semibold text-ink">{title}</span>
            <Money cents={p.total_after} className="shrink-0 text-body font-semibold text-ink" />
          </span>
          <span className="mt-0.5 block text-footnote text-ink-2">{detail}</span>
          {listed.length > 0 ? <ChangeList changes={listed} /> : null}
          {off || p.rta_after === null ? null : over ? (
            <span className="mt-1 flex items-start gap-1.5 text-footnote font-medium text-caution">
              <AlertIcon size={15} className="mt-px" />
              <span>Would leave Ready to Assign at <Money cents={p.rta_after} className="font-semibold" /></span>
            </span>
          ) : (
            <span className="mt-0.5 block text-footnote text-ink-2">
              Leaves <Money cents={p.rta_after} className="font-medium text-ink" /> to assign
            </span>
          )}
        </span>
        <ChevronRight size={18} className={`text-muted ${off ? 'invisible' : ''}`} />
      </button>
    </li>
  )
}

/**
 * The categories a mode would change: name, then before → after, in columns so the amounts line up
 * (the befores at their right edge, the arrows under each other, the afters at the row's end).
 */
function ChangeList({ changes }: { changes: Change[] }) {
  const shown = changes.slice(0, CHANGES_SHOWN)
  const rest = changes.length - shown.length
  return (
    <span className="mt-1.5 block border-l-2 border-line pl-2.5 text-footnote" data-testid="quick-changes">
      <span className="grid grid-cols-[minmax(0,1fr)_auto_auto_auto] items-baseline gap-x-1.5 gap-y-0.5">
        {shown.map((c) => (
          <Fragment key={c.id}>
            <span className="flex min-w-0 pr-1.5 text-ink"><CategoryName name={c.name} /></span>
            <Money cents={c.before} className="text-right text-ink-2" />
            <span aria-hidden="true" className="text-ink-2">→</span>
            <Money cents={c.after} className="text-right font-semibold text-ink" />
          </Fragment>
        ))}
      </span>
      {rest > 0 ? <span className="mt-0.5 block text-ink-2">and {count(rest)} more</span> : null}
    </span>
  )
}

// A category's chips ---------------------------------------------------------------------------------

const CHIPS: { key: QuickAmountKey; label: string; long: string }[] = [
  { key: 'assigned_last_month', label: 'Last month', long: 'assigned last month' },
  { key: 'spent_last_month', label: 'Spent', long: 'spent last month' },
  { key: 'average_assigned', label: 'Avg assigned', long: 'average assigned' },
  { key: 'average_spent', label: 'Avg spent', long: 'average spent' },
]

/**
 * Four chips under a category's assigned figure: each a quick amount, a tap assigns it. The one
 * equal to what is assigned now carries a tick and does nothing. Beneath them, only while the
 * category holds more than its target asks (rules §17), Reduce overfunding: the amount it would
 * leave assigned (below zero when the month carried in more than the target), what goes back to
 * Ready to Assign, and what stays available.
 */
export function QuickChips({ name, amounts, assigned, available, disabled, onPick }: {
  name: string
  amounts: QuickAmounts
  assigned: number
  /** what the category has now, for what Reduce overfunding leaves it */
  available: number
  disabled: boolean
  onPick: (amount: number) => void
}) {
  const reduced = amounts.reduce_overfunding
  const back = reduced === undefined ? 0 : assigned - reduced
  return (
    <section aria-label={`Quick assign for ${name}`} data-testid="quick-chips">
      <h3 className="mb-2 flex items-center gap-1.5 text-footnote font-semibold tracking-wide text-ink-2 uppercase">
        <BoltIcon size={14} />Quick assign
      </h3>
      <div className="grid grid-cols-2 gap-2">
        {CHIPS.map((c) => {
          const amount = amounts[c.key]
          const on = amount === assigned
          return (
            <button key={c.key} type="button" disabled={disabled || on} aria-pressed={on} title={`Assign ${c.long}`}
                    onClick={() => onPick(amount)}
                    aria-label={on ? `${c.label}: ${formatCents(amount)}, assigned now` : `Assign ${formatCents(amount)} to ${name}, ${c.long}`}
                    className={`flex min-h-14 flex-col justify-center rounded-control border px-3 py-2 text-left transition-colors ${on
                      ? 'cursor-default border-accent/30 bg-accent-soft'
                      : 'border-line bg-surface enabled:hover:border-line-strong enabled:hover:bg-sunken enabled:active:bg-sunken disabled:opacity-45'}`}>
              <span className={`flex items-center justify-between gap-1 text-caption font-medium ${on ? 'text-accent-ink' : 'text-ink-2'}`}>
                {c.label}{on ? <CheckIcon size={14} strokeWidth={2.2} /> : null}
              </span>
              <Money cents={amount} className={`text-body font-semibold ${on ? 'text-accent-ink' : amount === 0 ? 'text-muted' : 'text-ink'}`} />
            </button>
          )
        })}
        {reduced !== undefined && reduced < assigned ? (
          <button type="button" disabled={disabled} onClick={() => onPick(reduced)} data-testid="quick-reduce" title="Reduce overfunding"
                  aria-label={`Reduce ${name} to ${formatCents(reduced)}: ${formatCents(back)} above its target goes back to Ready to Assign, leaving ${formatCents(available - back)} available`}
                  className="col-span-2 flex min-h-14 items-center justify-between gap-3 rounded-control border border-line bg-surface px-3 py-2 text-left transition-colors enabled:hover:border-line-strong enabled:hover:bg-sunken enabled:active:bg-sunken disabled:opacity-45">
            <span className="min-w-0">
              <span className="block text-caption font-medium text-ink-2">Reduce overfunding</span>
              <span className="block text-footnote text-ink-2">
                <Money cents={back} className="font-semibold text-positive" /> back to Ready to Assign
              </span>
              <span className="block text-caption text-ink-2">
                Leaves <Money cents={available - back} className="font-medium text-ink" /> available
              </span>
            </span>
            <Money cents={reduced} className="shrink-0 text-body font-semibold text-ink" />
          </button>
        ) : null}
      </div>
    </section>
  )
}
