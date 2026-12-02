// What the month asks of the person, as one-line strips above the categories (model.ts
// statusStrips: at most three, most urgent first), each one tap from its fix:
//   over-assigned   red    "You've assigned €X more than you have"   Fix     move money back to RTA
//   overspent       red    "Overspent €X in N categories"            Fix     cover the first one
//   ready           green  "€X ready to assign"                      Assign  the underfunded list or a move
//   underfunded     amber  "Targets need €X"                         See     the underfunded list
//   later month     amber  "Next month is over-assigned by €X"       See     that month
// With nothing to act on and Ready to Assign at zero, only the header's "All money assigned" chip.
import type { ComponentType } from 'react'
import { AlertIcon, CashIcon, CheckIcon, ChevronRight, ClockIcon, TargetIcon, type IconProps } from '../components/icons'
import { addMonths, monthLabel, type Month } from '../lib/dates'
import { formatCents } from '../lib/money'
import type { Strip, StripKind } from './model'

const TONES: Record<Strip['tone'], { strip: string; icon: string; action: string }> = {
  positive: { strip: 'bg-positive-soft', icon: 'bg-positive text-on-accent', action: 'text-positive' },
  negative: { strip: 'bg-negative-soft', icon: 'bg-negative text-on-accent', action: 'text-negative' },
  caution: { strip: 'bg-caution-soft', icon: 'bg-caution text-on-accent', action: 'text-caution' },
}

const ICONS: Record<StripKind, ComponentType<IconProps>> = {
  over_assigned: AlertIcon, overspent: AlertIcon, ready: CashIcon, underfunded: TargetIcon, later_over_assigned: ClockIcon,
}

const ACTIONS: Record<StripKind, string> = {
  over_assigned: 'Fix', overspent: 'Fix', ready: 'Assign', underfunded: 'See', later_over_assigned: 'See',
}

/** The strip's sentence, the amount set apart so it can be bold and tabular. */
export function stripWords(s: Strip, month: Month): [before: string, amount: string, after: string] {
  const amt = s.amount === null ? '' : formatCents(s.amount)
  switch (s.kind) {
    case 'over_assigned': return ["You've assigned ", amt, ' more than you have']
    case 'overspent': return ['Overspent ', amt, ` in ${s.count} ${s.count === 1 ? 'category' : 'categories'}`]
    case 'ready': return ['', amt, ' ready to assign']
    case 'underfunded': return ['Targets need ', amt, '']
    case 'later_over_assigned': {
      const which = s.month === addMonths(month, 1) ? 'Next month' : monthLabel(s.month ?? month)
      return [`${which} is over-assigned${amt ? ' by ' : ''}`, amt, '']
    }
  }
}

export function StatusStrips({ strips, month, onAct }: { strips: Strip[]; month: Month; onAct: (strip: Strip) => void }) {
  if (strips.length === 0) return null
  return (
    <ul aria-label="This month needs" className="space-y-1.5">
      {strips.map((s) => {
        const tone = TONES[s.tone]
        const Icon = ICONS[s.kind]
        const [before, amount, after] = stripWords(s, month)
        return (
          <li key={s.kind} className="animate-rise" data-strip={s.kind}>
            <button type="button" onClick={() => onAct(s)} aria-label={`${before}${amount}${after}. ${ACTIONS[s.kind]}`}
                    className={`group flex min-h-11 w-full items-center gap-2.5 rounded-control py-1.5 pr-2.5 pl-2 text-left transition-[filter] duration-150 hover:brightness-[0.98] active:brightness-95 ${tone.strip}`}>
              <span aria-hidden="true" className={`grid size-6 shrink-0 place-items-center rounded-full ${tone.icon}`}>
                <Icon size={14} strokeWidth={2.2} />
              </span>
              <span className="line-clamp-2 min-w-0 flex-1 text-footnote leading-snug text-ink md:text-body">
                {before}{amount ? <span className="num font-semibold whitespace-nowrap">{amount}</span> : null}{after}
              </span>
              <span aria-hidden="true" className={`flex shrink-0 items-center text-footnote font-semibold ${tone.action}`}>
                {ACTIONS[s.kind]}<ChevronRight size={15} strokeWidth={2.2} className="-mr-1 transition-transform group-hover:translate-x-0.5" />
              </span>
            </button>
          </li>
        )
      })}
    </ul>
  )
}

/** The header's quiet "nothing to do" for a month with every euro assigned. */
export function AllAssignedChip() {
  return (
    <span role="status" className="inline-flex shrink-0 items-center gap-1 rounded-full bg-surface px-2 py-0.5 text-caption font-semibold whitespace-nowrap text-ink-2 shadow-card">
      <CheckIcon size={12} strokeWidth={2.6} className="text-positive" />All money assigned
    </span>
  )
}
