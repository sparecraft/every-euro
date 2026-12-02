// Reports' charts, drawn as inline SVG (no chart library; the CSP allows no inline styles, so every
// size is an SVG attribute and every colour a token class). Marks follow one spec: bars at most
// 28 px wide with a 4 px rounded end and a square base, a 2 px gap of surface between touching
// marks, a 2 px line with dots ringed in surface, hairline grid, labels in ink never in a series
// colour. A chart that can be explored takes `selected` and `onSelect`: a click or tap (or Enter on
// a focused column) selects a month, hovering previews it on a desktop, and the screen shows that
// month's figures in words beside the chart, so nothing depends on a tooltip or on colour alone.
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import type { Month } from '../lib/dates'
import { formatCents } from '../lib/money'
import { compactMoney, monthLong, monthShort, niceScale, type NetWorthPoint, type Scale, type Segment, type Series, type Slot } from './model'

/** Static class names per colour slot (Tailwind finds only whole class names in the source). */
export const FILL = ['fill-chart-other', 'fill-chart-1', 'fill-chart-2', 'fill-chart-3', 'fill-chart-4', 'fill-chart-5',
  'fill-chart-6', 'fill-chart-7'] as const
export const SWATCH = ['bg-chart-other', 'bg-chart-1', 'bg-chart-2', 'bg-chart-3', 'bg-chart-4', 'bg-chart-5',
  'bg-chart-6', 'bg-chart-7'] as const

export const fillOf = (slot: Slot) => FILL[slot] ?? FILL[0]
export const swatchOf = (slot: Slot) => SWATCH[slot] ?? SWATCH[0]

/** A colour key beside a name: the series' mark, never the text, carries the colour. */
export function Swatch({ slot, className = '', shape = 'dot' }: { slot: Slot; className?: string; shape?: 'dot' | 'bar' }) {
  return <span aria-hidden="true" className={`inline-block shrink-0 ${shape === 'dot' ? 'size-2.5 rounded-full' : 'h-3 w-1.5 rounded-full'} ${swatchOf(slot)} ${className}`} />
}

/** The width an element is drawn at (ResizeObserver); `fallback` until measured, and in tests. */
export function useWidth<T extends HTMLElement>(fallback: number): [RefObject<T | null>, number] {
  const ref = useRef<T>(null)
  const [width, setWidth] = useState(fallback)
  useEffect(() => {
    const el = ref.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const measure = () => { const w = Math.floor(el.getBoundingClientRect().width); if (w > 0) setWidth(w) }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return [ref, width]
}

// Shapes ----------------------------------------------------------------------------------------

/** A bar with rounded corners on one end (up: the top; down: the bottom) and a square base. */
export function barPath(x: number, y: number, w: number, h: number, end: 'up' | 'down' = 'up', radius = 4): string {
  if (h <= 0 || w <= 0) return ''
  const r = Math.min(radius, w / 2, h)
  if (end === 'up') {
    return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`
  }
  return `M${x},${y}V${y + h - r}Q${x},${y + h} ${x + r},${y + h}H${x + w - r}Q${x + w},${y + h} ${x + w},${y + h - r}V${y}Z`
}

/** An annular sector from angle a0 to a1 (radians, clockwise from twelve o'clock). */
export function arcPath(cx: number, cy: number, r0: number, r1: number, a0: number, a1: number): string {
  const p = (r: number, a: number) => `${(cx + r * Math.sin(a)).toFixed(3)},${(cy - r * Math.cos(a)).toFixed(3)}`
  const large = a1 - a0 > Math.PI ? 1 : 0
  return `M${p(r1, a0)}A${r1},${r1} 0 ${large} 1 ${p(r1, a1)}L${p(r0, a1)}A${r0},${r0} 0 ${large} 0 ${p(r0, a0)}Z`
}

// Donut -----------------------------------------------------------------------------------------

/**
 * Spending as a ring: one segment per coloured slice and one grey Other, a 2 px gap between them.
 * The middle is HTML (children), so the figure there is real text. A segment can be pointed at
 * (`active`, which the list beside it shares) and chosen (`onChoose`, the list's drill-down).
 */
export function Donut({ segments, size, label, active = null, onActive, onChoose, children }: {
  segments: Segment[]; size: number; label: string; active?: string | null
  onActive?: (key: string | null) => void; onChoose?: (key: string) => void; children?: ReactNode
}) {
  const total = segments.reduce((n, s) => n + s.amount, 0)
  const r1 = size / 2
  const r0 = r1 - Math.max(18, Math.round(size * 0.13))
  const gap = segments.length > 1 ? 2 / ((r0 + r1) / 2) : 0
  let at = 0
  const arcs = segments.map((s) => {
    const sweep = total > 0 ? (s.amount / total) * Math.PI * 2 : 0
    const a0 = at
    at += sweep
    const pad = sweep > gap * 1.5 ? gap / 2 : 0
    return { s, a0: a0 + pad, a1: at - pad }
  })
  return (
    <div className="relative mx-auto shrink-0" data-testid="donut">
      <svg viewBox={`0 0 ${size} ${size}`} width={size} height={size} role="img" aria-label={label} className="block"
           onMouseLeave={() => onActive?.(null)}>
        {total === 0 ? (
          <circle cx={r1} cy={r1} r={(r0 + r1) / 2} strokeWidth={r1 - r0} className="fill-none stroke-sunken" />
        ) : segments.length === 1 ? (
          <circle cx={r1} cy={r1} r={(r0 + r1) / 2} strokeWidth={r1 - r0} data-segment={segments[0]!.key}
                  className={`fill-none ${strokeOf(segments[0]!.slot)}`} />
        ) : arcs.map(({ s, a0, a1 }) => (
          <path key={s.key} d={arcPath(r1, r1, r0, r1, a0, a1)} data-segment={s.key}
                className={`${fillOf(s.slot)} transition-opacity duration-150 ${active && active !== s.key ? 'opacity-30' : ''} ${onChoose && s.key !== 'other' ? 'cursor-pointer' : ''}`}
                onMouseEnter={() => onActive?.(s.key)}
                onClick={() => { if (s.key !== 'other') onChoose?.(s.key); else onActive?.(active === 'other' ? null : 'other') }} />
        ))}
      </svg>
      {children ? (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-[18%] text-center">{children}</div>
      ) : null}
    </div>
  )
}

const STROKE = ['stroke-chart-other', 'stroke-chart-1', 'stroke-chart-2', 'stroke-chart-3', 'stroke-chart-4', 'stroke-chart-5',
  'stroke-chart-6', 'stroke-chart-7'] as const
const strokeOf = (slot: Slot) => STROKE[slot] ?? STROKE[0]

// One horizontal bar ----------------------------------------------------------------------------

/** Spending as one rounded bar of segments, the compact form on the Reports screen. */
export function SegmentBar({ segments, height = 14, label }: { segments: Segment[]; height?: number; label: string }) {
  const id = useId()
  const [ref, width] = useWidth<HTMLDivElement>(300)
  const total = segments.reduce((n, s) => n + s.amount, 0)
  const gaps = Math.max(0, segments.length - 1) * 2
  let x = 0
  return (
    <div ref={ref} className="w-full">
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label} className="block">
        <defs><clipPath id={`${id}-bar`}><rect x="0" y="0" width={width} height={height} rx={height / 2} /></clipPath></defs>
        <g clipPath={`url(#${id}-bar)`}>
          {total === 0 ? <rect x="0" y="0" width={width} height={height} className="fill-sunken" /> : segments.map((s) => {
            const w = ((width - gaps) * s.amount) / total
            const at = x
            x += w + 2
            return <rect key={s.key} x={at} y="0" width={Math.max(0, w)} height={height} className={fillOf(s.slot)} data-segment={s.key} />
          })}
        </g>
      </svg>
    </div>
  )
}

// Frames ----------------------------------------------------------------------------------------

interface Frame {
  width: number
  height: number
  left: number
  right: number
  top: number
  bottom: number
  scale: Scale
  y: (cents: number) => number
  band: number
  x: (i: number) => number
}

function frame(width: number, height: number, n: number, scale: Scale, axis: 'left' | 'right' | 'none', currency: string): Frame {
  // y labels on one side (none on the Reports screen's small charts); month names always under the bands
  const labelWidth = axis === 'none' ? 0 : Math.max(...scale.ticks.map((t) => compactMoney(t, currency).length)) * 6.6 + 8
  const left = axis === 'left' ? labelWidth : 0
  const right = axis === 'right' ? labelWidth : 0
  const top = 8
  const bottom = 22
  const plot = height - top - bottom
  const y = (v: number) => top + ((scale.max - v) / (scale.max - scale.min || 1)) * plot
  const band = (width - left - right) / Math.max(1, n)
  return { width, height, left, right, top, bottom, scale, y, band, x: (i) => left + band * i }
}

function Grid({ f, currency, axis }: { f: Frame; currency: string; axis: 'left' | 'right' | 'none' }) {
  return (
    <g aria-hidden="true" className="pointer-events-none">
      {f.scale.ticks.map((t) => (
        <g key={t}>
          <line x1={f.left} x2={f.width - f.right} y1={Math.round(f.y(t)) + 0.5} y2={Math.round(f.y(t)) + 0.5}
                className={t === 0 ? 'stroke-line-strong' : 'stroke-line'} strokeWidth={1} />
          {axis === 'none' ? null : (
            <text x={axis === 'left' ? f.left - 8 : f.width} y={f.y(t)} dy="0.32em" textAnchor="end"
                  className="num fill-muted text-[11px]">{compactMoney(t, currency)}</text>
          )}
        </g>
      ))}
    </g>
  )
}

/** Month names under the bands; with many months only every second or third is written. */
function MonthLabels({ f, months, selected }: { f: Frame; months: Month[]; selected: number | null }) {
  const every = f.band >= 30 ? 1 : f.band >= 16 ? 2 : 3
  return (
    <g aria-hidden="true" className="pointer-events-none">
      {months.map((m, i) => (i % every === (months.length - 1) % every || i === selected) ? (
        <text key={m} x={f.x(i) + f.band / 2} y={f.height - 6} textAnchor="middle"
              className={`text-[11px] ${i === selected ? 'fill-ink font-semibold' : 'fill-muted'}`}>{monthShort(m)}</text>
      ) : null)}
    </g>
  )
}

/** The band behind a selected month, and a hit target per month (focusable, named in words). */
function Bands({ f, months, selected, onSelect, onPreview, describe }: {
  f: Frame; months: Month[]; selected: number | null; onSelect?: (i: number) => void; onPreview?: (i: number | null) => void
  describe: (i: number) => string
}) {
  if (!onSelect) return null
  const key = (i: number) => (e: KeyboardEvent<SVGRectElement>) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(i) }
    if (e.key === 'ArrowRight' && i < months.length - 1) { e.preventDefault(); onSelect(i + 1); focusBand(e.currentTarget, 1) }
    if (e.key === 'ArrowLeft' && i > 0) { e.preventDefault(); onSelect(i - 1); focusBand(e.currentTarget, -1) }
  }
  return (
    <g>
      {months.map((m, i) => (
        <rect key={m} x={f.x(i) + 1} y={f.top - 4} width={Math.max(0, f.band - 2)} height={f.height - f.top - f.bottom + 8} rx={6}
              role="button" tabIndex={0} aria-label={describe(i)} aria-pressed={i === selected}
              className={`cursor-pointer outline-none focus-visible:stroke-accent ${i === selected ? 'fill-sunken' : 'fill-transparent'}`}
              strokeWidth={2}
              onClick={() => onSelect(i)} onKeyDown={key(i)}
              onMouseEnter={() => onPreview?.(i)} />
      ))}
    </g>
  )
}

function focusBand(el: SVGRectElement, step: number) {
  const next = step > 0 ? el.nextElementSibling : el.previousElementSibling
  if (next instanceof SVGElement) next.focus()
}

/** The marks of a chart ignore the pointer, so the band underneath gets the tap. */
const MARKS = 'pointer-events-none'

// Stacked columns -------------------------------------------------------------------------------

/**
 * Spending per month as stacked columns, the series bottom to top in colour order, with the
 * monthly average as a line across.
 */
export function StackedColumns({ months, series, totals, average, height, currency = 'EUR', axis = 'left', selected = null, onSelect,
  onPreview, label, maxBar = 28 }: {
  months: Month[]; series: Series[]; totals: number[]; average?: number; height: number; currency?: string
  axis?: 'left' | 'right' | 'none'; selected?: number | null; onSelect?: (i: number) => void; onPreview?: (i: number | null) => void
  label: string; maxBar?: number
}) {
  const id = useId()
  const [ref, width] = useWidth<HTMLDivElement>(320)
  const scale = niceScale(0, Math.max(...totals, average ?? 0, 0), axis === 'none' ? 3 : 4)
  const f = frame(width, height, months.length, scale, axis, currency)
  const bar = Math.max(4, Math.min(maxBar, f.band * 0.62))
  return (
    <div ref={ref} className="w-full" onMouseLeave={() => onPreview?.(null)}>
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="group" aria-label={label} className="block overflow-visible">
        <Bands f={f} months={months} selected={selected} onSelect={onSelect} onPreview={onPreview}
               describe={(i) => `${monthLong(months[i]!)}: ${formatCents(totals[i]!, currency)} spent`} />
        <Grid f={f} currency={currency} axis={axis} />
        <g className={MARKS}>
          {months.map((m, i) => {
            const x = f.x(i) + (f.band - bar) / 2
            const top = f.y(totals[i]!)
            const base = f.y(0)
            let y = base
            return (
              <g key={m} data-column={m}>
                <defs><clipPath id={`${id}-${i}`}><path d={barPath(x, top, bar, base - top)} /></clipPath></defs>
                <g clipPath={`url(#${id}-${i})`}>
                  {series.map((s) => {
                    const v = s.values[i]!
                    if (v <= 0) return null
                    const h = base - f.y(v)
                    y -= h
                    // the 2 px surface gap sits on top of every segment but the column's top one; a sliver
                    // thinner than the gap goes without, so small series never turn the top into stripes
                    const gap = Math.abs(y - top) > 0.5 && h > 4 ? 2 : 0
                    return <rect key={s.key} x={x} y={y + gap} width={bar} height={Math.max(0, h - gap)} className={fillOf(s.slot)} data-series={s.key} />
                  })}
                </g>
              </g>
            )
          })}
          {average !== undefined && average > 0 ? (
            <line x1={f.left} x2={f.width - f.right} y1={f.y(average)} y2={f.y(average)} strokeWidth={1.5} strokeDasharray="4 3"
                  className="stroke-ink-2" data-testid="average-line" />
          ) : null}
        </g>
        <MonthLabels f={f} months={months} selected={selected} />
      </svg>
    </div>
  )
}

// Paired columns: income and spending ------------------------------------------------------------

/** Income and spending side by side per month. */
export function PairedColumns({ months, income, spending, height, currency = 'EUR', axis = 'left', selected = null, onSelect, onPreview,
  label, maxBar = 22 }: {
  months: Month[]; income: number[]; spending: number[]; height: number; currency?: string; axis?: 'left' | 'right' | 'none'
  selected?: number | null; onSelect?: (i: number) => void; onPreview?: (i: number | null) => void; label: string; maxBar?: number
}) {
  const [ref, width] = useWidth<HTMLDivElement>(320)
  const scale = niceScale(0, Math.max(...income, ...spending, 0), axis === 'none' ? 3 : 4)
  const f = frame(width, height, months.length, scale, axis, currency)
  const bar = Math.max(3, Math.min(maxBar, (f.band * 0.7 - 2) / 2))
  return (
    <div ref={ref} className="w-full" onMouseLeave={() => onPreview?.(null)}>
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="group" aria-label={label} className="block overflow-visible">
        <Bands f={f} months={months} selected={selected} onSelect={onSelect} onPreview={onPreview}
               describe={(i) => `${monthLong(months[i]!)}: income ${formatCents(income[i]!, currency)}, spent ${formatCents(spending[i]!, currency)}`} />
        <Grid f={f} currency={currency} axis={axis} />
        <g className={MARKS}>
          {months.map((m, i) => {
            const x = f.x(i) + (f.band - (bar * 2 + 2)) / 2
            const base = f.y(0)
            const hi = Math.max(0, base - f.y(Math.max(0, income[i]!)))
            const hs = Math.max(0, base - f.y(Math.max(0, spending[i]!)))
            return (
              <g key={m} data-column={m}>
                <path d={barPath(x, base - hi, bar, hi)} className="fill-chart-income" data-series="income" />
                <path d={barPath(x + bar + 2, base - hs, bar, hs)} className="fill-chart-spend" data-series="spending" />
              </g>
            )
          })}
        </g>
        <MonthLabels f={f} months={months} selected={selected} />
      </svg>
    </div>
  )
}

// Net worth -------------------------------------------------------------------------------------

/** Assets up and debts down from zero each month, net worth as a line through them. */
export function NetWorthChart({ points, height, currency = 'EUR', axis = 'left', selected = null, onSelect, onPreview, label, maxBar = 28 }: {
  points: NetWorthPoint[]; height: number; currency?: string; axis?: 'left' | 'right' | 'none'; selected?: number | null
  onSelect?: (i: number) => void; onPreview?: (i: number | null) => void; label: string; maxBar?: number
}) {
  const [ref, width] = useWidth<HTMLDivElement>(320)
  const months = points.map((p) => p.month)
  const scale = niceScale(Math.min(0, ...points.map((p) => p.debts), ...points.map((p) => p.net)),
    Math.max(0, ...points.map((p) => p.assets), ...points.map((p) => p.net)), axis === 'none' ? 3 : 4)
  const f = frame(width, height, points.length, scale, axis, currency)
  const bar = Math.max(4, Math.min(maxBar, f.band * 0.55))
  const cx = (i: number) => f.x(i) + f.band / 2
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${cx(i).toFixed(2)},${f.y(p.net).toFixed(2)}`).join('')
  return (
    <div ref={ref} className="w-full" onMouseLeave={() => onPreview?.(null)}>
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="group" aria-label={label} className="block overflow-visible">
        <Bands f={f} months={months} selected={selected} onSelect={onSelect} onPreview={onPreview}
               describe={(i) => `${monthLong(months[i]!)}: net worth ${formatCents(points[i]!.net, currency)}`} />
        <Grid f={f} currency={currency} axis={axis} />
        <g className={MARKS}>
          {points.map((p, i) => {
            const x = cx(i) - bar / 2
            const base = f.y(0)
            const up = Math.max(0, base - f.y(p.assets))
            const down = Math.max(0, f.y(p.debts) - base)
            return (
              <g key={p.month} data-column={p.month}>
                <path d={barPath(x, base - up, bar, up)} className="fill-chart-asset" data-series="assets" />
                <path d={barPath(x, base + (up > 0 ? 1 : 0), bar, Math.max(0, down - (up > 0 ? 1 : 0)), 'down')} className="fill-chart-debt" data-series="debts" />
              </g>
            )
          })}
          {points.length > 1 ? <path d={line} className="fill-none stroke-chart-net" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" data-testid="net-line" /> : null}
          {points.map((p, i) => (axis === 'none' && i < points.length - 1) ? null : (
            // the small chart marks only where the line ends
            <circle key={p.month} cx={cx(i)} cy={f.y(p.net)} r={i === selected || axis === 'none' ? 5 : 3.5} strokeWidth={2}
                    className="fill-chart-net stroke-surface" data-dot={p.month} />
          ))}
        </g>
        <MonthLabels f={f} months={months} selected={selected} />
      </svg>
    </div>
  )
}
