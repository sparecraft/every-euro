// Category and account pickers. Closed accounts are hidden from pickers (rules §10).
// A category picker is a field (or the register table's category cell, or the selection bar's
// Categorise) that opens a searchable list of the budget's categories by group (pickerModel.ts):
//   tablet, desktop  a popover anchored to the field, its search focused: typing narrows the list
//                    (name or group, any case or accent), ↑ ↓ move, Enter chooses the highlighted
//                    row, Escape closes, Tab closes and moves on
//   phone            a sheet with the same search at the top, not focused (the keyboard comes up
//                    only when she taps it), rows of at least 44 px
// Pinned at the top: "Split…" where the row can be split (choosing it calls onSplit and leaves
// the value as it was, as YNAB's "Split (Multiple Categories)"), Uncategorised, and "Ready to
// Assign (income)". Hidden categories stay out until "Show hidden (n)" at the bottom; a row
// already in a hidden category keeps showing it as its value.
import {
  useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject,
  type SyntheticEvent,
} from 'react'
import { createPortal } from 'react-dom'
import type { AccountBalance, Category, CategoryGroup } from '../api/types'
import { CategoryName } from '../components/CategoryName'
import { CheckIcon, ChevronDown, CloseIcon, EyeIcon, EyeOffIcon, SearchIcon, SplitIcon } from '../components/icons'
import { inputClass, Select, Sheet } from '../components/ui'
import { useBreakpoint } from '../lib/media'
import {
  anyOption, categoryPinned, choicesOf, initialKey, labelOf, pickerRows, SPLIT_VALUE, stepKey, TOGGLE_KEY, typedKey,
  type PickerCategory, type PickerRow, type Pinned,
} from './pickerModel'

export { SPLIT_VALUE } from './pickerModel'

/** What a picker lists: the categories, their groups, and the rows pinned at the top. */
export interface PickerSource {
  categories: PickerCategory[]
  groups: CategoryGroup[]
  pinned: Pinned[]
}

/** A trailing figure for a value (Move money: what each category has available). */
export type PickerDetail = (value: string | null) => ReactNode

const stop = (e: SyntheticEvent) => e.stopPropagation()
const PAGE = 8

// The list and its search ----------------------------------------------------------------------

function PickerPanel({ source, value, onPick, onCancel, onTab, label, touch, detail, listId }: {
  source: PickerSource
  /** the current value (checked in the list); undefined: none (the selection bar's) */
  value: string | null | undefined
  onPick: (value: string | null) => void
  onCancel: () => void
  onTab?: () => void
  label: string
  /** the phone's sheet: taller rows, the search not focused, the highlight only once she types */
  touch: boolean
  detail?: PickerDetail
  listId: string
}) {
  const [query, setQuery] = useState('')
  const [showHidden, setShowHidden] = useState(false)
  const rowsFor = (q: string, hidden: boolean) => pickerRows({ ...source, query: q, showHidden: hidden })
  const rows = rowsFor(query, showHidden)
  const [active, setActive] = useState(() => (value === undefined ? null : initialKey(rows, value)))
  const [keyed, setKeyed] = useState(!touch)
  const list = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const choices = choicesOf(rows)
  const activeKey = active === null ? null : choices.some((r) => r.key === active) ? active : choices[0]?.key ?? null
  const idOf = (key: string) => `${listId}-${key.replace(/[^\w-]/g, '_')}`

  // the current value in view when the list opens; the highlight in view as it moves
  useLayoutEffect(() => {
    if (activeKey) reveal(list.current, document.getElementById(idOf(activeKey)), true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    if (activeKey && keyed) reveal(list.current, document.getElementById(idOf(activeKey)), false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKey, keyed])

  const choose = (key: string | null) => {
    const row = choices.find((r) => r.key === key)
    if (!row) return
    if (row.kind === 'toggle') {
      setShowHidden(!showHidden)
      setActive(TOGGLE_KEY)
    } else {
      onPick(row.value)
    }
  }
  const type = (q: string) => {
    setQuery(q)
    setKeyed(q !== '' || !touch)
    const next = rowsFor(q, showHidden)
    setActive(q !== '' ? typedKey(next, q) : value === undefined ? null : initialKey(next, value))
  }
  const move = (step: number) => {
    setKeyed(true)
    setActive(stepKey(rows, activeKey, step))
  }
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    switch (e.key) {
      case 'ArrowDown': e.preventDefault(); move(1); break
      case 'ArrowUp': e.preventDefault(); move(-1); break
      case 'PageDown': e.preventDefault(); move(PAGE); break
      case 'PageUp': e.preventDefault(); move(-PAGE); break
      case 'Enter': e.preventDefault(); choose(activeKey); break
      case 'Escape': e.preventDefault(); e.stopPropagation(); onCancel(); break
      case 'Tab': onTab?.(); break
    }
  }

  // the flat rows as the list draws them: the pinned ones, then each group under its heading
  const sections: { heading: PickerRow & { kind: 'heading' } | null; rows: PickerRow[] }[] = []
  for (const r of rows) {
    if (r.kind === 'heading') sections.push({ heading: r, rows: [] })
    else if (r.kind === 'option') {
      if (sections.length === 0 || (r.pinned && sections[sections.length - 1]!.heading !== null)) sections.push({ heading: null, rows: [] })
      sections[sections.length - 1]!.rows.push(r)
    }
  }
  const toggle = rows.find((r) => r.kind === 'toggle')
  const rowHeight = touch ? 'min-h-11' : 'min-h-9 pointer-coarse:min-h-11'
  const highlighted = (key: string) => key === activeKey && keyed

  const option = (r: PickerRow & { kind: 'option' }) => {
    const current = value !== undefined && r.value === value
    const on = highlighted(r.key)
    return (
      <div key={r.key} id={idOf(r.key)} role="option" aria-selected={on} data-value={r.value ?? ''}
           onMouseDown={(e) => e.preventDefault()} onMouseMove={() => { if (!touch && r.key !== activeKey) setActive(r.key) }}
           onClick={() => choose(r.key)}
           className={`flex cursor-pointer scroll-mt-8 items-center gap-2 rounded-[8px] px-2.5 transition-colors duration-75 select-none ${rowHeight} ${on
             ? 'bg-accent-soft text-accent-ink' : `text-ink ${touch ? 'active:bg-sunken' : ''}`} ${current ? 'font-semibold' : ''}`}>
        {r.value === SPLIT_VALUE ? <SplitIcon size={16} className={on ? 'text-accent-ink' : 'text-ink-2'} /> : null}
        <span className={`flex min-w-0 flex-1 items-center gap-1 ${r.pinned && r.value === null && !on ? 'text-ink-2' : ''}`}>
          {r.pinned ? <span className="truncate">{r.label}</span> : <CategoryName name={r.label} />}
          {r.hidden ? <span className={`shrink-0 font-normal ${on ? 'text-accent-ink/70' : 'text-muted'}`}>(hidden)</span> : null}
        </span>
        {detail ? <span className="shrink-0 text-footnote font-normal">{detail(r.value)}</span> : null}
        <CheckIcon size={16} strokeWidth={2.4} className={`text-accent ${current ? '' : 'invisible'}`} />
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className={touch ? 'relative shrink-0 pb-2' : 'relative shrink-0 border-b border-line'}>
        <SearchIcon size={touch ? 18 : 17} className={`pointer-events-none absolute top-1/2 -translate-y-1/2 text-muted ${touch ? 'left-3 -mt-1' : 'left-3'}`} />
        <input ref={input} type="text" inputMode="search" enterKeyHint="go" autoComplete="off" autoCorrect="off" autoCapitalize="none"
               spellCheck={false} autoFocus={!touch} role="combobox" aria-expanded="true" aria-controls={listId} aria-autocomplete="list"
               aria-activedescendant={activeKey && keyed ? idOf(activeKey) : undefined} aria-label="Search categories"
               placeholder="Search categories" value={query} onChange={(e) => type(e.target.value)} onKeyDown={onKeyDown}
               className={touch ? `${inputClass} pr-10 pl-10`
                 : 'min-h-11 w-full bg-transparent pr-10 pl-10 text-callout text-ink placeholder:text-muted focus:outline-none focus-visible:outline-none'} />
        {query ? (
          <button type="button" aria-label="Clear the search" onMouseDown={(e) => e.preventDefault()}
                  onClick={() => { type(''); input.current?.focus() }}
                  className={`hit absolute right-2 grid size-7 place-items-center rounded-full text-muted hover:bg-sunken hover:text-ink ${touch ? 'top-[calc(50%-0.25rem)] -translate-y-1/2' : 'top-1/2 -translate-y-1/2'}`}>
            <CloseIcon size={15} strokeWidth={2.2} />
          </button>
        ) : null}
      </div>
      <div ref={list} id={listId} role="listbox" aria-label={label}
           className={`relative min-h-0 flex-1 overflow-y-auto overscroll-contain text-body ${touch ? '-mx-2.5 pb-2' : 'px-1.5 pb-1.5'}`}>
        {sections.map((s, i) => s.heading ? (
          <div key={s.heading.key} role="group" aria-labelledby={idOf(s.heading.key)}>
            <div id={idOf(s.heading.key)}
                 className={`sticky top-0 z-[1] bg-surface px-2.5 pb-1 text-caption font-semibold tracking-wide text-muted uppercase ${touch ? 'pt-3' : 'pt-2.5'}`}>
              <CategoryName name={s.heading.label} />
            </div>
            {s.rows.map((r) => (r.kind === 'option' ? option(r) : null))}
          </div>
        ) : (
          <div key={`pinned-${i}`} className={`${touch ? '' : 'pt-1.5'} ${sections.length > 1 ? 'mb-1 border-b border-line pb-1' : ''}`}>
            {s.rows.map((r) => (r.kind === 'option' ? option(r) : null))}
          </div>
        ))}
        {!anyOption(rows) ? (
          <p className="px-2.5 py-6 text-center text-footnote text-ink-2">No category matches “{query.trim()}”.</p>
        ) : null}
        {toggle && toggle.kind === 'toggle' ? (
          <div className={anyOption(rows) ? 'mt-1 border-t border-line pt-1' : ''}>
            <div id={idOf(toggle.key)} role="option" aria-selected={highlighted(toggle.key)} data-toggle=""
                 onMouseDown={(e) => e.preventDefault()} onMouseMove={() => { if (!touch && toggle.key !== activeKey) setActive(toggle.key) }}
                 onClick={() => choose(toggle.key)}
                 className={`flex cursor-pointer items-center gap-2 rounded-[8px] px-2.5 text-footnote font-semibold select-none ${rowHeight} ${highlighted(toggle.key)
                   ? 'bg-accent-soft text-accent-ink' : `text-accent-ink ${touch ? 'active:bg-sunken' : ''}`}`}>
              {toggle.showing ? <EyeOffIcon size={16} /> : <EyeIcon size={16} />}
              {toggle.showing ? 'Hide hidden categories' : `Show hidden (${toggle.count})`}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}

/** Scrolls a list so `el` is in view: centred (when it opens) or just in view, clear of the sticky group heading. */
function reveal(list: HTMLElement | null, el: HTMLElement | null, center: boolean) {
  if (!list || !el) return
  const top = el.offsetTop
  const bottom = top + el.offsetHeight
  const heading = 32
  if (center) list.scrollTop = Math.max(0, top - list.clientHeight / 2 + el.offsetHeight / 2)
  else if (top - heading < list.scrollTop) list.scrollTop = Math.max(0, top - heading)
  else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight
}

// The popover (tablet, desktop) and the sheet (phone) --------------------------------------------

export interface PickerPopupProps {
  anchorRef: RefObject<HTMLElement | null>
  /** the listbox's id (the trigger's aria-controls) */
  listId: string
  /** the sheet's title and the list's name */
  title: string
  source: PickerSource
  value: string | null | undefined
  onPick: (value: string | null) => void
  onClose: () => void
  /** where focus goes when the popover closes by a choice or Escape; the anchor by default */
  returnFocus?: () => void
  detail?: PickerDetail
}

export function PickerPopup(props: PickerPopupProps) {
  return useBreakpoint() === 'phone' ? <PickerSheet {...props} /> : <PickerPopover {...props} />
}

function PickerSheet({ title, source, value, onPick, onClose, detail, listId }: PickerPopupProps) {
  return createPortal(
    // a click in the sheet stays in it (the register's row under it double-clicks to edit)
    <div onClick={stop} onDoubleClick={stop}>
      <Sheet title={title} onClose={onClose} tall>
        <div className="flex h-full min-h-0 flex-col">
          <PickerPanel source={source} value={value} onPick={onPick} onCancel={onClose} label={title} touch detail={detail} listId={listId} />
        </div>
      </Sheet>
    </div>,
    document.body,
  )
}

function PickerPopover({ anchorRef, title, source, value, onPick, onClose, returnFocus, detail, listId }: PickerPopupProps) {
  const box = useRef<HTMLDivElement>(null)
  const place = useAnchored(anchorRef, box)
  useEffect(() => {
    const away = (e: PointerEvent) => {
      const t = e.target as Node
      if (box.current?.contains(t) || anchorRef.current?.contains(t)) return
      onClose()
    }
    document.addEventListener('pointerdown', away, true)
    return () => document.removeEventListener('pointerdown', away, true)
  }, [anchorRef, onClose])
  const back = () => (returnFocus ? returnFocus() : anchorRef.current?.focus({ preventScroll: true }))
  return createPortal(
    <div ref={box} style={place} onClick={stop} onDoubleClick={stop} data-picker=""
         className="fixed z-50 flex animate-rise flex-col overflow-hidden rounded-card bg-surface shadow-float dark:ring-1 dark:ring-line-strong">
      <PickerPanel source={source} value={value} label={title} touch={false} detail={detail} listId={listId}
                   onPick={(v) => { back(); onPick(v) }}
                   onCancel={() => { back(); onClose() }}
                   // Tab leaves: focus goes back to the field, and the Tab itself moves it on from there
                   onTab={() => { back(); onClose() }} />
    </div>,
    document.body,
  )
}

/** Where the popover goes: under its anchor (above it when there is more room there), as wide as
 *  the anchor within 18–24 rem, inside the window. */
function placeBy(anchor: HTMLElement | null): CSSProperties {
  if (!anchor) return { top: 0, left: 0 }
  const r = anchor.getBoundingClientRect()
  const vw = window.innerWidth
  const vh = window.innerHeight
  const width = Math.min(Math.max(r.width, 288), 384, vw - 16)
  const left = Math.min(Math.max(8, r.left), vw - width - 8)
  const below = vh - r.bottom - 12
  const above = r.top - 12
  const ideal = 400
  return below >= Math.min(ideal, 300) || below >= above
    ? { top: r.bottom + 6, left, width, maxHeight: Math.max(160, Math.min(ideal, below)) }
    : { bottom: vh - r.top + 6, left, width, maxHeight: Math.max(160, Math.min(ideal, above)) }
}

/** The popover's place, measured as it opens (so its search can take focus at once) and again as
 *  the page scrolls or the window changes size. */
export function useAnchored(anchorRef: RefObject<HTMLElement | null>, box: RefObject<HTMLElement | null>): CSSProperties {
  const [place, setPlace] = useState<CSSProperties>(() => placeBy(anchorRef.current))
  useEffect(() => {
    let frame = 0
    const again = (e?: Event) => {
      if (e?.type === 'scroll' && box.current?.contains(e.target as Node)) return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => setPlace(placeBy(anchorRef.current)))
    }
    // a sheet still sliding in moves the field after the popover opened: measure again when it stops
    again()
    const events = ['resize', 'scroll', 'animationend', 'transitionend'] as const
    for (const name of events) window.addEventListener(name, again, true)
    return () => {
      cancelAnimationFrame(frame)
      for (const name of events) window.removeEventListener(name, again, true)
    }
  }, [anchorRef, box])
  return place
}

// Fields ----------------------------------------------------------------------------------------

/**
 * A field that shows its value and opens the picker: the app's input look with a chevron, as the
 * native select it replaces. Its role is combobox, named by `label`.
 */
export function PickerField({ source, value, onPick, label, title = label, placeholder, disabled, className = '', detail }: {
  source: PickerSource
  value: string | null
  onPick: (value: string | null) => void
  label: string
  /** the phone sheet's title */
  title?: string
  /** what an unknown value (none chosen) says */
  placeholder: string
  disabled?: boolean
  className?: string
  detail?: PickerDetail
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLButtonElement>(null)
  const listId = `${useId()}-list`
  const text = labelOf(value, source.categories, source.pinned)
  const pinned = source.pinned.some((p) => p.value === value)
  return (
    <span className={`relative block ${className}`}>
      <button ref={ref} type="button" role="combobox" aria-haspopup="listbox" aria-expanded={open} aria-controls={listId}
              aria-label={label} disabled={disabled} onClick={() => setOpen((o) => !o)} data-value={value ?? ''}
              className={`${inputClass} flex items-center gap-2 pr-9 text-left ${open ? 'border-accent ring-3 ring-accent/20' : ''}`}>
        <span className={`flex min-w-0 flex-1 ${text === null || (value === null && pinned) ? 'text-muted' : ''}`}>
          {text === null ? <span className="truncate">{placeholder}</span> : pinned ? <span className="truncate">{text}</span> : <CategoryName name={text} />}
        </span>
        {detail && text !== null ? <span className="shrink-0 text-footnote">{detail(value)}</span> : null}
      </button>
      <ChevronDown size={16} className={`pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-muted transition-transform ${open ? 'rotate-180' : ''}`} />
      {open ? (
        <PickerPopup anchorRef={ref} listId={listId} title={title} source={source} value={value} detail={detail}
                     onPick={(v) => { setOpen(false); onPick(v) }} onClose={() => setOpen(false)} />
      ) : null}
    </span>
  )
}

/** A category field: "Split…" first when `onSplit` (choosing it calls onSplit), then Uncategorised and Ready to Assign (income). */
export function CategoryPicker({ categories, groups, value, onChange, label = 'Category', onSplit, disabled, className, none }: {
  categories: Category[]
  groups: CategoryGroup[]
  value: string | null
  onChange: (id: string | null) => void
  label?: string
  /** offers "Split…" first; choosing it calls this */
  onSplit?: () => void
  disabled?: boolean
  className?: string
  /** what no category is called ("Nothing to move"); Uncategorised by default */
  none?: string
}) {
  const source: PickerSource = { categories, groups, pinned: categoryPinned(categories, { split: onSplit !== undefined, none: none ?? 'Uncategorised' }) }
  return (
    <PickerField source={source} value={value} label={label} title={label} placeholder={none ?? 'Uncategorised'} disabled={disabled}
                 className={className} onPick={(v) => (v === SPLIT_VALUE ? onSplit?.() : onChange(v))} />
  )
}

export function AccountSelect({ accounts, value, onChange, exclude, label, disabled, emptyLabel = 'Choose an account', className }: {
  accounts: AccountBalance[]
  value: string
  onChange: (id: string) => void
  exclude?: string
  label: string
  disabled?: boolean
  /** the entry for no account */
  emptyLabel?: string
  className?: string
}) {
  const open = accounts.filter((a) => (!a.closed || a.account_id === value) && a.account_id !== exclude)
  return (
    <Select aria-label={label} value={value} disabled={disabled} className={className} onChange={(e) => onChange(e.target.value)}>
      <option value="">{emptyLabel}</option>
      {open.map((a) => (
        <option key={a.account_id} value={a.account_id}>{a.account_name}{a.on_budget ? '' : ' (off budget)'}</option>
      ))}
    </Select>
  )
}
