// What a target says in words, and how its state looks (budget-rules.md §13). Plain language, as
// the person would put it: "Set aside another €300.00 each month", "Refill up to €100.00 each
// Friday", "€1,500.00 by June 2027, every year", "Have a balance of €3,000.00 by July 2027".
import type { Target, TargetMode, TargetType } from '../api/targets'
import type { TargetState } from '../api/types'
import { monthLabel, monthOf } from '../lib/dates'
import { formatCents } from '../lib/money'

export const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const

export const TYPES: { type: TargetType; label: string; hint: string }[] = [
  { type: 'spending_monthly', label: 'Each month', hint: 'A bill or a budget that comes round every month.' },
  { type: 'spending_weekly', label: 'Each week', hint: 'An amount for every time a weekday comes round.' },
  { type: 'spending_by_date', label: 'By a month', hint: 'A sum due in a month, once or every year (insurance, a trip).' },
  { type: 'balance', label: 'A balance', hint: 'Build up a balance, at your own pace.' },
  { type: 'balance_by_date', label: 'A balance by a month', hint: 'Have a balance by a month (savings goals).' },
]

const each = (t: Pick<Target, 'type' | 'weekday'>) =>
  t.type === 'spending_weekly' ? `each ${WEEKDAYS[(t.weekday ?? 1) - 1]}` : 'each month'

/** The sentence for a monthly or weekly spending mode. */
export function modeSentence(mode: TargetMode, amount: number, t: Pick<Target, 'type' | 'weekday'>): string {
  return mode === 'refill' ? `Refill up to ${formatCents(amount)} ${each(t)}` : `Set aside another ${formatCents(amount)} ${each(t)}`
}

export function describeTarget(t: Pick<Target, 'type' | 'amount' | 'mode' | 'weekday' | 'due_month' | 'repeat'>): string {
  const due = t.due_month ? monthLabel(monthOf(t.due_month)) : '?'
  switch (t.type) {
    case 'spending_monthly':
    case 'spending_weekly':
      return modeSentence(t.mode ?? 'set_aside', t.amount, t)
    case 'spending_by_date':
      return `${formatCents(t.amount)} by ${due}, ${t.repeat === 'once' ? 'once' : 'every year'}`
    case 'balance':
      return `Have a balance of ${formatCents(t.amount)}`
    case 'balance_by_date':
      return `Have a balance of ${formatCents(t.amount)} by ${due}`
  }
}

/**
 * Colours (tokens): funded green, underfunded amber, overdue red, complete grey; on track (a balance on its way) the
 * accent; snoozed muted, quieter than complete (rules §13: that month it asks for nothing).
 */
export const STATE_STYLE: Record<TargetState, { label: string; chip: string; text: string; bar: string }> = {
  funded: { label: 'Funded', chip: 'bg-positive-soft text-positive', text: 'text-positive', bar: 'fill-positive' },
  underfunded: { label: 'Underfunded', chip: 'bg-caution-soft text-caution', text: 'text-caution', bar: 'fill-caution-bar' },
  overdue: { label: 'Overdue', chip: 'bg-negative-soft text-negative', text: 'text-negative', bar: 'fill-negative' },
  complete: { label: 'Complete', chip: 'bg-sunken text-muted', text: 'text-ink-2', bar: 'fill-muted' },
  on_track: { label: 'On track', chip: 'bg-accent-soft text-accent-ink', text: 'text-accent-ink', bar: 'fill-accent' },
  snoozed: { label: 'Snoozed', chip: 'bg-sunken text-muted ring-1 ring-line ring-inset', text: 'text-muted', bar: 'fill-line-strong' },
}
