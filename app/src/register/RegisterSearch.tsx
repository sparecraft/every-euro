// The register's search (searchModel.ts for what it understands): a field that turns what is typed
// into filters, shown as chips, over the account's (or the combined scope's) whole history.
//   phone, tablet  YNAB's way: a rounded field with a close button beside it once searching; the
//                  chips in a row under it that scrolls sideways; while the field has the focus,
//                  the suggestions fill the page under it (icon, a muted "Category is:", the value
//                  in bold, how many rows it finds) with the results after them; a tap adds the
//                  chip, empties the field and lets go of the keyboard so the results show. The
//                  register's balances, actions and Upcoming step aside while searching (the views
//                  decide), so the page goes to the top, and back where it was when the search ends.
//   desktop        one token field: the chips inline before the caret, the suggestions in a list
//                  under it with their counts; ↑ ↓ move, Enter adds the one marked (at first the
//                  top one: what the text names exactly, else "Anything contains"), Backspace in an
//                  empty field marks the last chip and a second one takes it off, Escape empties
//                  the field and then closes the list; "/" anywhere outside a field puts the caret
//                  in the search. Tab leaves the field, as anywhere.
// What is typed filters the rows at once, as "Anything contains" narrowing what the chips found,
// until a suggestion takes its place. Suggestions that would find no row are left out once the
// whole history is in. An empty field offers the recent searches (the last five sets of chips,
// kept on this device only) and quick filters. Over the results a line says how many rows were
// found and their money out and in (SearchSummary). Leaving a search keeps its chips among the
// recent ones.
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  AccountsIcon, AlertIcon, AmountIcon, CalendarIcon, CheckIcon, ClockIcon, CloseIcon, EyeIcon, NoteIcon, PersonIcon, RulesIcon,
  ScaleIcon, SearchIcon, SparkIcon, SplitIcon, TagIcon, TransferIcon,
} from '../components/icons'
import { Button, Money } from '../components/ui'
import { useBreakpoint } from '../lib/media'
import { recall, remember } from '../lib/storage'
import {
  filterKey, filterLabel, isFilter, suggest, type Filter, type SearchContext, type StatusKey, type Suggestion,
} from './searchModel'
import type { SearchFound } from './useRegisterSearch'

const RECENT_MAX = 5
const SUGGESTION_MAX = 14
const recentKey = (budgetId: string) => `search-recent:${budgetId}`

function readRecent(budgetId: string): Filter[][] {
  try {
    // kept by an older build, perhaps: only sets this one knows every filter of
    const parsed: unknown = JSON.parse(recall(recentKey(budgetId)) ?? '[]')
    return Array.isArray(parsed)
      ? parsed.filter((set): set is Filter[] => Array.isArray(set) && set.length > 0 && set.every(isFilter)).slice(0, RECENT_MAX) : []
  } catch {
    return []
  }
}
const setKey = (filters: Filter[]) => filters.map(filterKey).join('|')

export interface SearchState {
  /** the account, or the combined scope, the search belongs to */
  scope: string
  filters: Filter[]
  text: string
  focused: boolean
  /** searching: opened (and not closed), something typed, or chips */
  active: boolean
  recent: Filter[][]
  setText: (text: string) => void
  setFocused: (on: boolean) => void
  /** the search page is open until close(): letting go of the field keeps it */
  open: () => void
  add: (f: Filter) => void
  remove: (index: number) => void
  /** replaces the chips (a recent search) */
  use: (filters: Filter[]) => void
  /** ends the search: no chips, no text (the chips join the recent ones) */
  close: () => void
}

/** The chips, and what is typed as "Anything contains" until a suggestion takes its place. */
export function effectiveFilters(search: Pick<SearchState, 'filters' | 'text'>): Filter[] {
  const typed = search.text.trim()
  return typed ? [...search.filters, { kind: 'text', field: 'any', text: typed, typed: true }] : search.filters
}

/** The search's state; it starts again when `scope` (the account, or the combined scope) changes. */
export function useSearchState(budgetId: string, scope: string): SearchState {
  const [filters, setFilters] = useState<Filter[]>([])
  const [text, setText] = useState('')
  const [focused, setFocused] = useState(false)
  const [opened, setOpened] = useState(false)
  const [recent, setRecent] = useState(() => readRecent(budgetId))
  const current = useRef(filters)
  current.current = filters
  const keep = (set: Filter[]) => {
    if (set.length === 0) return
    const next = [set, ...readRecent(budgetId).filter((r) => setKey(r) !== setKey(set))].slice(0, RECENT_MAX)
    remember(recentKey(budgetId), JSON.stringify(next))
    setRecent(next)
  }
  const keepRef = useRef(keep)
  keepRef.current = keep
  // another account or scope: a new search; the one left joins the recent ones (so does one left
  // open when the register goes away)
  const [shown, setShown] = useState(scope)
  const left = useRef<Filter[] | null>(null)
  if (shown !== scope) {
    left.current = filters
    setShown(scope)
    setFilters([])
    setText('')
    setOpened(false)
  }
  useEffect(() => {
    if (left.current) keepRef.current(left.current)
    left.current = null
  }, [scope])
  useEffect(() => () => keepRef.current(current.current), [])
  return {
    scope: shown, filters, text, focused, recent, active: opened || text !== '' || filters.length > 0,
    setText, setFocused, open: () => setOpened(true),
    add: (f) => {
      setFilters((fs) => (fs.some((x) => filterKey(x) === filterKey(f)) ? fs : [...fs, f]))
      setText('')
    },
    remove: (index) => setFilters((fs) => fs.filter((_, i) => i !== index)),
    use: (set) => {
      setFilters(set)
      setText('')
    },
    close: () => {
      keep(filters)
      setFilters([])
      setText('')
      setFocused(false)
      setOpened(false)
    },
  }
}

const STATUS_ICONS: Record<StatusKey, (p: { size: number; className: string }) => ReactNode> = {
  cleared: (p) => <CheckIcon {...p} />, uncleared: (p) => <CheckIcon {...p} />, approved: (p) => <CheckIcon {...p} />,
  reconciled: (p) => <ScaleIcon {...p} />, unreconciled: (p) => <ScaleIcon {...p} />, new: (p) => <SparkIcon {...p} />,
  auto: (p) => <RulesIcon {...p} />, pending: (p) => <ClockIcon {...p} />, review: (p) => <EyeIcon {...p} />,
  transfer: (p) => <TransferIcon {...p} />, split: (p) => <SplitIcon {...p} />, uncategorised: (p) => <AlertIcon {...p} />,
}
function SuggestionIcon({ s, size }: { s: Suggestion; size: number }) {
  const p = { size, className: 'text-ink-2' }
  const f = s.filter
  switch (f.kind) {
    case 'status': return <>{STATUS_ICONS[f.status](p)}</>
    case 'text': return f.field === 'payee' ? <PersonIcon {...p} /> : f.field === 'memo' ? <NoteIcon {...p} /> : <SearchIcon {...p} />
    case 'amount': return <AmountIcon {...p} />
    case 'date': return <CalendarIcon {...p} />
    case 'category': case 'group': return <TagIcon {...p} />
    case 'payee': return <PersonIcon {...p} />
    case 'account': return <AccountsIcon {...p} />
  }
}

type Row = { key: string; s?: Suggestion; recent?: Filter[]; count?: number }

/** The year the chips are about (a year, this year, last year), for a month typed without one. */
function chipYear(filters: Filter[], today: string): number | undefined {
  const years = filters.flatMap((f) => f.kind !== 'date' ? []
    : f.spec.type === 'year' ? [f.spec.year]
      : f.spec.type === 'relative' && (f.spec.key === 'this-year' || f.spec.key === 'last-year')
        ? [Number(today.slice(0, 4)) - (f.spec.key === 'last-year' ? 1 : 0)] : [])
  return years.length === 1 ? years[0] : undefined
}

export function RegisterSearch({ search, ctx, label, placeholder, count }: {
  search: SearchState
  ctx: SearchContext
  /** the field's accessible name ("Search this account") */
  label: string
  placeholder: string
  /** how many rows a suggestion would find beside the chips; null until the whole history is in */
  count: ((f: Filter) => number) | null
}) {
  const layout = useBreakpoint()
  const desktop = layout === 'desktop'
  const input = useRef<HTMLInputElement>(null)
  const listId = `${useId()}-search`
  const [active, setActive] = useState<string | null>(null)
  // Backspace in an empty field marks the last chip first
  const [armed, setArmed] = useState(false)
  const { filters, text, focused } = search
  const applied = new Set(filters.map(filterKey))
  // worked out (and counted) only while the list shows
  const suggestions = !focused ? [] : suggest(text, { ...ctx, year: chipYear(filters, ctx.today) })
    .filter((s) => !applied.has(filterKey(s.filter)))
    .map((s) => ({ s, n: count ? count(s.filter) : undefined }))
    // "Anything contains" stays: it is what Enter on the phone's Search key means
    .filter(({ s, n }) => n === undefined || n > 0 || s.key === 'text:any')
    .slice(0, SUGGESTION_MAX)
  // a recent search of the combined view's "Account is" fits only where that account is listed
  const fits = (set: Filter[]) => set.every((f) => f.kind !== 'account' || ctx.accounts.some((a) => a.account_id === f.id))
  const recent = focused && text.trim() === '' ? search.recent.filter((set) => setKey(set) !== setKey(filters) && fits(set)) : []
  const rows: Row[] = [
    ...recent.map((set) => ({ key: `recent:${setKey(set)}`, recent: set })),
    ...suggestions.map(({ s, n }) => ({ key: s.key, s, count: n })),
  ]
  const open = focused && rows.length > 0
  // typing marks the first suggestion, the one Enter adds
  const current = active && rows.some((r) => r.key === active) ? active : text.trim() !== '' ? rows[0]?.key ?? null : null

  // the phone: the register's header steps aside while searching, so the page starts at the top;
  // when the search ends it goes back where it was (read before anything moved)
  const searching = search.active && !desktop
  const scrolled = useRef<number | null>(null)
  const keepPlace = () => {
    if (!desktop && !search.active) scrolled.current = window.scrollY
  }
  // another account or scope ends the search: its page starts where it starts, not where the last one was
  const shownScope = useRef(search.scope)
  useLayoutEffect(() => {
    if (desktop) return
    const moved = shownScope.current !== search.scope
    shownScope.current = search.scope
    if (searching) {
      scrolled.current ??= window.scrollY
      window.scrollTo?.({ top: 0 })
    } else if (scrolled.current !== null) {
      if (!moved) window.scrollTo?.({ top: scrolled.current })
      scrolled.current = null
    }
  }, [searching, desktop, search.scope])
  // on the phone the page changes only once the tap on the field has landed (its click), so the
  // tap cannot land on what moved under the finger; a focus from the keyboard opens at once
  const opening = useRef(false)

  // "/" outside a field puts the caret in the search (desktop)
  useEffect(() => {
    if (!desktop) return
    const onKey = (e: globalThis.KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return
      if (t && (t.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]'))) return
      e.preventDefault()
      input.current?.focus()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [desktop])

  // on the phone the tap that opens the search moves the page (the header steps aside), and a
  // suggestion can land under the finger: a click counts only where its press began (null: on
  // the field; undefined: no press, as from a screen reader)
  const pressed = useRef<string | null | undefined>(undefined)
  const tapped = (row: Row) => {
    const began = pressed.current
    pressed.current = undefined
    if (began !== undefined && began !== row.key) return
    choose(row)
  }
  const choose = (row: Row) => {
    if (row.recent) search.use(row.recent)
    else if (row.s) search.add(row.s.filter)
    setActive(null)
    // the phone lets go of the keyboard so the results show; a desktop goes on typing
    if (!desktop) letGo()
  }
  const letGo = () => {
    input.current?.blur()
    search.setFocused(false)
  }
  const move = (step: number) => {
    if (rows.length === 0) return
    const i = rows.findIndex((r) => r.key === current)
    setActive(rows[i < 0 ? (step > 0 ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, i + step))]!.key)
  }
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // Enter that ends a word being composed (pinyin, kana) is the input method's (Safari says so by 229)
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    switch (e.key) {
      case 'ArrowDown': e.preventDefault(); move(1); break
      case 'ArrowUp': e.preventDefault(); move(-1); break
      case 'Enter': {
        e.preventDefault()
        const row = rows.find((r) => r.key === current)
        if (row) choose(row)
        else letGo()
        break
      }
      case 'Backspace':
        if (text === '' && filters.length > 0) {
          e.preventDefault()
          if (armed) {
            search.remove(filters.length - 1)
            setArmed(false)
          } else setArmed(true)
          return
        }
        break
      case 'Escape':
        e.preventDefault()
        e.stopPropagation()
        if (armed) setArmed(false)
        else if (text !== '') search.setText('')
        else letGo()
        return
    }
    setArmed(false)
  }

  const field = (
    <input ref={input} type="search" enterKeyHint="search" role="combobox" aria-label={label} aria-expanded={open}
           aria-controls={open ? listId : undefined} aria-autocomplete="list"
           aria-activedescendant={open && current ? `${listId}-${current.replace(/[^\w-]/g, '_')}` : undefined}
           autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false}
           placeholder={filters.length > 0 ? (desktop ? 'Add a filter' : 'Add a filter…') : placeholder} value={text}
           onPointerDown={() => {
             pressed.current = null
             keepPlace()
             opening.current = true
           }}
           // a press that turned into a scroll opens nothing
           onPointerCancel={() => {
             opening.current = false
             if (!search.active) scrolled.current = null
           }}
           onClick={() => {
             pressed.current = undefined
             opening.current = false
             search.open()
           }}
           onFocus={() => {
             search.setFocused(true)
             if (desktop || !opening.current) {
               keepPlace()
               search.open()
             }
           }}
           onBlur={() => {
             setActive(null)
             setArmed(false)
             opening.current = false
             if (desktop) {
               // a search left empty ends; the phone's page stays until Close
               if (text === '' && filters.length === 0) search.close()
               else search.setFocused(false)
               return
             }
             // a tap elsewhere took the focus: the suggestions over the rows stay until it has
             // landed, or the rows would move under the finger
             const settle = () => {
               window.removeEventListener('click', settle, true)
               clearTimeout(timer)
               setTimeout(() => { if (document.activeElement !== input.current) search.setFocused(false) }, 0)
             }
             window.addEventListener('click', settle, true)
             const timer = setTimeout(settle, 400)
           }}
           onChange={(e) => { search.setText(e.target.value); setActive(null); setArmed(false) }} onKeyDown={onKeyDown}
           className={desktop
             ? 'min-w-40 flex-1 bg-transparent py-1.5 text-callout text-ink placeholder:text-muted focus:outline-none [&::-webkit-search-cancel-button]:hidden'
             : 'h-11 w-full rounded-full border border-line bg-surface pr-10 pl-10 text-callout text-ink placeholder:text-muted transition-colors focus:border-accent focus:ring-3 focus:ring-accent/20 focus:outline-none [&::-webkit-search-cancel-button]:hidden'} />
  )
  const chips = filters.map((f, i) => (
    <Chip key={filterKey(f)} label={filterLabel(f, ctx.currency)} armed={armed && i === filters.length - 1}
          onRemove={() => { search.remove(i); setArmed(false) }} />
  ))
  const list = (
    <SuggestionList listId={listId} rows={rows} current={current} desktop={desktop} hasRecent={recent.length > 0}
                    currency={ctx.currency} onChoose={tapped} onPress={(k) => { pressed.current = k }}
                    onHover={(k) => { if (desktop) setActive(k) }} />
  )

  if (desktop) {
    return (
      <div className="relative mb-3" data-testid="register-search">
        <div className="flex min-h-11 flex-wrap items-center gap-1.5 rounded-control border border-line bg-surface py-1 pr-1.5 pl-3 transition-colors focus-within:border-accent focus-within:ring-3 focus-within:ring-accent/20"
             onMouseDown={(e) => { if (e.target === e.currentTarget) { e.preventDefault(); input.current?.focus() } }}>
          <SearchIcon size={18} className="text-muted" />
          {chips}
          {field}
          {filters.length > 0 || text ? (
            <button type="button" onClick={search.close} className="rounded-[8px] px-2 py-1 text-footnote font-semibold text-ink-2 hover:bg-sunken hover:text-ink">
              Clear
            </button>
          ) : <kbd className="mr-1 rounded-[5px] border border-line px-1.5 text-caption text-muted" aria-hidden="true">/</kbd>}
        </div>
        {open ? (
          <div className="absolute inset-x-0 top-full z-30 mt-1.5 animate-rise overflow-hidden rounded-card bg-surface shadow-float ring-1 ring-line"
               onMouseDown={(e) => e.preventDefault()}>
            {list}
          </div>
        ) : null}
      </div>
    )
  }
  return (
    <div className="mb-3" data-testid="register-search">
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <SearchIcon size={18} className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-muted" />
          {field}
          {text ? (
            <button type="button" aria-label="Clear the text" onMouseDown={(e) => e.preventDefault()} onClick={() => search.setText('')}
                    className="absolute top-1/2 right-2 grid size-7 -translate-y-1/2 place-items-center rounded-full bg-ink-2/80 text-surface">
              <CloseIcon size={13} strokeWidth={2.5} />
            </button>
          ) : null}
        </div>
        {search.active ? (
          <button type="button" aria-label="Close the search" onMouseDown={(e) => e.preventDefault()}
                  onClick={() => { search.close(); letGo() }}
                  className="grid size-11 shrink-0 place-items-center rounded-full bg-sunken text-ink transition-colors active:bg-line">
            <CloseIcon size={20} />
          </button>
        ) : null}
      </div>
      {chips.length > 0 ? (
        <div className="-mx-4 mt-2.5 flex gap-1.5 overflow-x-auto overscroll-x-contain px-4 pb-0.5 [scrollbar-width:none]" aria-label="Filters" role="group">
          {chips}
        </div>
      ) : null}
      {open ? <div className="mt-3" onMouseDown={(e) => e.preventDefault()}>{list}</div> : null}
    </div>
  )
}

function Chip({ label, onRemove, armed = false }: { label: string; onRemove: () => void; armed?: boolean }) {
  return (
    <span data-armed={armed || undefined}
          className={`inline-flex h-8 max-w-[16rem] shrink-0 items-center gap-0.5 rounded-full pr-1 pl-3 text-footnote font-semibold transition-colors ${armed
            ? 'bg-accent text-on-accent' : 'bg-accent-soft text-accent-ink'}`}>
      <span className="truncate">{label}</span>
      <button type="button" aria-label={`Remove ${label}`} onMouseDown={(e) => e.preventDefault()} onClick={onRemove}
              className="grid size-6 shrink-0 place-items-center rounded-full transition-colors hover:bg-accent/15 active:bg-accent/20">
        <CloseIcon size={13} strokeWidth={2.25} />
      </button>
    </span>
  )
}

function SuggestionList({ listId, rows, current, desktop, hasRecent, currency, onChoose, onPress, onHover }: {
  listId: string; rows: Row[]; current: string | null; desktop: boolean; hasRecent: boolean; currency: string
  onChoose: (r: Row) => void; onPress: (key: string) => void; onHover: (key: string) => void
}) {
  const idOf = (key: string) => `${listId}-${key.replace(/[^\w-]/g, '_')}`
  const heading = (text: string) => (
    <div role="presentation" className={desktop
      ? 'px-3 pt-2.5 pb-1 text-caption font-semibold tracking-wide text-muted uppercase'
      : 'pt-1 pb-1.5 text-headline font-semibold'}>{text}</div>
  )
  const firstSuggestion = rows.findIndex((r) => r.s)
  return (
    <div id={listId} role="listbox" aria-label="Search suggestions"
         className={desktop ? 'max-h-[22rem] overflow-y-auto overscroll-contain pb-1.5' : ''}>
      {hasRecent ? heading('Recent') : null}
      {rows.map((r, i) => {
        const on = r.key === current
        const body = r.recent ? (
          <>
            <ClockIcon size={desktop ? 17 : 21} className="text-ink-2" />
            <span className="min-w-0 flex-1 truncate">{r.recent.map((f) => filterLabel(f, currency)).join(' · ')}</span>
          </>
        ) : (
          <>
            <SuggestionIcon s={r.s!} size={desktop ? 17 : 21} />
            <span className="min-w-0 flex-1 truncate">
              {r.s!.prefix ? <span className="text-ink-2">{r.s!.prefix} </span> : null}
              <span className={r.s!.prefix ? 'font-semibold text-ink' : 'text-ink'}>{r.s!.value}</span>
            </span>
            {r.count !== undefined ? (
              <span className="shrink-0 text-footnote tabular-nums text-muted" aria-hidden="true">
                {r.count.toLocaleString('en-IE')}
              </span>
            ) : null}
          </>
        )
        // spoken as one phrase: "Payee is: Tesco, 12 rows"
        const words = r.recent ? r.recent.map((f) => filterLabel(f, currency)).join(' · ')
          : `${r.s!.prefix ? `${r.s!.prefix} ` : ''}${r.s!.value}`
        const name = r.count === undefined ? words : `${words}, ${r.count === 1 ? '1 row' : `${r.count.toLocaleString('en-IE')} rows`}`
        return (
          <div key={r.key}>
            {i === firstSuggestion ? heading('Suggestions') : null}
            <div id={idOf(r.key)} role="option" aria-selected={on} aria-label={name}
                 onPointerDown={() => onPress(r.key)} onClick={() => onChoose(r)}
                 onMouseMove={() => { if (!on) onHover(r.key) }}
                 className={desktop
                   ? `mx-1.5 flex min-h-9 cursor-pointer items-center gap-2.5 rounded-[8px] px-2 text-body ${on ? 'bg-accent-soft' : ''}`
                   : `flex min-h-[3.25rem] cursor-pointer items-center gap-4 border-b border-line text-callout last:border-b-0 active:bg-sunken ${on ? 'bg-sunken' : ''}`}>
              {body}
            </div>
          </div>
        )
      })}
    </div>
  )
}

/** "23 rows · out €412.30 · in €50.00" over the found rows; while the whole history loads, says so. */
export function SearchSummary({ count, out, inflow, currency, loading, partial, capped }: {
  count: number; out: number; inflow: number; currency: string; loading: boolean; partial: boolean; capped: boolean
}) {
  return (
    <p className="mb-3 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-footnote text-ink-2" role="status" data-testid="search-summary">
      <span className="font-semibold text-ink">{count === 1 ? '1 row' : `${count.toLocaleString('en-IE')} rows`}</span>
      {out > 0 ? <span>· out <Money cents={out} currency={currency} className="font-semibold text-ink" /></span> : null}
      {inflow > 0 ? <span>· in <Money cents={inflow} currency={currency} className="font-semibold text-positive" /></span> : null}
      {loading ? <span className="text-muted">· searching the rest of the history…</span> : null}
      {partial ? <span className="text-muted">· only the rows on this phone (the rest of the history needs a connection)</span> : null}
      {capped ? <span className="text-muted">· in the newest 10,000 rows</span> : null}
    </p>
  )
}

/** A search's summary over the rows it found, "Nothing found" when there are none, and "Show more" under them. */
export function SearchResults({ found, currency, children }: { found: SearchFound; currency: string; children: ReactNode }) {
  if (!found.searching) return <>{found.rows.length > 0 ? children : null}</>
  return (
    <>
      {found.summary ? (
        <SearchSummary count={found.summary.count} out={found.summary.out} inflow={found.summary.in} currency={currency}
                       loading={found.loading} partial={found.partial} capped={found.capped} />
      ) : null}
      {found.rows.length > 0 ? children : (
        <p className="py-8 text-center text-body text-ink-2">{found.loading ? 'Searching…' : 'Nothing found. Take a filter off, or try other words.'}</p>
      )}
      {found.rest > 0 ? (
        <div className="flex flex-col items-center gap-1.5 p-3">
          <Button size="sm" variant="tinted" onClick={found.showMore}>Show more</Button>
          <p className="text-caption text-ink-2">{found.rest.toLocaleString('en-IE')} more found</p>
        </div>
      ) : null}
    </>
  )
}
