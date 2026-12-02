// The edit form's payee field (docs/bank-sync.md §7 "Transfers in the payee field"), as YNAB's: a
// text field for the payee with a list under it (payeeModel.ts) of "Payments and Transfers", one
// "Transfer to/from <account>" per other open account, and the saved payees that match what is
// typed. Choosing a transfer turns the field into that transfer (a button showing it, which opens
// the list again); typing or choosing a payee makes the row an ordinary one again. The row's own
// payee stays underneath a transfer (the bank's text and payee identity, bank-sync.md §5).
//   tablet, desktop  the list is a popover under the field (pickers.tsx's placing)
//   phone            the list opens in the form, under the field, so the keyboard never covers it
// The list shows everything when it opens (the payee already there selected, so typing replaces
// it) and narrows once she types. ↑ ↓ move through it, Enter chooses, Escape closes it; a tap or
// click chooses.
// After a choice the focus stays on the field (the input, or the transfer button it becomes), so
// the sheet's Escape and Tab keep working; on the phone the field lets go, closing the keyboard.
// Without `transfers` (an add kept on the phone offline, bank-sync.md §7) only payees are listed.
// TransferMatch, under the field once a transfer to another account is chosen for a saved row,
// says which row there becomes its other side: the rows transfer_partners() finds for the amount
// and date the form has (across currencies, fx_transfer_candidates()' for the saved row), the
// closest chosen, or "Create the other side".
import { useQuery } from '@tanstack/react-query'
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useDb } from '../api/db'
import { fetchTransferPartners, registerKeys, type TransferPartner } from '../api/register'
import { fetchFxCandidates, reviewKeys } from '../api/review'
import type { AccountBalance, Payee, RegisterRow } from '../api/types'
import { ChevronDown, TransferIcon } from '../components/icons'
import { Badge, ErrorText, inputClass, Money, Skeleton } from '../components/ui'
import { dayLabel, type IsoDate } from '../lib/dates'
import { messageOf } from '../lib/errors'
import { useBreakpoint } from '../lib/media'
import { payeeOptions, transferLabel, type PayeeOption } from './payeeModel'
import { useAnchored } from './pickers'

export interface PayeeValue {
  /** the payee's name (kept underneath a transfer) */
  payee: string
  /** the other account of a transfer; null: an ordinary payee */
  transferTo: string | null
}

export function PayeeField({ value, onChange, payees, accounts, ownAccountId, outflow, disabled = false, transfers = true }: {
  value: PayeeValue
  onChange: (v: PayeeValue) => void
  payees: Payee[]
  accounts: AccountBalance[]
  /** the row's account: it is not a transfer option */
  ownAccountId: string
  outflow: boolean
  disabled?: boolean
  /** false: "Payments and Transfers" is left out */
  transfers?: boolean
}) {
  const [open, setOpen] = useState(false)
  // a transfer shown as a button; true while its list is open to change it
  const [editing, setEditing] = useState(false)
  const [active, setActive] = useState<string | null>(null)
  // typed since the list opened: until then it lists everything
  const [typed, setTyped] = useState(false)
  const wrap = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  // a transfer was chosen from the keyboard or with a pointer on a wide screen: its button takes the focus
  const [focusButton, setFocusButton] = useState(false)
  const listId = `${useId()}-payees`
  const phone = useBreakpoint() === 'phone'
  const other = value.transferTo ? accounts.find((a) => a.account_id === value.transferTo) : undefined
  const typing = value.transferTo === null
  const query = typing && typed ? value.payee : ''
  const all = payeeOptions({ accounts, payees, ownAccountId, outflow, query })
  const list = transfers ? all : { ...all, transfers: [] }
  const options = [...list.transfers, ...list.payees]
  const exact = payees.some((p) => p.name.toLowerCase() === query.trim().toLowerCase())

  useEffect(() => {
    if (editing) input.current?.focus({ preventScroll: true })
  }, [editing])
  useEffect(() => {
    if (focusButton && value.transferTo && !editing) {
      button.current?.focus({ preventScroll: true })
      setFocusButton(false)
    }
  }, [focusButton, value.transferTo, editing])

  const close = () => {
    setOpen(false)
    setEditing(false)
    setActive(null)
    setTyped(false)
  }
  const choose = (o: PayeeOption) => {
    if (o.kind === 'transfer') onChange({ payee: value.payee, transferTo: o.accountId })
    else onChange({ payee: o.name, transferTo: null })
    close()
    // the input keeps the focus for a payee (the list stays shut until she types or comes back)
    if (phone) input.current?.blur()
    else if (o.kind === 'transfer') setFocusButton(true)
  }
  const move = (step: number) => {
    if (options.length === 0) return
    const i = options.findIndex((o) => o.key === active)
    const next = i < 0 ? (step > 0 ? 0 : options.length - 1) : Math.max(0, Math.min(options.length - 1, i + step))
    setActive(options[next]!.key)
    setOpen(true)
  }
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    switch (e.key) {
      case 'ArrowDown': e.preventDefault(); move(1); break
      case 'ArrowUp': e.preventDefault(); move(-1); break
      case 'Enter': {
        const o = options.find((x) => x.key === active)
        if (open && o) {
          e.preventDefault()
          choose(o)
        }
        break
      }
      case 'Escape':
        if (open) {
          e.preventDefault()
          e.stopPropagation()
          close()
        }
        break
    }
  }

  const panel = (
    <PayeeList listId={listId} transfers={list.transfers} payees={list.payees} more={list.more} active={active}
               typed={typing && query.trim() !== '' && !exact ? query.trim() : null} onChoose={choose}
               onHover={(key) => { if (!phone) setActive(key) }} />
  )
  return (
    <div ref={wrap} className="relative">
      {value.transferTo && !editing ? (
        <button ref={button} type="button" role="combobox" aria-label="Payee" aria-haspopup="listbox" aria-expanded={false} aria-controls={listId}
                disabled={disabled} data-transfer={value.transferTo}
                onClick={() => { setEditing(true); setOpen(true) }}
                className={`${inputClass} flex items-center gap-2 pr-9 text-left`}>
          <TransferIcon size={17} className="shrink-0 text-accent-ink" />
          <span className="min-w-0 flex-1 truncate font-medium">{transferLabel(outflow, other?.account_name ?? 'another account')}</span>
          <ChevronDown size={16} className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-muted" />
        </button>
      ) : (
        <input ref={input} className={inputClass} role="combobox" aria-label="Payee" aria-autocomplete="list" aria-expanded={open}
               aria-controls={listId} aria-activedescendant={open && active ? `${listId}-${active.replace(/[^\w-]/g, '_')}` : undefined}
               autoComplete="off" autoCorrect="off" spellCheck={false} disabled={disabled}
               placeholder={editing ? 'Search, or type a payee' : undefined} value={typing ? value.payee : ''}
               onFocus={(e) => {
                 setOpen(true)
                 e.target.select()
               }}
               onBlur={() => close()}
               onKeyDown={onKeyDown}
               onChange={(e) => {
                 setOpen(true)
                 setActive(null)
                 setTyped(true)
                 // typing over a transfer makes the row an ordinary one, once there is something typed
                 if (value.transferTo === null || e.target.value !== '') onChange({ payee: e.target.value, transferTo: null })
               }} />
      )}
      {open && !disabled ? (phone ? (
        <div className="mt-1.5 overflow-hidden rounded-card bg-surface shadow-float ring-1 ring-line" onMouseDown={(e) => e.preventDefault()}>
          {panel}
        </div>
      ) : <PayeePopover anchor={wrap}>{panel}</PayeePopover>) : null}
    </div>
  )
}

function PayeePopover({ anchor, children }: { anchor: RefObject<HTMLDivElement | null>; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  const place = useAnchored(anchor, box)
  return createPortal(
    <div ref={box} style={place} onMouseDown={(e) => e.preventDefault()} data-picker=""
         className="fixed z-50 flex animate-rise flex-col overflow-hidden rounded-card bg-surface shadow-float dark:ring-1 dark:ring-line-strong">
      {children}
    </div>,
    document.body,
  )
}

function PayeeList({ listId, transfers, payees, more, active, typed, onChoose, onHover }: {
  listId: string
  transfers: PayeeOption[]
  payees: PayeeOption[]
  more: number
  active: string | null
  /** what is typed, when it is not a saved payee: it becomes a new one */
  typed: string | null
  onChoose: (o: PayeeOption) => void
  onHover: (key: string) => void
}) {
  const idOf = (key: string) => `${listId}-${key.replace(/[^\w-]/g, '_')}`
  const option = (o: PayeeOption) => {
    const on = o.key === active
    return (
      <div key={o.key} id={idOf(o.key)} role="option" aria-selected={on} data-value={o.kind === 'transfer' ? `transfer:${o.accountId}` : o.name}
           onMouseMove={() => { if (!on) onHover(o.key) }} onClick={() => onChoose(o)}
           className={`flex min-h-11 cursor-pointer items-center gap-2 rounded-[8px] px-2.5 select-none sm:min-h-9 ${on
             ? 'bg-accent-soft text-accent-ink' : 'text-ink active:bg-sunken'}`}>
        {o.kind === 'transfer' ? <TransferIcon size={16} className={`shrink-0 ${on ? 'text-accent-ink' : 'text-ink-2'}`} /> : null}
        <span className="min-w-0 flex-1 truncate">{o.kind === 'transfer' ? o.label : o.name}</span>
        {o.kind === 'transfer' && o.tracking ? <span className={`shrink-0 text-caption ${on ? 'text-accent-ink/70' : 'text-muted'}`}>tracking</span> : null}
      </div>
    )
  }
  const heading = (text: string) => (
    <div className="sticky top-0 z-[1] bg-surface px-2.5 pt-2.5 pb-1 text-caption font-semibold tracking-wide text-muted uppercase">{text}</div>
  )
  return (
    <div id={listId} role="listbox" aria-label="Payees" className="max-h-72 overflow-y-auto overscroll-contain px-1.5 pb-1.5 text-body">
      {typed ? (
        <p className="px-2.5 pt-2.5 pb-1 text-footnote text-ink-2">“{typed}” becomes a new payee.</p>
      ) : null}
      {transfers.length > 0 ? <div role="group" aria-label="Payments and Transfers">{heading('Payments and Transfers')}{transfers.map(option)}</div> : null}
      {payees.length > 0 ? <div role="group" aria-label="Saved payees">{heading('Saved payees')}{payees.map(option)}</div> : null}
      {more > 0 ? <p className="px-2.5 pt-1.5 pb-1 text-caption text-ink-2">{more} more: type to find them.</p> : null}
      {transfers.length + payees.length === 0 && !typed ? (
        <p className="px-2.5 py-4 text-center text-footnote text-ink-2">No saved payee yet: type one.</p>
      ) : null}
    </div>
  )
}

/** A row the other side could be: transfer_partners()' or fx_transfer_candidates()' (no category, never pending). */
type Partner = Pick<TransferPartner, 'id' | 'date' | 'bank_date' | 'account_id' | 'payee_name' | 'bank_payee_raw' | 'amount'>
  & Partial<Pick<TransferPartner, 'category_name' | 'pending'>>

/** The other side's choice: a row id there, or null to create one. */
export type MatchChoice = string | null

/**
 * Which row in `account` becomes the other side of saved row `row`: the closest of the rows it
 * could be linked with is chosen when they load, unless she picks another or "Create the other
 * side". Across currencies a created side needs what moves there (`otherAmount`).
 */
export function TransferMatch({ budgetId, row, account, outflow, amount, date, value, onChange, otherAmount, onOtherAmount }: {
  budgetId: string
  row: RegisterRow
  account: AccountBalance
  outflow: boolean
  /** the form's amount (cents, signed) and date, when they differ from the saved row's */
  amount: number | null
  date: IsoDate | null
  /** undefined until the rows load and the closest is chosen */
  value: MatchChoice | undefined
  onChange: (v: MatchChoice) => void
  otherAmount: string
  onOtherAmount: (text: string) => void
}) {
  const db = useDb()
  const foreign = account.currency !== row.account_currency
  const same = useQuery({
    queryKey: registerKeys.partners(budgetId, row.id, amount, date), queryFn: () => fetchTransferPartners(db, row.id, amount, date),
    enabled: !foreign,
  })
  const fx = useQuery({
    queryKey: reviewKeys.fxCandidates(budgetId, row.id), queryFn: () => fetchFxCandidates(db, row.id), enabled: foreign,
  })
  const query = foreign ? fx : same
  // fx_transfer_candidates() says nothing of categories or pending rows (it lists booked and typed ones)
  const found: Partner[] = query.data ?? []
  const rows = found.filter((c) => c.account_id === account.account_id)
  const first = rows[0]?.id ?? null
  useEffect(() => {
    if (value === undefined && query.isSuccess) onChange(first)
  }, [value, query.isSuccess, first, onChange])
  // a changed amount or date lists other rows: a choice that is no longer listed goes back to the closest
  useEffect(() => {
    if (query.isSuccess && typeof value === 'string' && !rows.some((c) => c.id === value)) onChange(first)
  }, [query.isSuccess, value, rows, first, onChange])
  const name = `${useId()}-match`

  return (
    <fieldset className="space-y-2" aria-label={`The other side in ${account.account_name}`}>
      <legend className="mb-1.5 block text-footnote font-medium text-ink-2">The other side in {account.account_name}</legend>
      {query.isPending ? (
        <div className="space-y-2" aria-busy="true"><Skeleton className="h-14 w-full rounded-control" /></div>
      ) : query.error ? <ErrorText error={`The rows there did not load: ${messageOf(query.error)}`} /> : null}
      {rows.map((c) => (
        <Choice key={c.id} name={name} checked={value === c.id} onChange={() => onChange(c.id)}
                title={<>{dayLabel(c.bank_date ?? c.date)} · <Money cents={c.amount} currency={foreign ? account.currency : row.account_currency} kind="flow" /></>}
                detail={<>
                  <span className="truncate">{c.payee_name ?? c.bank_payee_raw ?? 'No payee'}</span>
                  {/* a flex item drops a leading space: the no-break space stays */}
                  {c.category_name ? <span className="shrink-0">{' '}· now {c.category_name}</span> : null}
                </>}
                badge={c.pending ? <Badge>Pending</Badge> : null} />
      ))}
      {query.isSuccess ? (
        <Choice name={name} checked={value === null} onChange={() => onChange(null)}
                title={rows.length > 0 ? `None of these: create the other side` : `Create the other side in ${account.account_name}`}
                detail={<span>Typed by hand. If the bank sends it within four days, the bank's row takes its place.</span>} />
      ) : null}
      {query.isSuccess && value === null && foreign ? (
        <label className="block pt-1">
          <span className="mb-1.5 block text-footnote font-medium text-ink-2">{outflow ? 'Arrives' : 'Leaves'} ({account.currency})</span>
          <input className={`${inputClass} num`} inputMode="decimal" placeholder="0.00" value={otherAmount}
                 aria-label={`Amount in ${account.currency}`} onChange={(e) => onOtherAmount(e.target.value)} />
        </label>
      ) : null}
    </fieldset>
  )
}

function Choice({ name, checked, onChange, title, detail, badge }: {
  name: string; checked: boolean; onChange: () => void; title: ReactNode; detail: ReactNode; badge?: ReactNode
}) {
  return (
    <label className={`flex cursor-pointer items-start gap-3 rounded-control border px-3 py-2.5 transition-colors ${checked
      ? 'border-accent bg-accent-soft/50' : 'border-line bg-surface hover:border-line-strong'}`}>
      <input type="radio" name={name} checked={checked} onChange={onChange} className="mt-1 size-4 shrink-0 accent-accent" />
      <span className="block min-w-0 flex-1">
        <span className="flex items-center justify-between gap-2 text-body font-medium">
          <span className="min-w-0 truncate">{title}</span>{badge}
        </span>
        <span className="flex min-w-0 text-caption text-ink-2">{detail}</span>
      </span>
    </label>
  )
}
