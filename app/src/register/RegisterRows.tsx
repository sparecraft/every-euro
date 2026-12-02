// The register's rows, shared by one account's register (RegisterView) and the combined one of
// several accounts (CombinedRegisterView), with the balance cards above them.
//   phone and tablet  rows grouped by day (DayList); a row opens its editor as a sheet
//   desktop           a dense table (RegisterTable: date, payee, category, memo from 1280 px,
//                     outflow, inflow, cleared) with a sticky header; a click selects a row, the
//                     arrow keys move, Enter edits it, C clears or unclears it, Escape lets go
// With showAccount (the combined register of more than one account) each row also names its
// account: from 1280 px a column between Date and Payee; narrower, a line under the payee, so
// the payee and category columns get the width; on the phone the start of the subtitle line.
// The table's category cell edits in place: a plain on-budget row's cell is a category picker
// (the row's category as text until it is used) whose first entry, "Split…", opens the split
// sheet; a split's cell says "Split (n)", lists the lines in its tooltip and opens the same sheet.
// On the phone a split row opens its editor, which says "Edit split". The category cell's picker
// is the searchable popover of pickers.tsx (hidden categories behind "Show hidden").
// With a selection (the register's "Select"), each row carries a tick: on the table a checkbox
// column whose header ticks every row shown, a click (or Space, or X) ticks a row and a
// Shift-click ticks the range from the last one; on the phone a round tick at the start of each
// row, the whole row the checkbox. While selecting, a row does not open its editor.
// A row the bank has not booked yet says Pending; one not approved yet says New. A row of an
// account in another currency than the budget's carries its budget-currency amount and the rate.
// An add made offline and kept on the phone (offline/rows.ts) sits at its date with "Waiting to
// sync" (or "Needs attention" when the database refused it, "Sending…" while it goes); it is not
// in the database, so it has no cleared toggle, no tick, no category cell and no rate yet, and a
// tap (Enter, a double click) opens its own sheet (onQueued) instead of the editor.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { formatRate } from '../api/accounts'
import type { Category, CategoryGroup, RegisterRow } from '../api/types'
import { AlertIcon, CheckIcon, ChevronDown, CloudOffIcon, RefreshIcon } from '../components/icons'
import { Badge, Money } from '../components/ui'
import type { ListRow, QueuedMark } from '../offline/rows'
import { dayLabel } from '../lib/dates'
import { formatCents } from '../lib/money'
import { categoryPinned, SPLIT_VALUE } from './pickerModel'
import { transferLabel } from './payeeModel'
import { PickerPopup } from './pickers'
import type { RowSelection } from './selection'

export function describe(row: RegisterRow): string {
  if (row.is_split) return `Split (${row.lines?.length ?? 0})`
  // a transfer names its other account in the payee column; only an on/off-budget one has a category
  if (row.transfer_id) return row.category_name ?? ''
  if (row.role === 'off_budget') return ''
  if (row.role === 'income') return 'Ready to Assign'
  return row.category_name ?? 'Uncategorised'
}

/** The payee column: "Transfer to/from <account>" for a transfer side, as the payee field shows it (bank-sync.md §7). */
const payeeOf = (row: RegisterRow) => row.transfer_id
  ? transferLabel(row.amount < 0, row.transfer_account_name ?? 'another account') : row.payee_name ?? '—'
const editLabel = (row: ListRow) => row.queued
  ? `${QUEUED_WORDS[row.queued.state]}: ${payeeOf(row)} on ${row.date}`
  : `Edit ${row.transfer_id ? payeeOf(row) : row.payee_name ?? 'transaction'} on ${row.date}`

/** A row's budget-currency amount and rate, for rows of an account in another currency (rules §12). */
export function fxLine(budgetCurrency: string, setByHand: Set<string>) {
  return (row: RegisterRow): ReactNode => row.account_currency !== budgetCurrency ? (
    <span className="flex justify-between gap-2 text-caption text-ink-2" data-testid={`fx-${row.id}`}>
      <span className="truncate">
        {row.fx_rate_micro ? `1 ${budgetCurrency} = ${formatRate(row.fx_rate_micro)} ${row.account_currency}` : 'no rate'}
        {setByHand.has(row.id) ? ' · set by hand' : ''}
      </span>
      <Money cents={row.amount_budget} currency={budgetCurrency} className="shrink-0" />
    </span>
  ) : null
}

/** What the balance card says of adds kept on the phone: how many, and their sum when it has one currency. */
export interface Waiting {
  count: number
  /** null: the adds are in several currencies */
  total: number | null
}

/** Balance, Cleared and Uncleared (Balance less Cleared). On the phone one card: the balance large
 *  on its own line, Cleared and Uncleared smaller beneath, so a six-figure balance still fits. From
 *  640 px, three cards side by side. Adds kept on the phone are not in these figures: a line under
 *  the balance says how many wait ("+ 2 waiting to sync") and what they come to. */
export function Balances({ balance, cleared, currency, waiting }: {
  balance: number; cleared: number; currency: string; waiting?: Waiting
}) {
  const card = 'min-w-0 sm:rounded-card sm:bg-surface sm:px-3 sm:py-3 sm:shadow-card'
  const minor = 'border-t border-line pt-2.5 sm:border-0 sm:pt-3'
  return (
    <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-2.5 rounded-card bg-surface px-4 py-3 shadow-card sm:max-w-xl sm:grid-cols-3 sm:gap-2 sm:rounded-none sm:bg-transparent sm:p-0 sm:shadow-none">
      <div className={`col-span-2 sm:col-span-1 ${card}`}>
        <dt className="text-caption font-semibold text-ink-2">Balance</dt>
        <dd><Money cents={balance} currency={currency} kind="balance" className="font-display text-large font-bold sm:text-title" /></dd>
        {waiting && waiting.count > 0 ? (
          // one line on the phone's wide card; in a narrow card from 640 px the sum goes under the words
          <dd className="mt-0.5 flex items-center gap-x-1.5 text-caption font-medium text-ink-2 sm:flex-col sm:items-start"
              data-testid="balance-waiting" title="Added on this phone while offline; not in these figures until it reaches the budget.">
            <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
              <CloudOffIcon size={14} className="text-muted" />+ {waiting.count} waiting to sync
            </span>
            {waiting.total !== null && waiting.total !== 0 ? (
              <span className="inline-flex items-center gap-1.5 whitespace-nowrap sm:pl-5">
                <span aria-hidden="true" className="text-muted sm:hidden">·</span><Money cents={waiting.total} currency={currency} kind="flow" />
              </span>
            ) : null}
          </dd>
        ) : null}
      </div>
      <div className={`${minor} ${card}`}>
        <dt className="text-caption font-semibold text-ink-2">Cleared</dt>
        <dd><Money cents={cleared} currency={currency} kind="balance" className="text-footnote font-semibold sm:text-headline" /></dd>
      </div>
      <div className={`${minor} ${card}`}>
        <dt className="text-caption font-semibold text-ink-2">Uncleared</dt>
        <dd><Money cents={balance - cleared} currency={currency} kind="flow" className="text-footnote font-semibold sm:text-headline" /></dd>
      </div>
    </dl>
  )
}

export interface ListProps {
  rows: ListRow[]
  disabled: boolean
  onEdit: (row: RegisterRow) => void
  onToggle: (row: RegisterRow) => void
  fx: (row: RegisterRow) => ReactNode
  /** rows of several accounts: each names its own */
  showAccount?: boolean
  /** the table's inline category cell: sets a plain row's category */
  onCategory?: (row: RegisterRow, categoryId: string | null) => void
  /** opens the split sheet of a row (the cell's "Split…", or a split's "Split (n)") */
  onSplit?: (row: RegisterRow) => void
  categories?: Category[]
  groups?: CategoryGroup[]
  /** selecting rows: each row carries a tick, and a click ticks it instead of opening the editor */
  selection?: RowSelection
  /** opens the sheet of an add kept on the phone */
  onQueued?: (row: ListRow) => void
}

/** A plain row of an on-budget account: its category is set in place. */
const inlineCategory = (row: RegisterRow) => row.on_budget && !row.is_split && row.transfer_id === null
/** A split's lines for its cell's tooltip; unsigned, as the table's Outflow and Inflow columns (a split's lines all go the row's way). */
const splitTitle = (row: RegisterRow) => row.lines?.map((l) => {
  const what = l.category_name ?? (l.transfer_id ? `Transfer: ${l.transfer_account_name ?? 'another account'}` : 'Uncategorised')
  return `${what} ${formatCents(Math.abs(l.amount), row.account_currency)}`
}).join(', ')

/** The phone: rows under their day. */
export function DayList({ rows, disabled, onEdit, onToggle, fx, showAccount = false, selection, onQueued }: ListProps) {
  const days = useMemo(() => {
    const out: { date: string; rows: ListRow[] }[] = []
    for (const r of rows) {
      const last = out[out.length - 1]
      if (last && last.date === r.date) last.rows.push(r)
      else out.push({ date: r.date, rows: [r] })
    }
    return out
  }, [rows])
  return (
    <div className="space-y-4">
      {days.map((d) => (
        <section key={d.date} aria-label={dayLabel(d.date)}>
          <h2 className="mb-1.5 px-1 text-footnote font-semibold text-ink-2">{dayLabel(d.date)}</h2>
          <ul className="divide-y divide-line overflow-hidden rounded-card bg-surface shadow-card">
            {d.rows.map((row) => {
              const ticked = selection?.ids.has(row.id) ?? false
              const queued = row.queued
              const body = (
                <>
                  <span className="flex items-baseline justify-between gap-3">
                    <span className="truncate text-body font-medium">{payeeOf(row)}</span>
                    <Money cents={row.amount} currency={row.account_currency} kind="flow" className="shrink-0 text-body font-semibold" />
                  </span>
                  <span className="flex items-center justify-between gap-3 text-footnote text-ink-2">
                    <span className="truncate" data-testid={`subtitle-${row.id}`}>
                      {[showAccount ? row.account_name : null, describe(row), row.memo].filter(Boolean).join(' · ')}
                    </span>
                    <RowBadges row={row} />
                  </span>
                  {queued ? null : fx(row)}
                </>
              )
              if (queued) {
                // kept on the phone: its sheet, never a tick or the cleared toggle (the slots keep the columns)
                return (
                  <li key={row.id} data-testid={`row-${row.id}`}
                      className={`flex items-center gap-2 py-2 ${selection ? 'min-h-[3.75rem] pr-4 pl-3' : 'pr-2 pl-4'}`}>
                    {selection ? (
                      <span className="flex min-w-0 flex-1 items-center gap-3 py-0.5 opacity-60">
                        <span aria-hidden="true" className="size-[22px] shrink-0" />
                        <span className="block min-w-0 flex-1">{body}</span>
                      </span>
                    ) : (
                      <button type="button" className="min-w-0 flex-1 py-0.5 text-left" onClick={() => onQueued?.(row)} aria-label={editLabel(row)}>
                        {body}
                      </button>
                    )}
                    {selection ? null : <span aria-hidden="true" className="size-11 shrink-0" />}
                  </li>
                )
              }
              return (
                <li key={row.id} data-testid={`row-${row.id}`}
                    className={`flex items-center gap-2 py-2 transition-colors ${selection ? 'min-h-[3.75rem] pr-4 pl-3' : 'pr-2 pl-4'} ${ticked ? 'bg-accent-soft/60' : ''}`}>
                  {selection ? (
                    <button type="button" role="checkbox" aria-checked={ticked} aria-label={selectLabel(row)}
                            onClick={() => selection.toggle(row)} className="flex min-w-0 flex-1 items-center gap-3 py-0.5 text-left">
                      <RoundTick on={ticked} />
                      <span className="block min-w-0 flex-1">{body}</span>
                    </button>
                  ) : (
                    <button type="button" className="min-w-0 flex-1 py-0.5 text-left" onClick={() => onEdit(row)} aria-label={editLabel(row)}>
                      {body}
                    </button>
                  )}
                  {/* while selecting, the only circles are the ticks */}
                  {selection ? null : <ClearedButton row={row} disabled={disabled} onToggle={() => onToggle(row)} />}
                </li>
              )
            })}
          </ul>
        </section>
      ))}
    </div>
  )
}

/** Tablet and desktop: one dense table, driven by the keyboard. */
export function RegisterTable({ rows, disabled, onEdit, onToggle, fx, showAccount = false, onCategory, onSplit, categories = [],
  groups = [], selection, onQueued }: ListProps) {
  const [selected, setSelected] = useState<string | null>(null)
  const refs = useRef(new Map<string, HTMLTableRowElement>())
  const index = rows.findIndex((r) => r.id === selected)
  useEffect(() => {
    if (selected) refs.current.get(selected)?.focus()
  }, [selected])
  const go = (i: number) => {
    const r = rows[Math.max(0, Math.min(rows.length - 1, i))]
    if (r) setSelected(r.id)
  }
  const onKey = (e: KeyboardEvent<HTMLTableRowElement>, row: ListRow) => {
    if (e.target !== e.currentTarget) return
    const i = rows.indexOf(row)
    if (row.queued && (e.key === 'Enter' || e.key === ' ' || e.key.toLowerCase() === 'x' || e.key.toLowerCase() === 'c')) {
      e.preventDefault()
      if (e.key === 'Enter') onQueued?.(row)
      return
    }
    switch (e.key) {
      case 'ArrowDown': case 'j': e.preventDefault(); go(i + 1); break
      case 'ArrowUp': case 'k': e.preventDefault(); go(i - 1); break
      case 'Home': e.preventDefault(); go(0); break
      case 'End': e.preventDefault(); go(rows.length - 1); break
      case 'Enter': e.preventDefault(); onEdit(row); break
      case ' ': case 'x': case 'X':
        if (selection) { e.preventDefault(); selection.toggle(row, e.shiftKey) }
        break
      case 'c': case 'C':
        if (!disabled && row.cleared !== 'reconciled') { e.preventDefault(); onToggle(row) }
        break
      case 'Escape': setSelected(null); e.currentTarget.blur(); break
    }
  }
  const onRowClick = (e: MouseEvent<HTMLTableRowElement>, row: ListRow) => {
    setSelected(row.id)
    if (selection && !row.queued) selection.toggle(row, e.shiftKey)
  }
  // a kept add is never ticked: "every row" means every row of the database shown
  const tickable = rows.filter((r) => !r.queued).length
  const ticked = rows.filter((r) => selection?.ids.has(r.id)).length
  const th = 'py-2.5 text-caption font-semibold tracking-wide text-muted uppercase'
  const first = selection ? 'pl-1' : 'pl-4'
  return (
    <div className="overflow-clip rounded-card bg-surface shadow-card">
      <table className="w-full table-fixed border-collapse text-footnote" aria-label="Transactions" aria-describedby="register-keys">
        {/* payee and category share what the fixed columns leave; memo and the account column only from 1280 px */}
        <colgroup>
          {selection ? <col className="w-11" /> : null}
          <col className="w-[5.5rem]" />{showAccount ? <col className="hidden w-32 xl:table-column" /> : null}<col /><col />
          <col className="hidden w-[14%] xl:table-column" />
          <col className="w-28" /><col className="w-28" /><col className="w-14" />
        </colgroup>
        <thead className="sticky top-0 z-10 bg-surface/95 backdrop-blur">
          <tr className="border-b border-line">
            {selection ? (
              <th scope="col" className="py-2 pl-4 text-left">
                <Tick checked={tickable > 0 && ticked === tickable} mixed={ticked > 0 && ticked < tickable}
                      label={ticked === tickable ? 'Untick every row' : 'Tick every row shown'}
                      onClick={() => selection.setAll(ticked < tickable)} />
              </th>
            ) : null}
            <th scope="col" className={`${th} ${first} text-left`}>Date</th>
            {showAccount ? <th scope="col" className={`${th} hidden px-2 text-left xl:table-cell`}>Account</th> : null}
            <th scope="col" className={`${th} px-2 text-left`}>Payee</th>
            <th scope="col" className={`${th} px-2 text-left`}>Category</th>
            <th scope="col" className={`${th} hidden px-2 text-left xl:table-cell`}>Memo</th>
            <th scope="col" className={`${th} px-2 text-right`}>Outflow</th>
            <th scope="col" className={`${th} px-2 text-right`}>Inflow</th>
            <th scope="col" className={`${th} pr-3 text-center`}><span className="sr-only">Cleared</span><CheckIcon size={14} className="inline" /></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => {
            const on = row.id === selected
            const tick = selection?.ids.has(row.id) ?? false
            const queued = row.queued
            const open = () => (queued ? onQueued?.(row) : onEdit(row))
            return (
              <tr key={row.id} ref={(el) => { if (el) refs.current.set(row.id, el); else refs.current.delete(row.id) }}
                  tabIndex={on || (index < 0 && i === 0) ? 0 : -1} aria-selected={on} data-testid={`row-${row.id}`}
                  onClick={(e) => onRowClick(e, row)} onDoubleClick={selection ? undefined : open}
                  onMouseDown={(e) => { if (selection && e.shiftKey) e.preventDefault() }} onKeyDown={(e) => onKey(e, row)}
                  className={`group border-b border-line last:border-b-0 outline-none transition-colors ${rowTone(on, tick, !!selection)}`}>
                {selection ? (
                  <td className="py-2 pl-4">
                    {queued ? null : (
                      <Tick checked={tick} label={selectLabel(row)} tabIndex={-1}
                            onClick={(e) => { e.stopPropagation(); setSelected(row.id); selection.toggle(row, e.shiftKey) }} />
                    )}
                  </td>
                ) : null}
                <td className={`num py-2 ${first} whitespace-nowrap text-ink-2`}>{dayLabel(row.date)}</td>
                {showAccount ? <td className="hidden truncate px-2 py-2 text-ink-2 xl:table-cell">{row.account_name}</td> : null}
                <td className="px-2 py-2">
                  {/* in a narrow column the badges go under the payee, so New stays in sight */}
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                    {selection ? (
                      <span className={`max-w-full min-w-0 truncate text-body font-medium ${tick ? 'text-accent-ink' : 'text-ink'}`}>{payeeOf(row)}</span>
                    ) : (
                      <button type="button" tabIndex={-1} onClick={(e) => { e.stopPropagation(); setSelected(row.id); open() }}
                              aria-label={editLabel(row)}
                              className={`max-w-full min-w-0 truncate text-left text-body font-medium hover:underline ${on ? 'text-accent-ink' : 'text-ink'}`}>
                        {payeeOf(row)}
                      </button>
                    )}
                    <RowBadges row={row} inline />
                  </div>
                  {showAccount ? <span className="block truncate text-footnote text-ink-2 xl:hidden">{row.account_name}</span> : null}
                </td>
                <td className="truncate px-2 py-2 text-ink-2" title={row.is_split ? splitTitle(row) : undefined}>
                  {selection || queued ? (describe(row) || <span className="text-muted">—</span>) : row.is_split && onSplit ? (
                    <button type="button" tabIndex={-1} aria-label={`Edit the split of ${payeeOf(row)} on ${row.date}`}
                            onClick={(e) => { e.stopPropagation(); setSelected(row.id); onSplit(row) }}
                            className="max-w-full truncate text-left hover:text-ink hover:underline">
                      {describe(row)}
                    </button>
                  ) : inlineCategory(row) && onCategory ? (
                    <CategoryCell row={row} categories={categories} groups={groups} disabled={disabled}
                                  onChange={(id) => { onCategory(row, id); setSelected(row.id) }}
                                  onDone={() => { setSelected(row.id); refs.current.get(row.id)?.focus({ preventScroll: true }) }}
                                  onSplit={onSplit && row.kind === 'normal' ? () => { setSelected(row.id); onSplit(row) } : undefined} />
                  ) : describe(row) || <span className="text-muted">—</span>}
                </td>
                <td className="hidden truncate px-2 py-2 text-ink-2 xl:table-cell">{row.memo}</td>
                <td className="px-2 py-2 text-right">
                  {row.amount < 0 ? <Money cents={-row.amount} currency={row.account_currency} className="text-body" /> : null}
                  {row.amount < 0 && !queued ? fx(row) : null}
                </td>
                <td className="px-2 py-2 text-right">
                  {row.amount >= 0 ? <Money cents={row.amount} currency={row.account_currency} kind={row.amount > 0 ? 'signed' : 'plain'} className="text-body" /> : null}
                  {row.amount >= 0 && !queued ? fx(row) : null}
                </td>
                <td className="py-1 pr-3 text-center">
                  {queued ? null : <ClearedButton row={row} disabled={disabled} onToggle={() => onToggle(row)} compact />}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
      <p id="register-keys" className="border-t border-line px-4 py-2 text-caption text-ink-2">
        {selection
          ? 'Click a row or press Space to tick it; Shift-click ticks every row up to it. ↑ ↓ move, Enter edits.'
          : 'Click a row to select it. ↑ ↓ move, Enter edits, C clears or unclears, Esc lets go.'}
      </p>
    </div>
  )
}

const selectLabel = (row: RegisterRow) => `Select ${row.payee_name ?? 'transaction'} on ${row.date}`

/** The table's category cell: the category as text, a chevron on hover; a click opens the
 *  category popover under it (pickers.tsx). Choosing gives focus back to the row. */
function CategoryCell({ row, categories, groups, disabled, onChange, onSplit, onDone }: {
  row: RegisterRow
  categories: Category[]
  groups: CategoryGroup[]
  disabled: boolean
  onChange: (id: string | null) => void
  onSplit?: () => void
  /** the popover closed by a choice or Escape: the row takes focus again */
  onDone: () => void
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLButtonElement>(null)
  const listId = `${useId()}-list`
  const source = { categories, groups, pinned: categoryPinned(categories, { split: onSplit !== undefined }) }
  return (
    <>
      <button ref={ref} type="button" role="combobox" aria-haspopup="listbox" aria-expanded={open} aria-controls={listId}
              aria-label={`Category for ${payeeOf(row)} on ${row.date}`} tabIndex={-1} disabled={disabled} data-value={row.category_id ?? ''}
              onClick={(e) => { e.stopPropagation(); setOpen((o) => !o) }} onDoubleClick={(e) => e.stopPropagation()}
              className={`group/cat -mx-1.5 flex w-[calc(100%+0.75rem)] min-w-0 items-center gap-1 rounded-[6px] px-1.5 py-0.5 text-left transition-colors hover:bg-sunken disabled:cursor-default ${open
                ? 'bg-sunken ring-2 ring-accent/30' : ''}`}>
        <span className={`min-w-0 flex-1 truncate ${row.category_id === null ? 'text-muted' : ''}`}>{describe(row)}</span>
        <ChevronDown size={14} aria-hidden="true"
                     className={`shrink-0 text-muted transition-opacity ${open ? 'opacity-100' : 'opacity-0 group-hover/cat:opacity-100'}`} />
      </button>
      {open ? (
        <PickerPopup anchorRef={ref} listId={listId} title={`Category for ${payeeOf(row)}`} source={source} value={row.category_id}
                     returnFocus={onDone} onClose={() => setOpen(false)}
                     onPick={(v) => {
                       setOpen(false)
                       if (v === SPLIT_VALUE) onSplit?.()
                       else if (v !== row.category_id) onChange(v)
                     }} />
      ) : null}
    </>
  )
}

/**
 * A table row's background: the accent for the row she is on; while selecting, the accent is the
 * ticks' alone and the row she is on (the keyboard's place) only greys, so it never reads as ticked.
 */
function rowTone(on: boolean, tick: boolean, selecting: boolean): string {
  if (!selecting) return `focus-visible:bg-accent-soft ${on ? 'bg-accent-soft' : 'hover:bg-sunken/70'}`
  return `cursor-default ${tick ? 'bg-accent-soft' : on ? 'bg-sunken/70 focus-visible:bg-sunken' : 'hover:bg-sunken/70 focus-visible:bg-sunken'}`
}

/** A checkbox in the table: a rounded square that takes the accent when ticked, a dash when some are. */
function Tick({ checked, mixed = false, label, onClick, tabIndex }: {
  checked: boolean; mixed?: boolean; label: string; onClick: (e: MouseEvent<HTMLInputElement>) => void; tabIndex?: number
}) {
  return (
    <span className="relative inline-grid size-5 place-items-center align-middle">
      <input type="checkbox" checked={checked} readOnly aria-label={label} tabIndex={tabIndex} onClick={onClick}
             ref={(el) => { if (el) el.indeterminate = mixed }}
             className="peer size-[18px] cursor-pointer appearance-none rounded-[5px] border-[1.5px] border-line-strong bg-surface transition-colors hover:border-accent checked:border-accent checked:bg-accent indeterminate:border-accent indeterminate:bg-accent" />
      <CheckIcon size={13} strokeWidth={3} className="pointer-events-none absolute text-on-accent opacity-0 peer-checked:opacity-100" />
      <span aria-hidden="true" className="pointer-events-none absolute h-[2px] w-2 rounded-full bg-on-accent opacity-0 peer-indeterminate:opacity-100" />
    </span>
  )
}

/** The phone's tick: a circle that fills with the accent (the row itself is the checkbox). */
function RoundTick({ on }: { on: boolean }) {
  return (
    <span aria-hidden="true"
          className={`grid size-[22px] shrink-0 place-items-center rounded-full border-[1.5px] transition-colors ${on
            ? 'border-accent bg-accent text-on-accent' : 'border-line-strong text-transparent'}`}>
      <CheckIcon size={14} strokeWidth={2.8} />
    </span>
  )
}

/** What the badge of an add kept on the phone says, by its state. */
export const QUEUED_WORDS: Record<QueuedMark['state'], string> = {
  waiting: 'Waiting to sync', attention: 'Needs attention', sending: 'Sending…',
}
const QUEUED_TITLES: Record<QueuedMark['state'], string> = {
  waiting: 'Saved on this phone, not in the budget yet: it is sent when the phone is back online. Until then the budget does not count it.',
  attention: 'The budget did not take this one. Open it to change it and send it again, or to discard it.',
  sending: 'Saved on this phone; being sent to the budget now.',
}

/** The badge of an add kept on the phone: grey with the cloud for waiting, red for a refusal. */
export function QueuedBadge({ state, className = '' }: { state: QueuedMark['state']; className?: string }) {
  const Icon = state === 'attention' ? AlertIcon : state === 'sending' ? RefreshIcon : CloudOffIcon
  return (
    <Badge tone={state === 'attention' ? 'negative' : 'neutral'} title={QUEUED_TITLES[state]} className={`shrink-0 ${className}`}
           data-testid="queued-badge">
      <Icon size={12} strokeWidth={2.1} className={state === 'sending' ? 'animate-spin' : ''} />
      {QUEUED_WORDS[state]}
    </Badge>
  )
}

/** Pending at the bank, and not approved yet; or kept on the phone. */
function RowBadges({ row, inline = false }: { row: ListRow; inline?: boolean }) {
  if (row.queued) {
    return (
      <span className={inline ? 'inline-flex shrink-0 gap-1' : 'flex shrink-0 gap-1'}><QueuedBadge state={row.queued.state} /></span>
    )
  }
  const pending = row.bank_status === 'pending'
  if (!pending && row.approved) return null
  const cls = 'shrink-0'
  return (
    <span className={inline ? 'inline-flex shrink-0 gap-1' : 'flex shrink-0 gap-1'}>
      {pending ? <Badge tone="caution" className={cls}>Pending</Badge> : null}
      {!row.approved ? <Badge tone="accent" className={cls}>New</Badge> : null}
    </span>
  )
}

function ClearedButton({ row, onToggle, disabled, compact = false }: {
  row: RegisterRow; onToggle: () => void; disabled: boolean; compact?: boolean
}) {
  const size = compact ? 'size-8' : 'size-11'
  if (row.cleared === 'reconciled') {
    return (
      <span className={`inline-grid ${size} place-items-center`} title="Reconciled" aria-label="Reconciled" role="img">
        <span className="grid size-6 place-items-center rounded-full bg-positive text-on-accent"><CheckIcon size={14} strokeWidth={2.6} /></span>
      </span>
    )
  }
  const on = row.cleared === 'cleared'
  return (
    <button type="button" onClick={(e) => { e.stopPropagation(); onToggle() }} disabled={disabled} aria-pressed={on} tabIndex={compact ? -1 : 0}
            aria-label={on ? 'Cleared; mark as not cleared' : 'Not cleared; mark as cleared'}
            title={on ? 'Cleared' : 'Not cleared'}
            className={`inline-grid ${size} shrink-0 place-items-center rounded-full disabled:opacity-45`}>
      <span className={`grid size-6 place-items-center rounded-full border-[1.5px] transition-colors ${on
        ? 'border-positive bg-positive-soft text-positive' : 'border-line-strong text-transparent hover:border-positive'}`}>
        <CheckIcon size={14} strokeWidth={2.6} />
      </span>
    </button>
  )
}
