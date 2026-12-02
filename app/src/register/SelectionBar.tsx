// The bar of a register's selection: how many rows are ticked, Approve, Categorise (the same
// category picker as a row's, without "Split…") and Cancel. It floats at the bottom of the screen
// while the list scrolls under it (sticky in the register, so it never leaves the content column):
// on the phone above the tab bar, Cancel a round ✕ at its start so the two actions keep their
// words (and the rows' cleared buttons step aside, so the only circles are the ticks); wider, a compact bar centred under the table with Cancel at its end. While it shows, the
// page is marked has-selection so notices (an Undo) sit above it.
import { useEffect, useId, useRef, useState } from 'react'
import type { Category, CategoryGroup, RegisterRow } from '../api/types'
import { CheckIcon, ChevronDown, CloseIcon, SelectIcon } from '../components/icons'
import { Button } from '../components/ui'
import { useBreakpoint } from '../lib/media'
import { useBulkActions } from './bulk'
import { categoryPinned } from './pickerModel'
import { PickerPopup } from './pickers'
import { commonCategory } from './selection'

export function SelectionBar({ budgetId, chosen, categories, groups, onDone, onCancel }: {
  budgetId: string
  /** the ticked rows that are shown */
  chosen: RegisterRow[]
  categories: Category[]
  groups: CategoryGroup[]
  /** an action went through: untick the rows */
  onDone: () => void
  onCancel: () => void
}) {
  const phone = useBreakpoint() === 'phone'
  const bulk = useBulkActions(budgetId, onDone)
  const [picking, setPicking] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const listId = `${useId()}-list`
  useEffect(() => {
    document.documentElement.classList.add('has-selection')
    return () => document.documentElement.classList.remove('has-selection')
  }, [])
  const n = chosen.length
  const waiting = chosen.some((r) => !r.approved)
  const inflow = categories.find((c) => c.is_inflow)
  const pick = (categoryId: string | null) => {
    setPicking(false)
    const name = categoryId === null ? null : categoryId === inflow?.id ? 'Ready to Assign' : categories.find((c) => c.id === categoryId)?.name ?? null
    bulk.categorise.mutate({ rows: chosen, categoryId, name })
  }
  const what = n === 1 ? '1 row' : `${n} rows`

  return (
    <div role="region" aria-label="Selected rows"
         className="pointer-events-none sticky bottom-[calc(4.75rem+env(safe-area-inset-bottom))] z-20 mt-4 flex justify-center md:bottom-6">
      <div className="pointer-events-auto flex w-full max-w-lg animate-rise items-center gap-1 rounded-card bg-surface p-1.5 shadow-float dark:ring-1 dark:ring-line-strong md:w-auto md:max-w-none md:gap-2 md:pl-4">
        {phone ? (
          <button type="button" aria-label="Cancel selection" title="Cancel selection" onClick={onCancel}
                  className="hit grid size-10 shrink-0 place-items-center rounded-full text-ink-2 transition-colors hover:bg-sunken active:bg-sunken">
            <CloseIcon size={19} />
          </button>
        ) : null}
        <p className="num min-w-0 flex-1 truncate text-body font-semibold md:min-w-28 md:flex-none" aria-live="polite">
          {n === 0 ? <span className="font-medium text-ink-2">{phone ? 'Tick rows' : 'Tick the rows to change'}</span> : `${n} selected`}
        </p>
        <Button size={phone ? 'compact' : 'md'} className="shrink-0" icon={phone ? undefined : <CheckIcon size={17} strokeWidth={2.2} />} disabled={!waiting || bulk.busy}
                title={n > 0 && !waiting ? 'These rows are approved already' : undefined} onClick={() => bulk.approve.mutate(chosen)}>
          {bulk.approve.isPending ? 'Approving…' : 'Approve'}
        </Button>
        <Button ref={anchor} variant="primary" size={phone ? 'compact' : 'md'} className="shrink-0" disabled={n === 0 || bulk.busy}
                role="combobox" aria-haspopup="listbox" aria-expanded={picking} aria-controls={listId}
                aria-label={n > 0 ? `Categorise ${what}` : 'Categorise'} onClick={() => setPicking((p) => !p)}>
          {bulk.categorise.isPending ? 'Categorising…' : 'Categorise'}
          {!phone ? <ChevronDown size={16} strokeWidth={2.2} className={`-mr-1 transition-transform ${picking ? 'rotate-180' : ''}`} /> : null}
        </Button>
        {!phone ? <Button variant="ghost" className="shrink-0" onClick={onCancel}>Cancel</Button> : null}
      </div>
      {picking ? (
        <PickerPopup anchorRef={anchor} listId={listId} title={`Categorise ${what}`} value={commonCategory(chosen)}
                     source={{ categories, groups, pinned: categoryPinned(categories) }}
                     onPick={pick} onClose={() => setPicking(false)} />
      ) : null}
    </div>
  )
}

const textButton = 'hit inline-flex min-h-9 shrink-0 items-center rounded-control px-2 text-body font-semibold text-accent-ink transition-colors hover:bg-accent-soft active:bg-accent-soft'

/** The header's way in and out of selecting: on a desktop a button beside the others ("Select",
 *  "Done" while selecting); on the phone and a tablet the accent word, with "Select all" (or
 *  "Select none") beside "Done" while selecting. */
export function SelectToggle({ on, onToggle, desktop, allTicked, onAll }: {
  on: boolean
  onToggle: () => void
  desktop: boolean
  /** every row shown is ticked */
  allTicked: boolean
  onAll: (on: boolean) => void
}) {
  if (desktop) {
    return (
      <Button className="shrink-0" variant={on ? 'tinted' : 'secondary'} aria-pressed={on} icon={<SelectIcon size={18} />} onClick={onToggle}>
        {on ? 'Done' : 'Select'}
      </Button>
    )
  }
  return (
    <span className="flex shrink-0 items-center">
      {on ? <button type="button" className={textButton} onClick={() => onAll(!allTicked)}>{allTicked ? 'Select none' : 'Select all'}</button> : null}
      <button type="button" className={textButton} aria-pressed={on} onClick={onToggle}>{on ? 'Done' : 'Select'}</button>
    </span>
  )
}
