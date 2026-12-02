// The target editor for one category (budget-rules.md §13): the five types with exactly the
// parameters the rules give each, in plain words, then set_target() or delete_target(). What the
// target asks for each month is the engine's; the sheet only stores the parameters.
import { useState } from 'react'
import { deleteTarget, setTarget, type Target, type TargetInput, type TargetMode, type TargetRepeat, type TargetType } from '../api/targets'
import { Button, ErrorText, Field, inputClass, Select, Sheet, useNotice } from '../components/ui'
import { addMonths, isMonth, monthLabel, monthOf, type Month } from '../lib/dates'
import { centsToInput, parseAmount } from '../lib/money'
import { useAccounts, useBudgetWrite } from '../register/useRegister'
import { describeTarget, modeSentence, TYPES, WEEKDAYS } from './targets'

export function TargetSheet({ budgetId, categoryId, name, target, currentMonth, onClose }: {
  budgetId: string
  categoryId: string
  name: string
  target: Target | null
  currentMonth: Month
  onClose: () => void
}) {
  // a monthly target may name the debt it pays (display only): the budget's off-budget accounts
  const accounts = useAccounts(budgetId).data ?? []
  const [type, setType] = useState<TargetType>(target?.type ?? 'spending_monthly')
  const [amountText, setAmountText] = useState(target ? centsToInput(target.amount) : '')
  const [mode, setMode] = useState<TargetMode>(target?.mode ?? 'set_aside')
  const [weekday, setWeekday] = useState(target?.weekday ?? 5)
  const [dueMonth, setDueMonth] = useState<Month>(target?.due_month ? monthOf(target.due_month) : addMonths(currentMonth, 6))
  const [repeat, setRepeat] = useState<TargetRepeat>(target?.repeat ?? 'yearly')
  const [linked, setLinked] = useState<string | null>(target?.linked_account_id ?? null)
  const [error, setError] = useState<string | null>(null)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const { notify } = useNotice()
  const save = useBudgetWrite(budgetId, (db, input: TargetInput) => setTarget(db, input))
  const remove = useBudgetWrite(budgetId, (db, id: string) => deleteTarget(db, id))

  const amount = parseAmount(amountText)
  const dated = type === 'spending_by_date' || type === 'balance_by_date'
  const spending = type === 'spending_monthly' || type === 'spending_weekly' || type === 'spending_by_date'
  // a once or balance-by-date month must not have passed, unless it is the one already stored
  const keepsPast = target?.due_month ? monthOf(target.due_month) : null
  const minMonth = type === 'balance_by_date' || repeat === 'once' ? currentMonth : undefined
  const shown = amount !== null && amount > 0 ? amount : 0
  const preview = describeTarget({
    type, amount: shown, mode, weekday, due_month: isMonth(dueMonth) ? `${dueMonth}-01` : null, repeat,
  })
  const offBudget = accounts.filter((a) => !a.on_budget && (!a.closed || a.account_id === linked))

  function submit() {
    if (amount === null || amount <= 0) return setError('Enter an amount above zero.')
    if (dated && !isMonth(dueMonth)) return setError('Choose the month.')
    if (dated && minMonth && dueMonth < minMonth && dueMonth !== keepsPast) {
      return setError(`${monthLabel(dueMonth)} has passed; choose this month or a later one.`)
    }
    setError(null)
    save.mutate({ categoryId, type, amount, mode, weekday, dueMonth: dated ? dueMonth : null, repeat, linkedAccountId: linked },
      { onSuccess: () => { notify(`Target for ${name}: ${preview}.`); onClose() } })
  }

  return (
    <Sheet title={`Target for ${name}`} onClose={onClose}>
      <div className="space-y-4">
        <fieldset className="space-y-2">
          <legend className="mb-2 text-footnote font-medium text-ink-2">What kind of target</legend>
          {TYPES.map((t) => (
            <label key={t.type}
                   className={`flex min-h-11 cursor-pointer items-start gap-3 rounded-control border px-3 py-2.5 transition-colors ${type === t.type
                     ? 'border-accent bg-accent-soft' : 'border-line hover:bg-sunken'}`}>
              <input type="radio" name="target-type" className="mt-0.5 size-5 accent-accent" checked={type === t.type} onChange={() => setType(t.type)} />
              <span><span className="block text-body font-semibold">{t.label}</span><span className="block text-footnote text-ink-2">{t.hint}</span></span>
            </label>
          ))}
        </fieldset>

        <Field label={type === 'balance' || type === 'balance_by_date' ? 'Balance to have' : 'Amount'}
               hint={type === 'spending_weekly' ? 'For each week; the month asks for it once per weekday that falls in it.' : undefined}>
          <input className={`${inputClass} num`} inputMode="decimal" placeholder="0.00" value={amountText}
                 onChange={(e) => setAmountText(e.target.value)} aria-label="Target amount" />
        </Field>

        {type === 'spending_weekly' ? (
          <Field label="On">
            <Select value={weekday} onChange={(e) => setWeekday(Number(e.target.value))} aria-label="Weekday">
              {WEEKDAYS.map((d, i) => <option key={d} value={i + 1}>{d}</option>)}
            </Select>
          </Field>
        ) : null}

        {dated ? (
          <Field label="By">
            <input type="month" className={inputClass} value={dueMonth} min={minMonth}
                   onChange={(e) => setDueMonth(e.target.value)} aria-label="Due month" />
          </Field>
        ) : null}

        {type === 'spending_by_date' ? (
          <fieldset className="grid grid-cols-2 gap-2">
            <legend className="mb-2 text-footnote font-medium text-ink-2">Repeats</legend>
            <Choice name="target-repeat" checked={repeat === 'yearly'} onChange={() => setRepeat('yearly')} label="Every year" />
            <Choice name="target-repeat" checked={repeat === 'once'} onChange={() => setRepeat('once')} label="Once" />
          </fieldset>
        ) : null}

        {spending ? (
          <fieldset className="space-y-2">
            <legend className="mb-2 text-footnote font-medium text-ink-2">How it counts</legend>
            {type === 'spending_by_date' ? (
              <>
                <Choice name="target-mode" checked={mode === 'set_aside'} onChange={() => setMode('set_aside')}
                        label="Set aside: count only what I assign towards it" />
                <Choice name="target-mode" checked={mode === 'refill'} onChange={() => setMode('refill')}
                        label="Refill: count what is already in the category too" />
              </>
            ) : (
              <>
                <Choice name="target-mode" checked={mode === 'set_aside'} onChange={() => setMode('set_aside')}
                        label={modeSentence('set_aside', shown, { type, weekday })} />
                <Choice name="target-mode" checked={mode === 'refill'} onChange={() => setMode('refill')}
                        label={modeSentence('refill', shown, { type, weekday })} />
              </>
            )}
          </fieldset>
        ) : null}

        {type === 'spending_monthly' && offBudget.length > 0 ? (
          <Field label="Pays toward (optional)" hint="A debt payment: shown with the target, changes no number.">
            <Select value={linked ?? ''} onChange={(e) => setLinked(e.target.value || null)} aria-label="Pays toward">
              <option value="">Nothing</option>
              {offBudget.map((a) => <option key={a.account_id} value={a.account_id}>{a.account_name}</option>)}
            </Select>
          </Field>
        ) : null}

        <p className="rounded-card bg-accent-soft px-4 py-3 text-body font-semibold text-accent-ink" data-testid="target-preview">{preview}</p>
        {target ? (
          <p className="text-footnote text-ink-2">Counted from {monthLabel(monthOf(target.created_month))}. Changing it keeps that month.</p>
        ) : null}
        <ErrorText error={error} />
        <Button variant="primary" size="lg" className="w-full" disabled={save.isPending} onClick={submit}>
          {save.isPending ? 'Saving…' : target ? 'Save target' : 'Set target'}
        </Button>
        {target ? (
          <Button variant="danger" className="w-full" disabled={remove.isPending}
                  onClick={() => (confirmRemove
                    ? remove.mutate(categoryId, { onSuccess: () => { notify(`Target for ${name} removed.`); onClose() } })
                    : setConfirmRemove(true))}>
            {confirmRemove ? 'Tap again to remove the target' : 'Remove target'}
          </Button>
        ) : null}
        <p className="text-footnote text-ink-2">A target never moves money; it says what to assign.</p>
      </div>
    </Sheet>
  )
}

function Choice({ name, checked, onChange, label }: { name: string; checked: boolean; onChange: () => void; label: string }) {
  return (
    <label className={`flex min-h-11 cursor-pointer items-center gap-3 rounded-control border px-3 py-2 transition-colors ${checked
      ? 'border-accent bg-accent-soft' : 'border-line hover:bg-sunken'}`}>
      <input type="radio" name={name} className="size-5 shrink-0 accent-accent" checked={checked} onChange={onChange} />
      <span className="text-body">{label}</span>
    </label>
  )
}
