// The Categories filter of the spending reports (after YNAB's Reflect): a button in the report's
// bar that says what is counted ("All categories", "12 of 48"), opening on a wide screen a panel
// under it that applies each change at once, and on the phone a sheet with Apply. Both have a
// search (category and group names, without accents or case), All and None, and the budget's
// groups with a box each (all, some or none of the categories shown under it) over their
// categories. Hidden categories are offered only while the report counts them. The choice is the
// address's (reports/search.ts), so the three reports share it; the model is categorySelection.ts.
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type { TrendRow } from '../api/reports'
import type { Category, CategoryGroup } from '../api/types'
import { CheckIcon, ChevronDown, CloseIcon, SearchIcon, SlidersIcon } from '../components/icons'
import { Button, Card, EmptyState, inputClass, Sheet } from '../components/ui'
import {
  categoriesNote, countOf, decodeSelection, encodeSelection, filterGroups, filterLabel, groupState, idsOf, isOn, listable, searchGroups, setMany,
  type FilterGroup, type Selection,
} from './categorySelection'

export interface CategoryFilterState {
  /** the budget's categories and groups have loaded, so the address's choice is known */
  ready: boolean
  /** the groups offered (hidden ones only while they count) */
  groups: FilterGroup[]
  /** every category there is, hidden ones included */
  universe: string[]
  selection: Selection
  /** the ids offered */
  offered: string[]
  /** fewer categories counted than offered: the reports narrow their figures and say so */
  narrowed: boolean
  /** the categories counted among those offered */
  count: number
  /** what the reports' model counts: the choice when it narrows anything, else every category */
  counted: Selection
  onChange: (next: Selection) => void
}

/** The filter's state for a report: the address's choice among the budget's categories. */
export function useCategoryFilter(param: string | undefined, onParam: (param: string | undefined) => void,
  data: { rows: TrendRow[]; categories?: Category[]; groups?: CategoryGroup[] }, hidden: boolean): CategoryFilterState {
  const ready = data.categories !== undefined && data.groups !== undefined
  const all = useMemo(() => filterGroups(data.categories ?? [], data.groups ?? [], data.rows), [data.categories, data.groups, data.rows])
  const universe = useMemo(() => idsOf(all), [all])
  const selection = useMemo<Selection>(() => (ready ? decodeSelection(param, universe) : param === 'none' ? new Set() : null),
    [ready, param, universe])
  const groups = useMemo(() => listable(all, hidden), [all, hidden])
  const offered = useMemo(() => idsOf(groups), [groups])
  const { on, of } = countOf(selection, offered)
  const narrowed = ready && on < of
  return {
    ready, groups, universe, selection, offered, narrowed, count: on, counted: narrowed ? selection : null,
    onChange: (next) => onParam(encodeSelection(next, universe)),
  }
}

/** The button and its panel (wide) or sheet (phone); `roomy`: the phone's button has its row to itself. */
export function CategoryFilter({ filter, wide, param, roomy = false }: {
  filter: CategoryFilterState; wide: boolean; param: string | undefined; roomy?: boolean
}) {
  const [open, setOpen] = useState(false)
  const label = filter.ready ? filterLabel(filter.selection, filter.offered) : param === undefined ? 'All categories' : 'Categories'
  const narrowed = filter.narrowed
  // the button says the noun where there is room ("12 of 48 categories"), as Net worth's accounts do
  const shown = narrowed && (wide || roomy) && /^\d/.test(label) ? `${label} categories` : label
  const button = (
    <button type="button" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((o) => !o)}
            aria-label={narrowed ? `Categories: ${label}` : label}
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-full text-footnote font-semibold whitespace-nowrap transition-colors ${wide
              ? 'hit min-h-9 px-3' : 'min-h-11 px-4'} ${narrowed
              ? 'bg-accent-soft text-accent-ink' : `bg-surface shadow-card hover:text-ink ${open ? 'text-ink' : 'text-ink-2'}`}`}>
      <SlidersIcon size={16} strokeWidth={2} />
      <span className="num">{shown}</span>
      {wide ? <ChevronDown size={14} strokeWidth={2.2} className={`-mr-0.5 transition-transform duration-150 ${open ? 'rotate-180' : ''}`} /> : null}
    </button>
  )
  if (wide) return <Popover open={open} onClose={() => setOpen(false)} button={button} filter={filter} />
  return (
    <>
      {button}
      {open ? <FilterSheet filter={filter} onClose={() => setOpen(false)} /> : null}
    </>
  )
}

const PANEL_WIDTH = 352

/** A wide screen's panel under the button: every change applies at once; Escape or a click away closes it. */
function Popover({ open, onClose, button, filter }: { open: boolean; onClose: () => void; button: ReactNode; filter: CategoryFilterState }) {
  const box = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  close.current = onClose
  const [alignLeft, setAlignLeft] = useState(false)
  useEffect(() => {
    if (!open) return
    // under the button's right edge, unless that runs past the page's left edge (a bar that wrapped)
    const rect = box.current?.getBoundingClientRect()
    const edge = box.current?.closest('main')?.getBoundingClientRect().left ?? 0
    setAlignLeft(rect ? rect.right - PANEL_WIDTH < edge + 16 : false)
    box.current?.querySelector<HTMLInputElement>('input[type="search"]')?.focus({ preventScroll: true })
    const away = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) close.current() }
    document.addEventListener('pointerdown', away)
    return () => document.removeEventListener('pointerdown', away)
  }, [open])
  return (
    <div ref={box} className="relative"
         onKeyDown={(e) => {
           if (e.key !== 'Escape' || !open) return
           e.stopPropagation()
           onClose()
           box.current?.querySelector<HTMLButtonElement>('button[aria-haspopup]')?.focus()
         }}
         onBlur={(e) => { if (open && e.relatedTarget && !box.current?.contains(e.relatedTarget as Node)) onClose() }}>
      {button}
      {open ? (
        <div role="dialog" aria-label="Categories"
             className={`absolute top-full z-30 mt-2 flex w-[22rem] animate-rise flex-col rounded-card bg-surface shadow-float ring-1 ring-line ${alignLeft
               ? 'left-0 origin-top-left' : 'right-0 origin-top-right'}`}>
          <Panel filter={filter} selection={filter.selection} onChange={filter.onChange} dense
                 listClass="max-h-[min(26rem,calc(100dvh-17rem))] overflow-y-auto overscroll-contain px-4 pb-2" headClass="px-4 pt-4" />
        </div>
      ) : null}
    </div>
  )
}

/** The phone's sheet: the choice is a draft until Apply; closing it any other way changes nothing. */
function FilterSheet({ filter, onClose }: { filter: CategoryFilterState; onClose: () => void }) {
  const [draft, setDraft] = useState<Selection>(filter.selection)
  const none = countOf(draft, filter.offered).on === 0
  return (
    <Sheet title="Categories" onClose={onClose}
           footer={<Button variant="primary" className="w-full" disabled={none} onClick={() => { filter.onChange(draft); onClose() }}>Apply</Button>}>
      {/* the list keeps the sheet at its full height while a search shortens it */}
      <Panel filter={filter} selection={draft} onChange={setDraft} listClass="min-h-[calc(92dvh-17rem)] pb-2" headClass="sticky top-0 z-10 bg-surface pt-1" />
    </Sheet>
  )
}

/** The search, All and None, and the groups with their categories. */
function Panel({ filter, selection, onChange, dense = false, listClass, headClass }: {
  filter: CategoryFilterState; selection: Selection; onChange: (next: Selection) => void; dense?: boolean; listClass: string; headClass: string
}) {
  const [query, setQuery] = useState('')
  const listId = useId()
  const shown = searchGroups(filter.groups, query)
  const { on, of } = countOf(selection, filter.offered)
  const set = (ids: string[], value: boolean) => onChange(setMany(selection, ids, value, filter.universe))
  return (
    <>
      <div className={headClass}>
        <div className="relative">
          <SearchIcon size={18} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted" />
          <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search categories"
                 aria-label="Search categories" aria-controls={listId} autoComplete="off" enterKeyHint="search"
                 className={`${inputClass} pr-10 pl-10 [&::-webkit-search-cancel-button]:appearance-none`} />
          {query ? (
            <button type="button" aria-label="Clear the search" onClick={() => setQuery('')}
                    className="absolute top-1/2 right-1 grid size-9 -translate-y-1/2 place-items-center rounded-full text-muted hover:bg-sunken hover:text-ink">
              <CloseIcon size={16} strokeWidth={2} />
            </button>
          ) : null}
        </div>
        <div className="mt-2 flex min-h-10 items-center justify-between gap-3 border-b border-line pb-2">
          <p className="num text-footnote text-ink-2" aria-live="polite" data-testid="filter-count">
            {on === of ? `All ${of} chosen` : on === 0 ? 'None chosen' : `${on} of ${of} chosen`}
          </p>
          <div className="-mr-2 flex items-center">
            <TextButton disabled={on === of} onClick={() => onChange(null)}>All</TextButton>
            <TextButton disabled={on === 0} onClick={() => onChange(new Set())}>None</TextButton>
          </div>
        </div>
      </div>
      <div id={listId} className={listClass}>
        {shown.length === 0 ? (
          <p className="px-2 py-8 text-center text-footnote text-ink-2">No category matches “{query.trim()}”.</p>
        ) : (
          <ul aria-label="Categories" className="divide-y divide-line">
            {shown.map((g) => {
              const ids = g.categories.map((c) => c.id)
              return (
                <li key={g.key} className="py-1.5">
                  <Box state={groupState(g.categories, selection)} onToggle={(v) => set(ids, v)} dense={dense} strong
                       label={g.name} hint={g.hidden ? 'Hidden' : undefined} />
                  <ul aria-label={g.name}>
                    {g.categories.map((c) => (
                      <li key={c.id}>
                        <Box state={isOn(selection, c.id) ? 'all' : 'none'} onToggle={(v) => set([c.id], v)} dense={dense} indent
                             label={c.name} hint={c.hidden && !g.hidden ? 'Hidden' : undefined} />
                      </li>
                    ))}
                  </ul>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </>
  )
}

function TextButton({ children, ...props }: { children: ReactNode; disabled: boolean; onClick: () => void }) {
  return (
    <button type="button" {...props}
            className="hit min-h-9 rounded-control px-2.5 text-footnote font-semibold text-accent-ink transition-colors hover:bg-accent-soft disabled:pointer-events-none disabled:text-muted">
      {children}
    </button>
  )
}

/**
 * A row with a box: ticked, a dash for a group with some of its categories, or empty. A real
 * checkbox (mixed for the dash) under the drawn box, so VoiceOver and the keyboard use it as one.
 */
function Box({ state, onToggle, label, hint, strong = false, indent = false, dense }: {
  state: 'all' | 'some' | 'none'; onToggle: (on: boolean) => void; label: string; hint?: string; strong?: boolean; indent?: boolean
  dense: boolean
}) {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => { if (ref.current) ref.current.indeterminate = state === 'some' }, [state])
  const on = state !== 'none'
  return (
    <label className={`relative -mx-2 flex cursor-pointer items-center gap-3 rounded-control pr-2 transition-colors hover:bg-sunken ${indent
      ? 'pl-[2.375rem]' : 'pl-2'} ${dense ? 'min-h-9' : 'min-h-11'}`}>
      <input ref={ref} type="checkbox" checked={state === 'all'} onChange={() => onToggle(state !== 'all')} className="peer sr-only" />
      <span aria-hidden="true"
            className={`grid size-[18px] shrink-0 place-items-center rounded-[5px] border transition-colors peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent ${on
              ? 'border-accent bg-accent text-on-accent' : 'border-line-strong bg-surface'}`}>
        {state === 'all' ? <CheckIcon size={13} strokeWidth={3} /> : state === 'some' ? <span className="h-0.5 w-2 rounded-full bg-current" /> : null}
      </span>
      <span className={`min-w-0 flex-1 truncate text-body text-ink ${strong ? 'font-semibold' : ''}`}>{label}</span>
      {hint ? <span className="shrink-0 text-caption text-muted">{hint}</span> : null}
    </label>
  )
}

/** Under a figure that counts only some categories: "12 categories". */
export function FilterNote({ count, prefix = '', className = '' }: { count: number; prefix?: string; className?: string }) {
  return (
    <span className={`num text-footnote font-medium text-accent-ink ${className}`} data-testid="filter-note">
      {prefix ? `${prefix}${categoriesNote(count)}` : capitalise(categoriesNote(count))}
    </span>
  )
}

/** The categories chosen have nothing in the range, or none is chosen: said so, with the way back to all. */
export function NarrowedEmpty({ count, label, onAll, icon }: { count: number; label: string; onAll: () => void; icon: ReactNode }) {
  return (
    <Card>
      <EmptyState icon={icon} title={count === 0 ? 'No categories chosen' : `No spending in ${label}`}
                  action={<Button variant="tinted" onClick={onAll}>Show all categories</Button>}>
        {count === 0 ? 'Choose some in Categories above.'
          : `Nothing was spent in the ${count === 1 ? 'category' : `${count} categories`} chosen.`}
      </EmptyState>
    </Card>
  )
}

const capitalise = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)
