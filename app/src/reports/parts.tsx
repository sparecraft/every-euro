// Pieces the reports share: a headline figure, a change with its direction in words and an arrow,
// a percentage bar, a list row that opens more, and the state of a report whose view the live
// database does not have yet.
import type { ReactNode } from 'react'
import { ArrowDown, ArrowUp, ChevronRight, RefreshIcon } from '../components/icons'
import { Card, Money } from '../components/ui'
import { formatCents } from '../lib/money'
import { fillOf, Swatch } from './charts'
import { formatShare, type Slot } from './model'

/** The figure a report leads with: a small label over a large amount. */
export function Headline({ label, cents, currency, kind = 'plain', size = 'hero', testId, children }: {
  label: ReactNode; cents: number; currency: string; kind?: 'plain' | 'balance' | 'signed'; size?: 'hero' | 'large'
  testId?: string; children?: ReactNode
}) {
  return (
    <div data-testid={testId}>
      <p className="text-footnote font-medium text-ink-2">{label}</p>
      <Money cents={cents} currency={currency} kind={kind}
             className={`block font-display font-bold tracking-tight ${size === 'hero' ? 'text-[2.125rem] leading-[2.5rem] md:text-hero' : 'text-large'}`} />
      {children}
    </div>
  )
}

/**
 * A change in words, with an arrow: "+€1,761.17 ↑ 42.1%". `upIsGood` colours it (green when it
 * goes the good way, red the other); nothing changed is muted.
 */
export function Change({ cents, percent, currency, upIsGood = true, className = '' }: {
  cents: number; percent?: number | null; currency: string; upIsGood?: boolean; className?: string
}) {
  const tone = cents === 0 ? 'text-muted' : (cents > 0) === upIsGood ? 'text-positive' : 'text-negative'
  const Arrow = cents >= 0 ? ArrowUp : ArrowDown
  return (
    <span className={`num inline-flex items-center gap-1 font-semibold whitespace-nowrap ${tone} ${className}`}>
      {cents === 0 ? null : <Arrow size={14} strokeWidth={2.4} />}
      <span>{cents > 0 ? '+' : ''}{formatCents(cents, currency)}</span>
      {percent !== undefined && percent !== null && cents !== 0 ? <span className="font-medium">({formatPercentPlain(percent)})</span> : null}
    </span>
  )
}

function formatPercentPlain(p: number): string {
  const a = Math.abs(p)
  return `${a >= 10 ? Math.round(a) : Math.round(a * 10) / 10}%`
}

/**
 * How big a part is, as a short bar in its colour (SVG widths: no inline styles under the CSP),
 * with its whole share; the bar is as long as the unrounded percentage.
 */
export function PercentBar({ percent, share, amount, slot, className = '' }: {
  percent: number; share: number; amount: number; slot: Slot; className?: string
}) {
  const w = Math.max(percent > 0 ? 1.5 : 0, Math.min(100, percent))
  return (
    <span className={`flex items-center gap-2 ${className}`}>
      <svg viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true" className="h-1.5 w-full overflow-hidden rounded-full">
        <rect x="0" y="0" width="100" height="6" className="fill-sunken" />
        <rect x="0" y="0" width={w} height="6" rx="3" className={fillOf(slot)} />
      </svg>
      <span className="num w-9 shrink-0 text-right text-caption text-ink-2">{formatShare(share, amount)}</span>
    </span>
  )
}

/** A row of a spending list: the colour, the name, the amount, its share; it opens more when it can. */
export function SpendRow({ slot, name, cents, currency, percent, share, onOpen, active, onHover, testId, note }: {
  slot: Slot; name: string; cents: number; currency: string; percent: number; share: number; onOpen?: () => void; active?: boolean
  onHover?: (on: boolean) => void; testId?: string; note?: ReactNode
}) {
  const body = (
    <>
      <span className="flex min-w-0 items-center gap-2.5">
        <Swatch slot={slot} />
        <span className="min-w-0 flex-1 truncate text-body font-medium text-ink">{name}</span>
        <Money cents={cents} currency={currency} className="text-body font-semibold" />
        {onOpen ? <ChevronRight size={16} className="-mr-1 text-muted" /> : null}
      </span>
      <PercentBar percent={percent} share={share} amount={cents} slot={slot} className={`mt-1.5 pl-5 ${onOpen ? 'pr-5.5' : ''}`} />
      {note ? <span className="mt-0.5 block pl-5 text-caption text-ink-2">{note}</span> : null}
    </>
  )
  const cls = `block w-full px-4 py-3 text-left transition-colors ${active ? 'bg-sunken' : ''}`
  return (
    <li data-testid={testId} onMouseEnter={() => onHover?.(true)} onMouseLeave={() => onHover?.(false)}>
      {onOpen ? (
        <button type="button" onClick={onOpen} aria-label={`${name}: ${formatCents(cents, currency)}, ${formatShare(share, cents)}. Show its categories`}
                className={`${cls} hover:bg-sunken active:bg-sunken`}>{body}</button>
      ) : <div className={cls}>{body}</div>}
    </li>
  )
}

/** A report whose view arrives with the next migration: said plainly, in place of the chart. */
export function NeedsUpdate({ what, children }: { what: string; children?: ReactNode }) {
  return (
    <Card className="flex items-start gap-3.5 p-5" data-testid="needs-update" role="status">
      <span className="grid size-10 shrink-0 place-items-center rounded-full bg-caution-soft text-caution"><RefreshIcon size={20} /></span>
      <div className="min-w-0">
        <p className="text-headline font-semibold text-ink">Needs the next database update</p>
        <p className="mt-0.5 text-body text-ink-2">{what}</p>
        {children}
      </div>
    </Card>
  )
}
