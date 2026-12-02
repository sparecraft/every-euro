// "Cover €X from…": where the money for an underfunded category comes from when Ready to Assign
// holds less than the category is missing (the Underfunded list's "+"; budget-rules.md §2, §13,
// or a quick-assign chip's increase, §17, with `upTo` the amount the chip assigns),
// so nothing is over-assigned without asking. Ready to Assign first when it holds anything, then
// every category with money available, most first, each with what it has and what it keeps (or,
// when it has less, what is still to find); one tap on a row moves what is missing, or all the
// source has, through the Move money machinery (useMoveMoney:
// one assign() from Ready to Assign, two from a category, the first put back if the second is
// refused), and the rest waits for the next tap. Last, on purpose and in the caution colour,
// "Assign anyway", which over-assigns the month. Every move leaves an Undo. What is still missing
// is the engine's: the category's underfunded (or upTo − assigned) once the month has reloaded; at
// 0 the sheet closes.
// Hidden categories with money are left out of the sources until "Show hidden (n)" under them.
import { useEffect, useState, type ReactNode } from 'react'
import { AlertIcon, ChevronRight, EyeIcon, EyeOffIcon } from '../components/icons'
import { Button, Money, Sheet } from '../components/ui'
import type { Month } from '../lib/dates'
import { formatCents } from '../lib/money'
import { CategoryName } from './CategoryRows'
import { coverSources, type CategoryLine } from './model'
import { useMoveMoney } from './useBudget'

export function CoverSheet({ budgetId, month, line, lines, rta, reloading, upTo, onClose }: {
  budgetId: string
  month: Month
  /** the category to cover, as the month shows it now */
  line: CategoryLine
  /** the amount to have assigned (a quick-assign chip); without it, what the target still asks */
  upTo?: number
  /** every category of the month (view.all) */
  lines: CategoryLine[]
  /** the month's Ready to Assign; null before the budget starts */
  rta: number | null
  /** the month is reloading after a write: wait before the next move */
  reloading: boolean
  onClose: () => void
}) {
  const move = useMoveMoney(budgetId)
  const missing = Math.max(0, upTo === undefined ? line.target?.underfunded ?? 0 : upTo - line.assigned)
  const busy = move.isPending || reloading
  useEffect(() => {
    if (!busy && missing === 0) onClose()
  }, [busy, missing, onClose])

  const to = { categoryId: line.id, assigned: line.assigned, version: line.version }
  const fromReady = (amount: number) => move.mutate({ month, amount, from: null, to, fromName: null, toName: line.name })
  const fromLine = (source: CategoryLine, amount: number) => move.mutate({
    month, amount, from: { categoryId: source.id, assigned: source.assigned, version: source.version }, to,
    fromName: source.name, toName: line.name,
  })
  const ready = rta ?? 0
  const readyGives = Math.min(missing, Math.max(0, ready))
  const all = coverSources(lines, line, missing)
  const [showHidden, setShowHidden] = useState(false)
  const hiddenCount = all.filter((s) => s.line.hidden).length
  const sources = showHidden ? all : all.filter((s) => !s.line.hidden)

  return (
    <Sheet title={`Cover ${formatCents(missing)} from…`} onClose={onClose}>
      <div className="space-y-5 pb-1" aria-busy={busy}>
        <p className="text-body text-ink-2">
          <span className="font-semibold text-ink">{line.name}</span>{' '}
          {upTo === undefined ? 'wants' : 'needs'} <Money cents={missing} className="font-semibold text-ink" />{' '}
          more {upTo === undefined ? 'this month' : <>to have <Money cents={upTo} className="font-semibold text-ink" /> assigned</>};
          Ready to Assign has <Money cents={ready} className="font-semibold text-ink" />. Tap where the money comes from.
        </p>

        {readyGives > 0 ? (
          <Group label="Ready to Assign" heading={false}>
            <Source name="Ready to Assign" available={ready} gives={readyGives} missing={missing} verb="Assign" disabled={busy}
                    onPick={() => fromReady(readyGives)} />
          </Group>
        ) : null}

        <Group label="From a category">
          {sources.length === 0 ? (
            <li className="px-4 py-3 text-footnote text-ink-2">
              {hiddenCount > 0 ? 'Only hidden categories have money available in this month.' : 'No other category has money available in this month.'}
            </li>
          ) : sources.map((s) => (
            <Source key={s.line.id} name={s.line.name} hidden={s.line.hidden} available={s.line.available} gives={s.gives} missing={missing}
                    verb="Move" disabled={busy} onPick={() => fromLine(s.line, s.gives)} />
          ))}
          {hiddenCount > 0 ? (
            <li>
              <button type="button" onClick={() => setShowHidden(!showHidden)} aria-expanded={showHidden}
                      className="flex min-h-11 w-full items-center gap-2 px-4 text-left text-footnote font-semibold text-accent-ink transition-colors hover:bg-sunken active:bg-sunken">
                {showHidden ? <EyeOffIcon size={16} /> : <EyeIcon size={16} />}
                {showHidden ? 'Hide hidden categories' : `Show hidden (${hiddenCount})`}
              </button>
            </li>
          ) : null}
        </Group>

        <div className="space-y-3 border-t border-line pt-4">
          <p className="flex items-start gap-2 text-footnote text-ink-2">
            <AlertIcon size={16} className="mt-px shrink-0 text-caution" />
            <span>Assigning money you don't have takes Ready to Assign to{' '}
              <Money cents={ready - missing} kind="signed" className="font-semibold" />; the month stays over-assigned until
              money comes in or moves back.</span>
          </p>
          <Button variant="caution" size="sm" className="w-full py-3" disabled={busy} onClick={() => fromReady(missing)}
                  aria-label={`Assign ${formatCents(missing)} to ${line.name} anyway and over-assign the month`}>
            Assign anyway and over-assign the month
          </Button>
        </div>
      </div>
    </Sheet>
  )
}

function Group({ label, heading = true, children }: { label: string; heading?: boolean; children: ReactNode }) {
  return (
    <section aria-label={label}>
      {heading ? <h3 className="mb-1.5 px-1 text-footnote font-semibold tracking-wide text-ink-2 uppercase">{label}</h3> : null}
      <ul className="divide-y divide-line overflow-hidden rounded-card border border-line">{children}</ul>
    </section>
  )
}

/**
 * One place the money can come from: the whole row is the button. What it has sits on the right;
 * underneath the name, what it keeps after giving what is missing, or, when it has less, that it
 * gives all of it and how much is still to find.
 */
function Source({ name, hidden = false, available, gives, missing, verb, disabled, onPick }: {
  name: string; hidden?: boolean; available: number; gives: number; missing: number; verb: 'Move' | 'Assign'; disabled: boolean
  onPick: () => void
}) {
  const all = gives < missing
  return (
    <li>
      <button type="button" disabled={disabled} onClick={onPick} aria-label={`${verb} ${formatCents(gives)} from ${name}`}
              className="flex min-h-14 w-full items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-sunken active:bg-sunken disabled:opacity-50">
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-1 text-body font-semibold text-ink">
            <CategoryName name={name} wrap />{hidden ? <span className="shrink-0 font-normal text-muted">(hidden)</span> : null}
          </span>
          <span className="block truncate text-footnote text-ink-2">
            {all ? <>Gives all of it · <Money cents={missing - gives} /> still to find</> : <>Keeps <Money cents={available - gives} /></>}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-1">
          <Money cents={available} className="text-body font-semibold text-ink" />
          <ChevronRight size={18} className="text-muted" />
        </span>
      </button>
    </li>
  )
}
