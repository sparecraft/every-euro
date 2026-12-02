// Split a row across categories, or partly to another account (rules §6). The lines go to
// save_split() as one list; kept lines carry their id, so a transfer line keeps its partner.
// A split's date is edited here too: save_split moves it with its lines (and reallocates them
// in a foreign-currency account), which update_transaction cannot.
// The line editing (SplitLines, with linesError and lineInputs) edits a draft that needs no row
// id, so the add-transaction form splits a new row with it before the row exists; SplitEditor
// is the sheet for a saved row (the register, the desktop's inline category cell, the review
// list), which takes any row with an id, date, amount, account, category and split flag.
// A saved transfer line that the lines drop, give a category instead or move to another account
// ends its transfer (rules §6): the sheet says before saving that its other side goes too unless
// the bank sent it, and afterwards which other sides went and which stay.
import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { useDb } from '../api/db'
import { fetchSplit, registerKeys, saveSplit, type EndedSide, type SplitLineInput } from '../api/register'
import type { AccountBalance, Category, CategoryGroup, RegisterRow } from '../api/types'
import { PlusIcon, TransferIcon, TrashIcon } from '../components/icons'
import { Button, ErrorText, Field, IconButton, inputClass, Loading, Money, Sheet, useNotice } from '../components/ui'
import type { IsoDate } from '../lib/dates'
import { messageOf } from '../lib/errors'
import { centsToInput, parseAmount } from '../lib/money'
import { AccountSelect, CategoryPicker } from './pickers'
import { useBudgetWrite } from './useRegister'

/** One line as typed: the amount as text, without its direction (the row's). */
export interface DraftLine {
  key: string
  /** a saved line's id: save_split keeps it (and a transfer line's partner) */
  id?: string
  text: string
  categoryId: string | null
  transferAccountId: string
  memo: string
  /** the line's transfer account picker is shown (it always is once one is chosen) */
  transferOpen?: boolean
}

let nextKey = 0
export const blankLine = (patch: Partial<DraftLine> = {}): DraftLine =>
  ({ key: `n${nextKey++}`, text: '', categoryId: null, transferAccountId: '', memo: '', ...patch })

/** A row not split yet: its whole amount on the first line with its category, and an empty second line. */
export function firstLines(abs: number | null, categoryId: string | null): DraftLine[] {
  return [blankLine({ text: abs ? centsToInput(abs) : '', categoryId }), blankLine()]
}

/** What the lines leave of a row's signed total, in cents (0 when they add up). */
export function leftToSplit(lines: DraftLine[], total: number, sign: 1 | -1): number {
  return total - lines.reduce((s, l) => s + (parseAmount(l.text) ?? 0), 0) * sign
}

/** Why the lines cannot be saved for a row of `total` cents, or null. */
export function linesError(lines: DraftLine[], total: number, sign: 1 | -1): string | null {
  if (lines.some((l) => { const a = parseAmount(l.text); return a === null || a <= 0 })) {
    return 'Every line needs an amount above zero, in the same direction as the row.'
  }
  if (lines.length < 2) return 'A split has at least two lines.'
  if (leftToSplit(lines, total, sign) !== 0) return 'The lines must add up to the whole amount.'
  return null
}

/** The lines as save_split takes them. A line to another on-budget account from an on-budget one
 *  has no category, and nothing in an off-budget account does. */
export function lineInputs(lines: DraftLine[], sign: 1 | -1, accounts: AccountBalance[], accountId: string): SplitLineInput[] {
  const self = accounts.find((a) => a.account_id === accountId)
  return lines.map((l) => {
    const partner = accounts.find((a) => a.account_id === l.transferAccountId)
    const onBudgetPair = partner?.on_budget && self?.on_budget
    return {
      ...(l.id ? { id: l.id } : {}),
      amount: (parseAmount(l.text) ?? 0) * sign,
      category_id: onBudgetPair || !self?.on_budget ? null : l.categoryId,
      transfer_account_id: l.transferAccountId || null,
      memo: l.memo.trim() || null,
    }
  })
}

/** The lines of a split being edited: the total and what is left to split, then one compact card
 *  per line (category and amount, then memo; the transfer account behind a button, as it is
 *  rare, except in an off-budget account where it is all a line can have), and "Add line". */
export function SplitLines({ lines, onChange, total, sign, accountId, accounts, categories, groups, currency, disabled = false }: {
  lines: DraftLine[]
  onChange: (lines: DraftLine[]) => void
  /** the row's signed amount in cents */
  total: number
  sign: 1 | -1
  accountId: string
  accounts: AccountBalance[]
  categories: Category[]
  groups: CategoryGroup[]
  /** the account's currency */
  currency?: string
  disabled?: boolean
}) {
  const remaining = leftToSplit(lines, total, sign)
  const update = (key: string, patch: Partial<DraftLine>) => onChange(lines.map((l) => (l.key === key ? { ...l, ...patch } : l)))
  const self = accounts.find((a) => a.account_id === accountId)
  return (
    <div>
      <dl className="mb-3 grid grid-cols-2 gap-2">
        <div className="rounded-control bg-sunken px-3 py-2.5"><dt className="text-caption font-medium text-ink-2">Total</dt>
          <dd><Money cents={total} currency={currency} kind="flow" className="text-body font-semibold" /></dd></div>
        <div className={`rounded-control px-3 py-2.5 ${remaining === 0 ? 'bg-positive-soft' : 'bg-negative-soft'}`}>
          <dt className="text-caption font-medium text-ink-2">Left to split</dt>
          <dd data-testid="left-to-split"><Money cents={remaining} currency={currency}
                     className={`text-body font-semibold ${remaining === 0 ? 'text-positive' : 'text-negative'}`} /></dd></div>
      </dl>
      <div className="space-y-2.5">
        {lines.map((l, i) => {
          const n = i + 1
          const transferPicker = (
            <AccountSelect accounts={accounts} exclude={accountId} value={l.transferAccountId} label={`Line ${n} transfer to`}
                           emptyLabel="No transfer" disabled={disabled} className="min-w-0 flex-1"
                           onChange={(transferAccountId) => update(l.key, { transferAccountId })} />
          )
          const showTransfer = self?.on_budget && (l.transferOpen || l.transferAccountId !== '')
          return (
            <div key={l.key} className="space-y-2 rounded-card border border-line bg-surface p-2.5" aria-label={`Line ${n}`} role="group">
              <div className="flex items-center gap-2">
                {self?.on_budget ? (
                  <CategoryPicker categories={categories} groups={groups} value={l.categoryId} label={`Line ${n} category`}
                                  disabled={disabled} className="min-w-0 flex-1" onChange={(categoryId) => update(l.key, { categoryId })} />
                ) : transferPicker}
                <span className="w-28 shrink-0">
                  <input className={`${inputClass} num text-right font-semibold`} inputMode="decimal" placeholder="0.00"
                         value={l.text} aria-label={`Line ${n} amount`} disabled={disabled}
                         onChange={(e) => update(l.key, { text: e.target.value })} />
                </span>
              </div>
              <div className="flex items-center gap-1">
                <input className={`${inputClass} min-w-0 flex-1`} placeholder="Memo" value={l.memo} aria-label={`Line ${n} memo`}
                       disabled={disabled} onChange={(e) => update(l.key, { memo: e.target.value })} />
                {self?.on_budget && !showTransfer ? (
                  <IconButton label={`Line ${n}: move it to another account`} icon={<TransferIcon size={18} />} disabled={disabled}
                              className="text-ink-2" onClick={() => update(l.key, { transferOpen: true })} />
                ) : null}
                {lines.length > 2 ? (
                  <IconButton label={`Remove line ${n}`} icon={<TrashIcon size={18} />} className="text-negative" disabled={disabled}
                              onClick={() => onChange(lines.filter((x) => x.key !== l.key))} />
                ) : null}
              </div>
              {showTransfer ? <div className="flex">{transferPicker}</div> : null}
            </div>
          )
        })}
      </div>
      <Button variant="tinted" icon={<PlusIcon size={18} />} className="mt-3 w-full" disabled={disabled}
              onClick={() => onChange([...lines, blankLine()])}>Add line</Button>
      <p className="mt-2 text-caption text-ink-2">
        {self?.on_budget
          ? 'The transfer button moves a line to another account; between two on-budget accounts that line has no category.'
          : 'A line with an account moves that part to it.'}
      </p>
    </div>
  )
}

const listOf = (items: string[]) => new Intl.ListFormat('en-IE', { type: 'conjunction' }).format(items)

/** The accounts of the saved transfer lines that `lines` drops, gives a category instead or moves
 *  to another account, by name, once per line: the transfers saving them ends (rules §6). */
export function endingTransfers(saved: { id: string; transfer_account_id: string | null }[], lines: DraftLine[],
                                accounts: AccountBalance[]): string[] {
  return saved
    .filter((s) => s.transfer_account_id !== null && lines.find((l) => l.id === s.id)?.transferAccountId !== s.transfer_account_id)
    .map((s) => accounts.find((a) => a.account_id === s.transfer_account_id)?.account_name ?? 'another account')
}

/** Before saving, as the edit form says it: "<doing> the transfer to Cash. Its other side goes too,
 *  unless the bank sent it." Several lines to one account name it once. */
export function endingNote(names: string[], sign: 1 | -1, doing: string): string | null {
  if (names.length === 0) return null
  const one = names.length === 1
  return `${doing} the transfer${one ? '' : 's'} ${sign < 0 ? 'to' : 'from'} ${listOf([...new Set(names)])}. `
    + `${one ? 'Its other side goes' : 'Their other sides go'} too, unless the bank sent ${one ? 'it' : 'them'}.`
}

/** After saving: which other sides went and which stay, by account, or null when no transfer ended. */
export function endedNotice(ended: EndedSide[], undone: boolean): string | null {
  if (ended.length === 0) return null
  const groups = new Map<string, { name: string; deleted: boolean; n: number }>()
  for (const e of ended) {
    const key = `${e.partner_deleted}:${e.account_id}`
    const g = groups.get(key) ?? { name: e.account_name, deleted: e.partner_deleted, n: 0 }
    groups.set(key, { ...g, n: g.n + 1 })
  }
  const parts = [...groups.values()].map(({ name, deleted, n }) => (deleted
    ? (n === 1 ? `the other side in ${name} was removed` : `${n} other sides in ${name} were removed`)
    : (n === 1 ? `the ${name} row stays as a row of its own` : `${n} ${name} rows stay as rows of their own`)))
  return `${undone ? 'Split undone' : 'Split saved'}; ${listOf(parts)}.`
}

/** What the split sheet needs of a saved row; a register row is one. */
export type SplitTarget = Pick<RegisterRow, 'id' | 'date' | 'amount' | 'account_id' | 'category_id' | 'is_split'>
  & { account_currency?: string }

export function SplitEditor({ budgetId, row, accounts, categories, groups, today, onClose }: {
  budgetId: string
  row: SplitTarget
  accounts: AccountBalance[]
  categories: Category[]
  groups: CategoryGroup[]
  today: IsoDate
  onClose: () => void
}) {
  const db = useDb()
  const { notify } = useNotice()
  const detail = useQuery({ queryKey: registerKeys.split(budgetId, row.id), queryFn: () => fetchSplit(db, row.id) })
  const [lines, setLines] = useState<DraftLine[] | null>(null)
  const [date, setDate] = useState<IsoDate>(row.date)
  const [error, setError] = useState<string | null>(null)
  const save = useBudgetWrite(budgetId, (d, s: { lines: SplitLineInput[]; date: IsoDate | null }) =>
    saveSplit(d, row.id, s.lines, s.date))
  const sign = row.amount < 0 ? -1 : 1

  useEffect(() => {
    if (lines !== null || !detail.data) return
    const existing = detail.data.lines.map((l): DraftLine => ({
      key: l.id, id: l.id, text: centsToInput(Math.abs(l.amount)), categoryId: l.category_id,
      transferAccountId: l.transfer_account_id ?? '', memo: l.memo ?? '',
    }))
    setLines(existing.length > 0 ? existing : firstLines(Math.abs(row.amount), row.category_id))
  }, [detail.data, lines, row.amount, row.category_id])

  if (!lines) {
    return (
      <Sheet title="Split" onClose={onClose}>
        {detail.error ? <ErrorText error={`The lines did not load: ${messageOf(detail.error)}`} /> : <Loading rows={4} />}
      </Sheet>
    )
  }

  const saved = detail.data?.lines ?? []
  const ending = endingNote(endingTransfers(saved, lines, accounts), sign, 'Saving undoes')
  const undoing = endingNote(endingTransfers(saved, [], accounts), sign, 'This also undoes')
  const done = (undone: boolean) => (ended: EndedSide[]) => {
    const notice = endedNotice(ended, undone)
    if (notice) notify(notice, 'success')
    onClose()
  }

  function submit() {
    const problem = linesError(lines!, row.amount, sign)
    if (problem) return setError(problem)
    if (!date) return setError('Choose a date.')
    setError(null)
    save.mutate({ date: date === row.date ? null : date, lines: lineInputs(lines!, sign, accounts, row.account_id) },
      { onSuccess: done(false) })
  }

  return (
    <Sheet title="Split" onClose={onClose}>
      <div className="mb-4">
        <Field label="Date">
          <input type="date" className={inputClass} value={date} max={today} aria-label="Split date"
                 onChange={(e) => setDate(e.target.value)} />
        </Field>
      </div>
      <SplitLines lines={lines} onChange={setLines} total={row.amount} sign={sign} accountId={row.account_id} accounts={accounts}
                  categories={categories} groups={groups} currency={row.account_currency} />
      <ErrorText error={error} />
      <div className="mt-4 space-y-2">
        {ending ? <p className="text-caption text-ink-2" data-testid="split-ending">{ending}</p> : null}
        <Button variant="primary" size="lg" className="w-full" disabled={save.isPending} onClick={submit}>
          {save.isPending ? 'Saving…' : 'Save split'}
        </Button>
        {row.is_split ? (
          <>
            <Button variant="ghost" className="w-full text-negative hover:text-negative" disabled={save.isPending}
                    onClick={() => save.mutate({ lines: [], date: null }, { onSuccess: done(true) })}>Undo the split</Button>
            {undoing ? <p className="text-center text-caption text-ink-2">{undoing}</p> : null}
          </>
        ) : null}
      </div>
    </Sheet>
  )
}
