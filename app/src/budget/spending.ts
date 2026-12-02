// What a category spent this month, against what its target asks or what it had (budget-rules.md
// §13 "On the budget screen", 2026-11-01, after YNAB's progress bars): the parts of its bar and its
// words. Spent is the month's outflow net of refunds, max(0, −activity), as quick assign's (§17);
// every other amount is the engine's (available, the target's progress, amount and underfunded).
// Nothing here is a budget number: only how wide each part is drawn and what it says.
//   with a spending target   the bar is the target's amount; the part the month has funded is in
//                            the state's colour, what was spent from it lighter, from the left;
//                            the rest is the empty track; a weekly target in one section a week
//   with a balance target    the funded part only (available against the balance), as before
//   without a target         the bar is what the month had: spent lighter, what is left solid
//   overspent                what was spent beyond what the category had is red, after the rest
import { formatCents } from '../lib/money'
import type { CategoryLine } from './model'

/** What the month spent from the category, net of its refunds. */
export const spentOf = (line: Pick<CategoryLine, 'activity'>): number => Math.max(0, -line.activity)

/** What the month had in the category: what it spent plus what is left (less any overspending). */
export const hadOf = (line: Pick<CategoryLine, 'activity' | 'available'>): number => spentOf(line) + line.available

export interface BarParts {
  /** widths in hundredths of the bar, drawn from the left in this order; the rest is the track */
  spent: number
  left: number
  over: number
  /** a weekly target's weeks; 1 otherwise */
  sections: number
}

const share = (part: number, whole: number) => (whole > 0 ? Math.min(100, Math.max(0, (part / whole) * 100)) : 0)

export function barParts(line: Pick<CategoryLine, 'activity' | 'available' | 'target'>): BarParts {
  const spent = spentOf(line)
  const over = Math.max(0, -line.available)
  const t = line.target
  if (!t) {
    if (over > 0) return { spent: share(spent - over, spent), left: 0, over: spent > 0 ? share(over, spent) : 100, sections: 1 }
    const had = hadOf(line)
    return { spent: share(spent, had), left: share(line.available, had), over: 0, sections: 1 }
  }
  const of = t.amount ?? 0
  const counts = t.kind === 'spending'
  if (over > 0) {
    // spending beyond the target widens the bar to what was spent, so what the money covered still shows
    const whole = counts ? Math.max(of, spent) : of
    const red = whole > 0 ? share(over, whole) : 100
    return { spent: counts ? Math.min(100 - red, share(spent - over, whole)) : 0, left: 0, over: red, sections: t.sections }
  }
  const funded = Math.max(0, Math.min(100, t.progress))
  const used = counts ? Math.min(funded, share(spent, of)) : 0
  return { spent: used, left: funded - used, over: 0, sections: t.sections }
}

export type WordsTone = 'state' | 'negative' | 'plain'

/**
 * The words beside the bar: a strong part in the state's colour (or red when overspent) and the
 * rest in the secondary ink. "Funded." "Spent €83.15 of €150.00"; "€38.95 more needed" "this
 * month"; "Overspent €12.00." "Spent €62.00 of €50.00"; without a target "Spent €12.80 of €50.00"
 * once anything is spent, else nothing; otherwise the state's own words (stateWords). `short`, the
 * phone's line under the name, all in one colour: "Spent €83.15" "of €150.00" for a funded target
 * that spent or a category without one (the two parts wrap apart on a narrow phone), "€38.95 more
 * needed", "Overspent €12.00".
 */
export function spendingWords(line: Pick<CategoryLine, 'activity' | 'available' | 'target'>, stateWords: string,
                              { when = 'this month', short = false }: { when?: string; short?: boolean } = {}):
  { strong: string; rest: string; tone: WordsTone } | null {
  const spent = spentOf(line)
  const t = line.target
  const of = t && t.kind === 'spending' ? t.amount ?? 0 : t ? 0 : hadOf(line)
  const spentPart = `Spent ${formatCents(spent)}`
  const ofPart = of > 0 ? `of ${formatCents(of)}` : ''
  const spentLine = ofPart ? `${spentPart} ${ofPart}` : spentPart
  if (line.available < 0) {
    return short ? { strong: `Overspent ${formatCents(-line.available)}`, rest: '', tone: 'negative' }
      : { strong: `Overspent ${formatCents(-line.available)}.`, rest: spentLine, tone: 'negative' }
  }
  if (!t) return spent > 0 ? (short ? { strong: spentPart, rest: ofPart, tone: 'plain' } : { strong: '', rest: spentLine, tone: 'plain' }) : null
  if (t.state === 'underfunded') {
    return { strong: `${formatCents(t.underfunded)} more needed`, rest: short ? '' : when, tone: 'state' }
  }
  if (t.state === 'funded' && t.kind === 'spending' && spent > 0) {
    return short ? { strong: spentPart, rest: ofPart, tone: 'state' } : { strong: 'Funded.', rest: spentLine, tone: 'state' }
  }
  return { strong: stateWords, rest: '', tone: 'state' }
}
