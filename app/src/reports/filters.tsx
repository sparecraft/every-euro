// The controls above a report: the months (presets as chips on the phone; a preset menu with a
// custom from–to range on a wide screen), groups or categories, and whether hidden categories
// count. The range lives in the address (reports/search.ts), so Back and a reload keep it.
import { useEffect, useRef } from 'react'
import { addMonths, type Month } from '../lib/dates'
import { IconButton, Segmented, Select } from '../components/ui'
import { CheckIcon, EyeIcon, EyeOffIcon } from '../components/icons'
import {
  clampRange, monthShortYear, PRESETS, presetRange, rangeLabel, type Dimension, type MonthRange, type Preset,
} from './model'
import type { RangeSearch } from './search'

/** The months a search names, or the report's default preset's. */
export function resolveRange(search: RangeSearch, fallback: Exclude<Preset, 'custom'>, current: Month): { preset: Preset; range: MonthRange } {
  if (search.range === 'custom' && search.from && search.to) {
    return { preset: 'custom', range: clampRange({ from: search.from, to: search.to }, current) }
  }
  const preset = search.range && search.range !== 'custom' ? search.range : fallback
  return { preset, range: presetRange(preset, current) }
}

/** A chip's box in its row: its left edge from the row's (padding included) and its width. */
export interface ChipBox { left: number; width: number }

/**
 * Where a sideways row of chips should scroll so the chosen one shows whole: unchanged while it
 * already does; else the nearest stop that shows it, a stop being the row's start or end or a chip,
 * not half of one, at the start edge (lined up with the page's left gutter, `pad`).
 */
export function chipScroll(chips: ChipBox[], chosen: number, view: { scroll: number; width: number; pad: number; max: number }): number {
  const c = chips[chosen]
  if (!c) return view.scroll
  // whole, and clear of the fades over the gutters (at the very start the first gutter is empty)
  const shows = (scroll: number) => c.left >= scroll + (scroll > 0 ? view.pad : 0) && c.left + c.width <= scroll + view.width - view.pad
  if (shows(view.scroll)) return view.scroll
  // the stops that put a chip at the start edge, and the row's two ends: the nearest that shows it
  const stops = [0, ...chips.map((chip) => Math.max(0, Math.min(view.max, chip.left - view.pad))), view.max].filter(shows)
  if (stops.length === 0) return Math.max(0, Math.min(view.max, c.left - view.pad))
  return stops.reduce((best, s) => Math.abs(s - view.scroll) < Math.abs(best - view.scroll) ? s : best)
}

/**
 * A row of chips that scrolls sideways (never wraps) and keeps the chosen one in view: it opens at
 * the start when the chosen chip is among the first, else with a whole chip at the start edge, and
 * the chips fade out under the page's gutters so one that runs past an edge reads as more to scroll.
 */
export function ChipRow<T extends string>({ label, options, value, onChange, className = '' }: {
  label: string; options: { value: T; label: string }[]; value: T | null; onChange: (v: T) => void; className?: string
}) {
  const row = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = row.current
    if (!el) return
    const chips = [...el.querySelectorAll<HTMLElement>('button')]
    const chosen = chips.findIndex((b) => b.getAttribute('aria-pressed') === 'true')
    if (chosen < 0) return
    const pad = parseFloat(getComputedStyle(el).paddingLeft) || 0
    const next = chipScroll(chips.map((b) => ({ left: b.offsetLeft, width: b.offsetWidth })), chosen,
      { scroll: el.scrollLeft, width: el.clientWidth, pad, max: el.scrollWidth - el.clientWidth })
    if (next !== el.scrollLeft) el.scrollLeft = next
  }, [value])
  return (
    <div ref={row} role="group" aria-label={label}
         className={`relative -mx-4 flex gap-2 overflow-x-auto px-4 py-1 [scrollbar-width:none] [mask-image:linear-gradient(to_right,transparent,#000_1rem,#000_calc(100%-1rem),transparent)] ${className}`}>
      {options.map((o) => {
        const on = o.value === value
        return (
          <button key={o.value} type="button" aria-pressed={on} onClick={() => onChange(o.value)}
                  className={`hit min-h-9 shrink-0 rounded-full px-3.5 text-footnote font-semibold whitespace-nowrap transition-colors ${on
                    ? 'bg-ink text-surface' : 'bg-surface text-ink-2 shadow-card hover:text-ink'}`}>
            {o.label}
          </button>
        )
      })}
    </div>
  )
}

/** The phone's presets as chips. */
export function PresetChips({ value, onChange, className = '' }: {
  value: Preset; onChange: (p: Exclude<Preset, 'custom'>) => void; className?: string
}) {
  return (
    <ChipRow label="Months" className={className} value={value === 'custom' ? null : value} onChange={onChange}
             options={PRESETS.map((p) => ({ value: p.value, label: p.chip }))} />
  )
}

/** Months for the custom range's pickers: the last five years, newest first. */
function monthOptions(current: Month): Month[] {
  return Array.from({ length: 60 }, (_, i) => addMonths(current, -i))
}

/** A wide screen's range: a preset menu, and with "Custom range" two month pickers. */
export function RangeControl({ preset, range, current, onPreset, onCustom }: {
  preset: Preset; range: MonthRange; current: Month
  onPreset: (p: Exclude<Preset, 'custom'>) => void; onCustom: (r: MonthRange) => void
}) {
  const months = monthOptions(current)
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Select aria-label="Months" value={preset} className="w-48"
              onChange={(e) => {
                const v = e.target.value as Preset
                if (v === 'custom') onCustom(range)
                else onPreset(v)
              }}>
        {PRESETS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
        <option value="custom">Custom range…</option>
      </Select>
      {preset === 'custom' ? (
        <>
          <Select aria-label="From" value={range.from} className="w-36" onChange={(e) => onCustom(clampRange({ from: e.target.value, to: range.to }, current))}>
            {months.map((m) => <option key={m} value={m}>{monthShortYear(m)}</option>)}
          </Select>
          <span className="text-footnote text-muted">to</span>
          <Select aria-label="To" value={range.to} className="w-36" onChange={(e) => onCustom(clampRange({ from: range.from, to: e.target.value }, current))}>
            {months.map((m) => <option key={m} value={m}>{monthShortYear(m)}</option>)}
          </Select>
        </>
      ) : (
        <span className="px-1 text-footnote text-ink-2" data-testid="range-label">{rangeLabel(range)}</span>
      )}
    </div>
  )
}

export function DimensionSwitch({ value, onChange, className = '' }: { value: Dimension; onChange: (d: Dimension) => void; className?: string }) {
  return (
    <Segmented label="Show" size="sm" value={value} onChange={onChange} className={className}
               options={[{ value: 'group', label: 'Groups' }, { value: 'category', label: 'Categories' }]} />
  )
}

/**
 * Whether hidden categories count: a pressed-or-not pill with words on a wide screen, an eye on
 * the phone (named in words for VoiceOver either way).
 */
export function HiddenToggle({ on, onChange, compact }: { on: boolean; onChange: (on: boolean) => void; compact: boolean }) {
  if (compact) {
    return (
      <IconButton label="Count hidden categories" aria-pressed={on} onClick={() => onChange(!on)}
                  icon={on ? <EyeIcon size={20} /> : <EyeOffIcon size={20} />}
                  className={on ? 'bg-accent-soft text-accent-ink' : 'bg-surface text-ink-2 shadow-card'} />
    )
  }
  return (
    <button type="button" aria-pressed={on} onClick={() => onChange(!on)}
            className={`hit inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-full px-3 text-footnote font-semibold whitespace-nowrap transition-colors ${on
              ? 'bg-accent-soft text-accent-ink' : 'bg-surface text-ink-2 shadow-card hover:text-ink'}`}>
      <span aria-hidden="true" className={`grid size-4 place-items-center rounded-[5px] border ${on ? 'border-accent bg-accent text-on-accent' : 'border-line-strong'}`}>
        {on ? <CheckIcon size={12} strokeWidth={3} /> : null}
      </span>
      Hidden categories
    </button>
  )
}

