// A scheduled transaction's sheet, new or saved (data-model.md §4 "Scheduled transactions"): the add
// form's fields in its order (direction, amount, payee, category, account), or a transfer's (from,
// to, amount, what arrives in another currency, the category of a transfer to or from a tracking
// account), then how it repeats and its next date, and the memo. Saved through save_scheduled with
// the version read. A next date may not be before today: the nightly run enters an occurrence on
// its day, and only a date the person chose. A monthly one keeps the day it aims for while its date
// stays (the 31st, shown on the 30th in November).
// A saved schedule starts with its next occurrence, Enter now and Skip this one, and ends with Pause
// or Resume and Delete; those act on the schedule as saved.
import { useState } from 'react'
import { FREQUENCIES, MONTHLY, saveScheduled, type Frequency, type ScheduleInput, type Scheduled } from '../api/scheduled'
import type { AccountBalance, Category, CategoryGroup, Payee } from '../api/types'
import { ArrowDown, CheckIcon, PauseIcon, PlayIcon, SkipIcon, TrashIcon } from '../components/icons'
import { Badge, Button, ErrorText, Field, inputClass, Segmented, Select, Sheet } from '../components/ui'
import type { IsoDate } from '../lib/dates'
import { centsToInput, parseAmount } from '../lib/money'
import { AccountSelect, CategoryPicker } from '../register/pickers'
import { useScheduleActions } from './actions'
import { addDays, frequencyLabel, repeatHint, whenLabel } from './occurrences'
import { DateTile } from './parts'
import { useScheduledWrite } from './useScheduled'

type Kind = 'transaction' | 'transfer'

export interface ScheduleFormProps {
  budgetId: string
  /** null: a new schedule */
  schedule: Scheduled | null
  accounts: AccountBalance[]
  categories: Category[]
  groups: CategoryGroup[]
  payees: Payee[]
  today: IsoDate
  /** a new schedule's account (the register's, or the one last used) */
  defaultAccountId?: string
  onClose: () => void
}

export function ScheduleForm({ budgetId, schedule: s, accounts, categories, groups, payees, today, defaultAccountId = '',
  onClose }: ScheduleFormProps) {
  const wasTransfer = s?.transfer_account_id != null
  const outOfAccount = (s?.amount ?? -1) < 0
  const [kind, setKind] = useState<Kind>(wasTransfer ? 'transfer' : 'transaction')
  const [accountId, setAccountId] = useState(s && !wasTransfer ? s.account_id : defaultAccountId)
  const [fromId, setFromId] = useState(s && wasTransfer ? (outOfAccount ? s.account_id : s.transfer_account_id!) : defaultAccountId)
  const [toId, setToId] = useState(s && wasTransfer ? (outOfAccount ? s.transfer_account_id! : s.account_id) : '')
  const [inflow, setInflow] = useState(s !== null && !wasTransfer && s.amount > 0)
  const [amountText, setAmountText] = useState(() => {
    if (!s) return ''
    if (!wasTransfer || outOfAccount) return centsToInput(Math.abs(s.amount))
    return centsToInput(s.transfer_amount ?? s.amount)
  })
  const [toAmountText, setToAmountText] = useState(() => {
    if (!s || !wasTransfer) return ''
    return centsToInput(outOfAccount ? s.transfer_amount ?? -s.amount : s.amount)
  })
  const [payee, setPayee] = useState(s?.payee_name ?? '')
  const [categoryId, setCategoryId] = useState<string | null>(s?.category_id ?? null)
  const [frequency, setFrequency] = useState<Frequency>(s?.frequency ?? 'monthly')
  const [date, setDate] = useState<IsoDate>(s?.next_date ?? addDays(today, 1))
  const [memo, setMemo] = useState(s?.memo ?? '')
  const [error, setError] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const save = useScheduledWrite(budgetId, (db, input: ScheduleInput) => saveScheduled(db, input))
  const actions = useScheduleActions(budgetId)

  const transfer = kind === 'transfer'
  const account = accounts.find((a) => a.account_id === accountId)
  const from = accounts.find((a) => a.account_id === fromId)
  const to = accounts.find((a) => a.account_id === toId)
  const crossCurrency = transfer && from && to && from.currency !== to.currency
  const categoryAllowed = transfer ? !!(from && to && from.on_budget !== to.on_budget) : account?.on_budget ?? false
  // a monthly one keeps the day it aims for while its date is unchanged
  const dayOfMonth = MONTHLY.has(frequency)
    ? (s && date === s.next_date && s.day_of_month ? s.day_of_month : Number(date.slice(8, 10))) : null
  const hint = date ? repeatHint(date, frequency, dayOfMonth, today) : null
  const minDate = s && s.next_date < today ? s.next_date : today

  function submit() {
    const abs = parseAmount(amountText)
    if (abs === null || abs <= 0) return setError('Enter an amount above zero; choose outflow or inflow above.')
    if (!date) return setError('Choose the next date.')
    if ((!s || date !== s.next_date) && date < today) return setError('Choose today or a later day: it is entered on that day.')
    let input: Omit<ScheduleInput, 'budgetId' | 'id' | 'version' | 'frequency' | 'nextDate' | 'paused' | 'dayOfMonth' | 'memo'>
    if (transfer) {
      if (!from || !to) return setError('Choose both accounts.')
      const toAmount = crossCurrency ? parseAmount(toAmountText) : null
      if (crossCurrency && (toAmount === null || toAmount <= 0)) return setError(`Enter what arrives in ${to.currency}.`)
      input = {
        accountId: from.account_id, amount: -abs, payee: null, categoryId: categoryAllowed ? categoryId : null,
        transferAccountId: to.account_id, transferAmount: crossCurrency ? toAmount : null,
      }
    } else {
      if (!account) return setError('Choose an account.')
      input = {
        accountId: account.account_id, amount: inflow ? abs : -abs, payee: payee.trim() || null,
        categoryId: categoryAllowed ? categoryId : null, transferAccountId: null, transferAmount: null,
      }
    }
    setError(null)
    save.mutate({
      ...input, budgetId, id: s?.id ?? null, version: s?.version ?? null, frequency, nextDate: date, paused: s?.paused ?? false,
      dayOfMonth, memo: memo.trim() || null,
    }, { onSuccess: onClose })
  }

  return (
    <Sheet title={s ? 'Edit scheduled transaction' : 'New scheduled transaction'} onClose={onClose}>
      <div className="space-y-4">
        {s ? (
          <section aria-label="Next occurrence">
            <div className="flex items-center gap-3 rounded-card bg-sunken p-4">
              <DateTile date={s.next_date} muted={s.paused} />
              <div className="min-w-0 flex-1">
                <p className="flex items-center gap-2 text-body font-semibold">
                  Next: {whenLabel(s.next_date, today)}{s.paused ? <Badge className="bg-surface!">Paused</Badge> : null}
                </p>
                <p className="text-caption text-ink-2">
                  {s.account_closed ? 'An account of this schedule is closed; nothing is entered.'
                    : s.paused ? 'Nothing is entered until you resume it.'
                      : 'Entered that night, approved and not yet cleared.'}
                </p>
              </div>
            </div>
            <div className="mt-2 grid grid-cols-2 gap-2">
              <Button variant="tinted" size="compact" className="whitespace-nowrap" icon={<CheckIcon size={17} />}
                      disabled={actions.busy || s.account_closed} onClick={() => actions.enter(s, onClose)}>Enter now</Button>
              <Button size="compact" className="whitespace-nowrap" icon={<SkipIcon size={17} />} disabled={actions.busy}
                      onClick={() => actions.skip(s, onClose)}>Skip this one</Button>
            </div>
            <p className="mt-1.5 px-1 text-caption text-ink-2">Enter now adds it to the register dated today.</p>
          </section>
        ) : null}
        {!s ? (
          <Segmented label="Kind" value={kind} onChange={setKind}
                     options={[{ value: 'transaction', label: 'Transaction' }, { value: 'transfer', label: 'Transfer' }]} />
        ) : null}
        {transfer ? (
          <>
            <Field label="From"><AccountSelect accounts={accounts} value={fromId} onChange={setFromId} label="From account" /></Field>
            <div className="-mt-2 mb-2 flex justify-center text-muted" aria-hidden="true"><ArrowDown size={18} /></div>
            <Field label="To"><AccountSelect accounts={accounts} value={toId} exclude={fromId} onChange={setToId} label="To account" /></Field>
          </>
        ) : (
          <Segmented label="Direction" value={inflow ? 'in' : 'out'} onChange={(v) => setInflow(v === 'in')}
                     options={[{ value: 'out', label: 'Outflow' }, { value: 'in', label: 'Inflow' }]} />
        )}
        <Field label={transfer && from ? `Amount (${from.currency})` : 'Amount'}>
          <input className={`${inputClass} num min-h-14 font-display text-title font-bold ${!transfer && inflow ? 'text-positive' : ''}`}
                 inputMode="decimal" value={amountText} placeholder="0.00" aria-label="Amount" onChange={(e) => setAmountText(e.target.value)} />
        </Field>
        {crossCurrency ? (
          <Field label={`Arrives (${to!.currency})`} hint="The amount that lands in the other account each time.">
            <input className={`${inputClass} num`} inputMode="decimal" value={toAmountText} placeholder="0.00" aria-label="Amount arriving"
                   onChange={(e) => setToAmountText(e.target.value)} />
          </Field>
        ) : null}
        {!transfer ? (
          <Field label="Payee">
            <input className={inputClass} list="scheduled-payees" value={payee} onChange={(e) => setPayee(e.target.value)} aria-label="Payee" />
            <datalist id="scheduled-payees">{payees.map((p) => <option key={p.id} value={p.name} />)}</datalist>
          </Field>
        ) : null}
        {categoryAllowed ? (
          <Field label="Category" hint={transfer ? 'Money leaving the budget is spending; money coming in is income or a refund.' : undefined}>
            <CategoryPicker categories={categories} groups={groups} value={categoryId} onChange={setCategoryId} />
          </Field>
        ) : null}
        {!transfer ? (
          <Field label="Account">
            <AccountSelect accounts={accounts} value={accountId} onChange={setAccountId} label="Account" />
          </Field>
        ) : null}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Repeats">
            <Select aria-label="Repeats" value={frequency} onChange={(e) => setFrequency(e.target.value as Frequency)}>
              {FREQUENCIES.map((f) => <option key={f} value={f}>{frequencyLabel(f)}</option>)}
            </Select>
          </Field>
          <Field label={frequency === 'once' ? 'Date' : 'Next date'}>
            <input type="date" className={inputClass} value={date} min={minDate} onChange={(e) => setDate(e.target.value)}
                   aria-label="Next date" />
          </Field>
        </div>
        {hint ? <p className="-mt-2 text-caption text-ink-2" data-testid="repeat-hint">{hint}</p> : null}
        <Field label="Memo">
          <input className={inputClass} value={memo} onChange={(e) => setMemo(e.target.value)} aria-label="Memo" />
        </Field>
        <ErrorText error={error} />
        <Button variant="primary" size="lg" className="w-full" disabled={save.isPending} onClick={submit}>
          {save.isPending ? 'Saving…' : s ? 'Save' : 'Add'}
        </Button>

        {s ? (
          <div className="grid grid-cols-2 gap-2">
            <Button variant="ghost" icon={s.paused ? <PlayIcon size={17} /> : <PauseIcon size={17} />} disabled={actions.busy}
                    onClick={() => actions.setPaused(s, !s.paused, onClose)}>
              {s.paused ? 'Resume' : 'Pause'}
            </Button>
            <Button variant="ghost" icon={<TrashIcon size={17} />} className="text-negative hover:text-negative" disabled={actions.busy}
                    onClick={() => (confirmDelete ? actions.remove(s, onClose) : setConfirmDelete(true))}>
              {confirmDelete ? 'Tap again to delete' : 'Delete'}
            </Button>
          </div>
        ) : null}
      </div>
    </Sheet>
  )
}
