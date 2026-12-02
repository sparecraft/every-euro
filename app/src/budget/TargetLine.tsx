// A category's bar and words on the budget screen (budget-rules.md §13), all from category_months():
// SpendingBar draws what the month funded for the target, how much of it was spent (lighter) and
// any overspending (red), or, without a target, what the month had and spent (spending.ts); a
// weekly target's bar has a section per week. RowWords is the phone row's one line under the name
// and the table's line beside it; TargetLine is the detail's and the Underfunded list's: the bar,
// the state chip, what was spent of the target, and what the month still asks for, "this month" or
// "in January" as the month shown is the current one or not (a future month's refill target asks
// for its whole amount, §13 Future months). A snoozed month shows a muted "Snoozed" chip in place of
// what it would ask, and asks nothing. The bar is SVG, so the CSP's default-src 'self' (no inline
// styles) holds.
import { SnoozeIcon } from '../components/icons'
import { formatCents } from '../lib/money'
import type { CategoryLine, TargetView } from './model'
import { barParts, hadOf, spendingWords, spentOf } from './spending'
import { STATE_STYLE } from './targets'

type BarLine = Pick<CategoryLine, 'activity' | 'available' | 'target'>

/** The gap between a weekly bar's sections, in hundredths of the bar. */
const GAP = 1.4

/** What the bar says to a screen reader. */
export function barLabel(line: BarLine): string {
  const spent = spentOf(line)
  const t = line.target
  if (t) {
    const p = Math.max(0, Math.min(100, t.progress))
    return `${p}% of the target${t.kind === 'spending' && spent > 0 ? `, ${formatCents(spent)} spent` : ''}`
  }
  if (line.available < 0) return `${formatCents(spent)} spent, ${formatCents(-line.available)} overspent`
  return spent > 0 ? `${formatCents(spent)} spent of ${formatCents(hadOf(line))}` : `${formatCents(line.available)} available, nothing spent`
}

export function SpendingBar({ line, thin = false }: { line: BarLine; thin?: boolean }) {
  const parts = barParts(line)
  const fill = line.target ? STATE_STYLE[line.target.state].bar : 'fill-positive'
  // the parts as spans along the bar, each cut to the sections it crosses
  const spans: { from: number; to: number; className: string }[] = [
    { from: 0, to: parts.spent, className: `${fill} opacity-45` },
    { from: parts.spent, to: parts.spent + parts.left, className: fill },
    { from: parts.spent + parts.left, to: parts.spent + parts.left + parts.over, className: 'fill-negative' },
  ]
  const n = parts.sections
  const width = (100 - GAP * (n - 1)) / n
  const sections = Array.from({ length: n }, (_, i) => ({ from: i * (width + GAP), to: i * (width + GAP) + width }))
  return (
    <svg viewBox="0 0 100 4" preserveAspectRatio="none" role="img" aria-label={barLabel(line)} data-sections={n}
         className={`${thin ? 'h-1' : 'h-1.5'} w-full overflow-hidden rounded-full`}>
      {sections.map((s, i) => (
        <g key={i}>
          <rect x={s.from} width={s.to - s.from} height="4" className="fill-line" />
          {spans.map((p, j) => {
            // a span's share of this section, scaled from the whole bar (0–100) to the sections' widths
            const from = Math.max(s.from, scale(p.from, n, width))
            const to = Math.min(s.to, scale(p.to, n, width))
            return to > from ? <rect key={j} x={from} width={to - from} height="4" className={p.className} /> : null
          })}
        </g>
      ))}
    </svg>
  )
}

/** Where a point of the bar (0–100) falls once the bar is cut into n sections of `width` with gaps between. */
function scale(at: number, n: number, width: number): number {
  if (n === 1) return at
  const section = Math.min(n - 1, Math.floor((at / 100) * n))
  return section * (width + GAP) + ((at / 100) * n - section) * width
}

/** What the chip says: the state, the amount still needed when underfunded, the shortfall when overdue. */
export function stateText(t: TargetView): string {
  if (t.state === 'underfunded') return `${formatCents(t.underfunded)} more needed`
  if (t.state === 'overdue') return `Overdue: ${formatCents(t.shortfall)} short`
  if (t.state === 'on_track') return `On track, ${t.progress}%`
  return STATE_STYLE[t.state].label
}

/**
 * The words for a row: on the phone one line under the name (`short`), in the table beside it. A
 * category with a target says its state or what it spent of it; one without says what it spent of
 * what it had, once it has spent anything, and nothing before.
 */
export function RowWords({ line, name, short = false, when, className = '' }: {
  line: BarLine; name: string; short?: boolean; when?: string; className?: string
}) {
  const t = line.target
  const words = spendingWords(line, t ? stateText(t) : '', { when, short })
  if (!words) return null
  const tone = words.tone === 'negative' ? 'text-negative' : words.tone === 'state' && t ? STATE_STYLE[t.state].text : 'text-ink-2'
  const snoozed = t?.state === 'snoozed' && words.tone === 'state'
  return (
    <span data-testid={t ? `target-${name}` : `spent-${name}`} data-state={t?.state}
          className={`text-caption ${snoozed ? 'flex items-center gap-1 truncate' : short ? 'line-clamp-2' : 'block truncate'} ${short ? `font-medium ${tone}` : ''} ${className}`}>
      {snoozed ? <SnoozeIcon size={12} strokeWidth={2} /> : null}
      {words.strong ? (
        <span className={`font-semibold ${tone} ${short ? 'whitespace-nowrap' : ''}`} data-state={t?.state}>{words.strong}</span>
      ) : null}
      {words.strong && words.rest ? ' ' : null}
      {words.rest ? <span className={short ? 'whitespace-nowrap' : 'text-ink-2'}>{words.rest}</span> : null}
    </span>
  )
}

export function TargetLine({ line, name, when = 'this month' }: {
  line: BarLine
  name: string
  /** the month shown, in a sentence: "this month" or "in January" (inMonth) */
  when?: string
}) {
  const target = line.target!
  const style = STATE_STYLE[target.state]
  const spent = spentOf(line)
  return (
    <div className="mt-2 space-y-1.5" data-testid={`target-${name}`}>
      <SpendingBar line={line} />
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-ink-2">
        <span className={`rounded-full px-1.5 py-px font-semibold ${style.chip}`} data-state={target.state}>{stateText(target)}</span>
        {target.kind === 'spending' && target.amount ? (
          <span data-testid={`spent-${name}`}>
            Spent <span className="font-semibold text-ink">{formatCents(spent)}</span> of {formatCents(target.amount)}
          </span>
        ) : null}
        {target.needed > 0 && target.state !== 'snoozed' ? <span>needs {formatCents(target.needed)} {when}</span> : null}
      </p>
      {line.available < 0 ? (
        <p className="text-caption font-semibold text-negative">Overspent {formatCents(-line.available)}</p>
      ) : null}
    </div>
  )
}
