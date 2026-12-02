// Move money from one category to another in this month: two assign() calls (Example 10). Ready
// to Assign can be either end: from it the move assigns money, to it the move takes an
// assignment back (the fix for a month that is over-assigned, rules §2); either is one assign().
// A done move leaves a notice with an Undo that moves the amount back (useMoveMoney).
// From and To are the category pickers of the registers (register/pickers.tsx): searchable, by
// group, Ready to Assign pinned at the top, each category with what it has available, and hidden
// categories behind "Show hidden".
import { useState } from 'react'
import type { CategoryGroup } from '../api/types'
import { MoveIcon } from '../components/icons'
import { Button, ErrorText, Field, inputClass, Money, Sheet } from '../components/ui'
import type { Month } from '../lib/dates'
import { centsToInput, parseAmount } from '../lib/money'
import { PickerField, type PickerSource } from '../register/pickers'
import { planMove, READY, type CategoryLine, type MoveEnd } from './model'
import { useMoveMoney } from './useBudget'

export function MoveMoneySheet({ budgetId, month, lines, groups, rta, initialFrom, initialTo, initialAmount, onClose }: {
  budgetId: string
  month: Month
  lines: CategoryLine[]
  /** the budget's groups, for the pickers' headings */
  groups: CategoryGroup[]
  /** the month's Ready to Assign; null before the budget starts (then it is not offered) */
  rta: number | null
  /** a category id or READY */
  initialFrom?: string
  initialTo?: string
  initialAmount?: number
  onClose: () => void
}) {
  const [fromId, setFromId] = useState(initialFrom ?? '')
  const [toId, setToId] = useState(initialTo ?? '')
  const to0 = lines.find((l) => l.id === initialTo)
  // moving into an overspent category: offer what it is short of
  const [text, setText] = useState(initialAmount ? centsToInput(initialAmount) : to0 && to0.available < 0 ? centsToInput(-to0.available) : '')
  const [error, setError] = useState<string | null>(null)
  const move = useMoveMoney(budgetId)
  const end = (id: string): MoveEnd | undefined => (id === READY && rta !== null ? READY : lines.find((l) => l.id === id))
  const from = end(fromId)
  const to = end(toId)
  const amount = parseAmount(text)

  function submit() {
    const plan = planMove(from, to, amount)
    if (!plan.ok || !from || !to || amount === null) {
      setError(plan.ok ? null : plan.reason)
      return
    }
    const side = (e: MoveEnd) => (e === READY ? null : { categoryId: e.id, assigned: e.assigned, version: e.version })
    move.mutate({ month, amount, from: side(from), to: side(to), fromName: from === READY ? null : from.name,
                  toName: to === READY ? null : to.name }, { onSuccess: onClose })
  }

  const source: PickerSource = {
    categories: lines.map((l) => ({ id: l.id, name: l.name, group_id: l.groupId, hidden: l.hidden })),
    groups,
    pinned: rta !== null ? [{ value: READY, label: 'Ready to Assign', keywords: 'rta income' }] : [],
  }
  const detail = (id: string | null) => {
    const cents = id === READY ? rta : lines.find((l) => l.id === id)?.available
    return cents === null || cents === undefined ? null : <Money cents={cents} kind="balance" className="font-semibold" />
  }
  const picker = (label: 'From' | 'To', value: string, onChange: (id: string) => void) => (
    <PickerField source={source} value={value || null} label={label} title={label === 'From' ? 'Move from' : 'Move to'}
                 placeholder="Choose a category" detail={detail} onPick={(id) => onChange(id ?? '')} />
  )
  // what each category holds afterwards; Ready to Assign is the engine's to say
  const after = amount !== null && amount > 0 && planMove(from, to, amount).ok
    ? [from !== READY && from ? { line: from, cents: from.available - amount } : null,
       to !== READY && to ? { line: to, cents: to.available + amount } : null].filter((x) => x !== null)
    : []
  return (
    <Sheet title="Move money" onClose={onClose}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); submit() }}>
        <Field label="Amount">
          <input className={`${inputClass} num text-center font-display text-title font-bold`} inputMode="decimal" value={text}
                 onChange={(e) => setText(e.target.value)} aria-label="Amount to move" placeholder="0.00" />
        </Field>
        <Field label="From">{picker('From', fromId, setFromId)}</Field>
        <div className="flex justify-center text-muted" aria-hidden="true"><MoveIcon size={20} className="rotate-90" /></div>
        <Field label="To">{picker('To', toId, setToId)}</Field>
        {after.length > 0 ? (
          <dl className="space-y-1.5 rounded-card bg-sunken px-4 py-3 text-footnote" aria-label="After the move">
            {after.map(({ line, cents }) => (
              <div key={line.id} className="flex justify-between gap-2"><dt className="truncate text-ink-2">{line.name} after</dt>
                <dd><Money cents={cents} kind="balance" /></dd></div>
            ))}
          </dl>
        ) : null}
        <ErrorText error={error} />
        <Button type="submit" variant="primary" size="lg" className="w-full" disabled={move.isPending}>
          {move.isPending ? 'Moving…' : 'Move'}
        </Button>
      </form>
    </Sheet>
  )
}
