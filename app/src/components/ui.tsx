// The building blocks every screen is made of, on the tokens of src/styles/tokens.css. Phone
// first: 44 px touch targets, grouped lists, bottom sheets; from 768 px the same sheet docks to
// the right. No component picks its own colour: money, state and emphasis come from here.
import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState,
  type ButtonHTMLAttributes, type HTMLAttributes, type InputHTMLAttributes, type KeyboardEvent, type ReactNode, type Ref,
  type SelectHTMLAttributes,
} from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { messageOf } from '../lib/errors'
import { amountTone, formatCents, formatFlow, type AmountKind } from '../lib/money'
import { useOnline } from '../pwa/online'
import { AlertIcon, CheckIcon, ChevronDown, ChevronLeft, CloseIcon, InfoIcon, OfflineIcon, RefreshIcon } from './icons'

// Money ----------------------------------------------------------------------------------------

/**
 * An amount in tabular figures. `kind` decides the colour (lib/money amountTone): balance, flow
 * (an inflow gets a plus sign), signed or plain. `tone` is the older "signed" switch.
 */
export function Money({ cents, currency = 'EUR', kind, tone = false, className = '' }: {
  cents: number; currency?: string; kind?: AmountKind; tone?: boolean; className?: string
}) {
  const k: AmountKind = kind ?? (tone ? 'signed' : 'plain')
  return (
    <span className={`num whitespace-nowrap ${amountTone(cents, k)} ${className}`}>
      {k === 'flow' ? formatFlow(cents, currency) : formatCents(cents, currency)}
    </span>
  )
}

// Buttons --------------------------------------------------------------------------------------

type Variant = 'primary' | 'secondary' | 'plain' | 'tinted' | 'ghost' | 'danger' | 'caution'
const variants: Record<Variant, string> = {
  primary: 'bg-accent text-on-accent shadow-sm hover:bg-accent-hover active:bg-accent-hover',
  secondary: 'border border-line bg-surface text-ink hover:bg-sunken active:bg-sunken',
  plain: 'border border-line bg-surface text-ink hover:bg-sunken active:bg-sunken',
  tinted: 'bg-accent-soft text-accent-ink hover:brightness-[0.97] active:brightness-95',
  ghost: 'text-ink-2 hover:bg-sunken hover:text-ink active:bg-sunken',
  danger: 'bg-negative-soft text-negative hover:brightness-[0.97] active:brightness-95',
  caution: 'bg-caution-soft text-caution hover:brightness-[0.97] active:brightness-95',
}
const sizes = {
  sm: 'hit min-h-9 gap-1.5 px-3 text-footnote',
  md: 'min-h-11 gap-2 px-4 text-body',
  /** md's height with less padding: several actions in one phone-wide bar */
  compact: 'min-h-11 gap-1.5 px-3 text-body',
  lg: 'min-h-12 gap-2 px-5 text-callout',
}

export function Button({ variant = 'secondary', size = 'md', icon, className = '', children, ref, ...props }:
  ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: keyof typeof sizes; icon?: ReactNode; ref?: Ref<HTMLButtonElement> }) {
  return (
    <button
      ref={ref}
      type="button"
      {...props}
      className={`inline-flex items-center justify-center rounded-control font-semibold transition-colors duration-150 select-none disabled:pointer-events-none disabled:opacity-45 ${sizes[size]} ${variants[variant]} ${className}`}
    >
      {icon}
      {children}
    </button>
  )
}

/** A 44 px square button that shows only an icon; `label` is its accessible name. */
export function IconButton({ label, icon, variant = 'ghost', className = '', ref, ...props }:
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & { label: string; icon: ReactNode; variant?: Variant; ref?: Ref<HTMLButtonElement> }) {
  return (
    <button ref={ref} type="button" aria-label={label} title={label} {...props}
            className={`inline-grid size-11 shrink-0 place-items-center rounded-full transition-colors duration-150 disabled:pointer-events-none disabled:opacity-40 ${variants[variant]} ${className}`}>
      {icon}
    </button>
  )
}

// Menus ----------------------------------------------------------------------------------------

export interface MenuItem {
  label: string
  icon?: ReactNode
  onSelect?: () => void
  /** a toggle: shown with a tick, announced as checked or not */
  checked?: boolean
  /** shown but not yet available; `note` says why ("Soon") */
  disabled?: boolean
  note?: string
}

/**
 * An overflow (⋯) button and its menu: a small panel under the button. Escape, a tap outside or
 * choosing an item closes it; the arrow keys move between the items.
 */
export function OverflowMenu({ label, icon, items, className = '' }: { label: string; icon: ReactNode; items: MenuItem[]; className?: string }) {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!open) return
    box.current?.querySelector<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"])')?.focus()
    const away = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('pointerdown', away)
    return () => document.removeEventListener('pointerdown', away)
  }, [open])
  const close = () => { setOpen(false); button.current?.focus() }
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') { e.stopPropagation(); close(); return }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const all = [...(box.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"])') ?? [])]
    const i = all.indexOf(document.activeElement as HTMLElement)
    all[(i + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length]?.focus()
  }
  return (
    <div ref={box} className={`relative ${className}`} onKeyDown={onKeyDown}>
      <IconButton ref={button} label={label} icon={icon} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}
                  className={open ? 'bg-sunken text-ink' : ''} />
      {open ? (
        <div role="menu" aria-label={label}
             className="absolute top-full right-0 z-30 mt-1 w-60 origin-top-right animate-rise rounded-card bg-surface p-1.5 shadow-float">
          {items.map((it) => (
            <button key={it.label} type="button" role={it.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
                    aria-checked={it.checked} aria-disabled={it.disabled || undefined} tabIndex={-1}
                    onClick={() => { if (it.disabled) return; setOpen(false); it.onSelect?.() }}
                    className={`flex min-h-11 w-full items-center gap-3 rounded-control px-2.5 text-left text-body outline-none ${it.disabled
                      ? 'cursor-default text-muted' : 'text-ink hover:bg-sunken focus-visible:bg-sunken'}`}>
              <span className={it.disabled ? 'text-muted' : 'text-ink-2'}>{it.icon}</span>
              <span className="min-w-0 flex-1 truncate">{it.label}</span>
              {it.checked ? <CheckIcon size={18} strokeWidth={2.2} className="text-accent" /> : null}
              {it.note ? <span className="rounded-full bg-sunken px-1.5 py-px text-caption font-semibold text-ink-2">{it.note}</span> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

// Forms ----------------------------------------------------------------------------------------

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-footnote font-medium text-ink-2">{label}</span>
      {children}
      {hint ? <span className="mt-1.5 block text-caption text-ink-2">{hint}</span> : null}
    </label>
  )
}

/** Inputs are 16 px so iOS does not zoom into them. */
export const inputClass =
  'min-h-11 w-full rounded-control border border-line bg-surface px-3 text-callout text-ink placeholder:text-muted ' +
  'transition-colors focus:border-accent focus:outline-none focus:ring-3 focus:ring-accent/20 ' +
  'disabled:bg-sunken disabled:text-muted aria-[invalid=true]:border-negative'

/** A native select (the iPhone's own picker) with the app's chevron. */
export function Select({ className = '', children, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <span className={`relative block ${className}`}>
      <select {...props} className={`${inputClass} appearance-none pr-9`}>{children}</select>
      <ChevronDown size={16} className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-muted" />
    </span>
  )
}

/** Two or three choices side by side, as pressed buttons (Outflow / Inflow, On / Off budget). */
export function Segmented<T extends string>({ label, options, value, onChange, disabled, size = 'md', className = '' }: {
  label: string; options: { value: T; label: string }[]; value: T; onChange: (v: T) => void; disabled?: boolean
  /** sm: 44 px tall overall, beside 44 px icon buttons */
  size?: 'sm' | 'md'; className?: string
}) {
  return (
    <div role="group" aria-label={label} className={`grid auto-cols-fr grid-flow-col gap-1 rounded-control bg-sunken p-1 ${className}`}>
      {options.map((o) => {
        const on = o.value === value
        return (
          <button key={o.value} type="button" aria-pressed={on} disabled={disabled} onClick={() => onChange(o.value)}
                  className={`hit rounded-[8px] font-semibold transition-all duration-150 disabled:opacity-45 ${size === 'sm'
                    ? 'min-h-9 px-2 text-footnote' : 'min-h-10 px-3 text-body'} ${on
                    ? 'bg-surface text-ink shadow-card' : 'text-ink-2 hover:text-ink'}`}>
            {o.label}
          </button>
        )
      })}
    </div>
  )
}

/** A checkbox row with a 44 px target; the box takes the accent. */
export function Check({ label, hint, className = '', ...props }:
  Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & { label: ReactNode; hint?: ReactNode }) {
  return (
    <label className={`flex min-h-11 items-start gap-3 py-2.5 ${className}`}>
      <input type="checkbox" {...props} className="mt-0.5 size-5 shrink-0 accent-accent disabled:opacity-45" />
      <span className="text-body">
        {label}
        {hint ? <span className="mt-0.5 block text-footnote text-ink-2">{hint}</span> : null}
      </span>
    </label>
  )
}

export function ErrorText({ error }: { error: string | null }) {
  if (!error) return null
  return (
    <p role="alert" className="mt-2 flex items-start gap-2 text-footnote text-negative">
      <AlertIcon size={16} className="mt-px" />
      <span>{error}</span>
    </p>
  )
}

// Surfaces -------------------------------------------------------------------------------------

export function Card({ children, className = '', ...rest }:
  { children: ReactNode; className?: string } & HTMLAttributes<HTMLElement>) {
  return <section {...rest} className={`rounded-card bg-surface shadow-card ${className}`}>{children}</section>
}

/** The small label above a group of rows. */
export function SectionLabel({ children, trailing, className = '', id }:
  { children: ReactNode; trailing?: ReactNode; className?: string; id?: string }) {
  return (
    <div className={`mb-2 flex items-end justify-between gap-3 px-1 ${className}`}>
      <h2 id={id} className="min-w-0 text-footnote font-semibold tracking-wide text-ink-2 uppercase">{children}</h2>
      {trailing ? <div className="shrink-0 text-footnote whitespace-nowrap text-ink-2">{trailing}</div> : null}
    </div>
  )
}

/** A screen's title, with an optional way back, a line under it and actions on the right. */
export function PageHeader({ title, subtitle, back, actions, className = '' }: {
  title: ReactNode; subtitle?: ReactNode; back?: { label: string; onClick: () => void }; actions?: ReactNode; className?: string
}) {
  return (
    <header className={`mb-5 animate-rise ${className}`}>
      {back ? (
        <button type="button" onClick={back.onClick}
                className="hit -ml-2 mb-1 inline-flex min-h-9 items-center gap-0.5 rounded-control pr-2 text-body font-medium text-accent-ink hover:bg-accent-soft">
          <ChevronLeft size={20} />{back.label}
        </button>
      ) : null}
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-3">
        <div className="min-w-48 flex-1">
          <h1 className="font-display text-large font-bold tracking-tight text-ink">{title}</h1>
          {subtitle ? <div className="mt-0.5 max-w-prose text-body text-ink-2">{subtitle}</div> : null}
        </div>
        {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
    </header>
  )
}

type Tone = 'neutral' | 'accent' | 'positive' | 'negative' | 'caution'
const badgeTones: Record<Tone, string> = {
  neutral: 'bg-sunken text-ink-2',
  accent: 'bg-accent-soft text-accent-ink',
  positive: 'bg-positive-soft text-positive',
  negative: 'bg-negative-soft text-negative',
  caution: 'bg-caution-soft text-caution',
}

export function Badge({ tone = 'neutral', children, className = '', ...rest }:
  { tone?: Tone; children: ReactNode; className?: string } & HTMLAttributes<HTMLSpanElement>) {
  return (
    <span {...rest} className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-caption font-semibold ${badgeTones[tone]} ${className}`}>
      {children}
    </span>
  )
}

/** A line of news across the content: a warning, an error, information. */
export function Banner({ tone = 'caution', children, action, role, className = '' }: {
  tone?: Exclude<Tone, 'neutral'>; children: ReactNode; action?: ReactNode; role?: 'alert' | 'status'; className?: string
}) {
  const Icon = tone === 'accent' ? InfoIcon : tone === 'positive' ? CheckIcon : AlertIcon
  return (
    <div role={role} className={`flex items-start gap-3 rounded-card px-4 py-3 text-body ${badgeTones[tone]} ${className}`}>
      <Icon size={18} className="mt-0.5" />
      <div className="min-w-0 flex-1 text-ink">{children}</div>
      {action}
    </div>
  )
}

/** Nothing here yet: what it is, and the one thing to do about it. */
export function EmptyState({ icon, title, children, action, className = '' }: {
  icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode; className?: string
}) {
  return (
    <div className={`flex flex-col items-center px-6 py-12 text-center animate-rise ${className}`}>
      {icon ? <div className="mb-4 grid size-14 place-items-center rounded-full bg-accent-soft text-accent-ink">{icon}</div> : null}
      <p className="text-headline font-semibold text-ink">{title}</p>
      {children ? <div className="mt-1 max-w-sm text-body text-ink-2">{children}</div> : null}
      {action ? <div className="mt-5">{action}</div> : null}
    </div>
  )
}

/** "Try again" for whatever did not load: every failed query read again; busy while they are. */
export function useRetryFailed(): { busy: boolean; retry: () => void } {
  const qc = useQueryClient()
  const [busy, setBusy] = useState(false)
  const retry = () => {
    setBusy(true)
    void qc.refetchQueries({ predicate: (q) => q.state.status === 'error' }).finally(() => setBusy(false))
  }
  return { busy, retry }
}

/**
 * A screen whose data did not load: what went wrong and "Try again" (every failed query read
 * again), in place of the screen's numbers, so a failure never shows as zeros.
 */
export function LoadError({ error, title = 'This did not load', className = '' }: { error: unknown; title?: string; className?: string }) {
  const { busy, retry } = useRetryFailed()
  return (
    <Card className={className}>
      <EmptyState icon={<AlertIcon size={26} />} title={title}
                  action={<Button variant="primary" icon={<RefreshIcon size={18} />} disabled={busy} onClick={retry}>Try again</Button>}>
        <span role="alert">{messageOf(error)}</span>
      </EmptyState>
    </Card>
  )
}

// Loading --------------------------------------------------------------------------------------

export function Skeleton({ className = '' }: { className?: string }) {
  return <span aria-hidden="true" className={`block animate-shimmer rounded-md bg-line/70 ${className}`} />
}

/**
 * Placeholder rows while a screen loads, never a spinner. While offline a query waits for the
 * connection instead of failing; that is said in words.
 */
export function Loading({ what = 'Loading', rows = 4, hero = false }: { what?: string; rows?: number; hero?: boolean }) {
  const online = useOnline()
  if (!online) {
    return (
      <p className="flex items-center justify-center gap-2 py-10 text-center text-body text-ink-2" aria-live="polite">
        <OfflineIcon size={18} />You're offline. This loads when the connection is back.
      </p>
    )
  }
  return (
    <div aria-live="polite" aria-busy="true" className="space-y-4 py-2">
      <span className="sr-only">{what}…</span>
      {hero ? <Skeleton className="h-28 w-full rounded-card" /> : null}
      <div className="rounded-card bg-surface p-4 shadow-card">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="flex items-center gap-3 py-3">
            <Skeleton className="size-9 shrink-0 rounded-full" />
            <div className="flex-1 space-y-2">
              <Skeleton className={`h-3.5 ${i % 2 ? 'w-2/5' : 'w-3/5'}`} />
              <Skeleton className="h-3 w-1/4" />
            </div>
            <Skeleton className="h-4 w-16" />
          </div>
        ))}
      </div>
    </div>
  )
}

// Sheets ---------------------------------------------------------------------------------------

let openSheets = 0

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/**
 * A panel over the screen: a bottom sheet on the phone, docked to the right from 768 px.
 * Escape or the backdrop closes it; focus moves into it, Tab goes round inside it (the screen
 * under it is covered), and focus goes back when it closes.
 */
export function Sheet({ title, onClose, children, footer, wide = false, tall = false }: {
  title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean
  /** the same height whatever it holds (a list that a search narrows does not make the sheet jump) */
  tall?: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null
    if (!ref.current?.contains(document.activeElement)) ref.current?.focus({ preventScroll: true })
    openSheets += 1
    document.documentElement.classList.add('sheet-open')
    return () => {
      openSheets -= 1
      if (openSheets === 0) document.documentElement.classList.remove('sheet-open')
      if (before && document.contains(before)) before.focus({ preventScroll: true })
    }
  }, [])
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.stopPropagation()
      onClose()
    } else if (e.key === 'Tab' && ref.current) {
      const mine = [...ref.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.closest('[role="dialog"]') === ref.current)
      // the ones on screen (a layout without boxes, as in tests, keeps them all)
      const shown = mine.filter((el) => el.getClientRects().length > 0)
      const all = shown.length > 0 ? shown : mine
      if (all.length === 0) return
      const first = all[0]!
      const last = all[all.length - 1]!
      const at = document.activeElement
      if (e.shiftKey && (at === first || at === ref.current)) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && at === last) {
        e.preventDefault()
        first.focus()
      }
    }
  }
  return (
    <div className="fixed inset-0 z-40 flex items-end justify-center md:items-stretch md:justify-end" role="presentation">
      <div className="absolute inset-0 animate-fade-in bg-overlay" aria-hidden="true" onClick={onClose} />
      <div ref={ref} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}
           onKeyDown={onKeyDown}
           className={`relative flex max-h-[92dvh] w-full flex-col rounded-t-sheet bg-surface shadow-float outline-none animate-sheet-up md:h-full md:max-h-none md:rounded-l-sheet md:rounded-tr-none md:animate-sheet-left ${wide ? 'md:w-[560px]' : 'md:w-[440px]'} ${tall ? 'h-[88dvh]' : ''}`}>
        <div className="mx-auto mt-2 h-1.5 w-10 shrink-0 rounded-full bg-line-strong md:hidden" aria-hidden="true" />
        <header className="flex shrink-0 items-center justify-between gap-2 py-2 pr-2 pl-5 md:pt-4">
          <h2 className="min-w-0 truncate text-headline font-semibold">{title}</h2>
          <IconButton label="Close" icon={<CloseIcon size={20} />} onClick={onClose} className="bg-sunken text-ink-2" />
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pt-1 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
          {children}
        </div>
        {footer ? (
          <div className="shrink-0 border-t border-line px-5 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">{footer}</div>
        ) : null}
      </div>
    </div>
  )
}

// Notices --------------------------------------------------------------------------------------

export type NoticeTone = 'info' | 'success' | 'error'

/** A button on a notice ("Undo"): `label` is what it shows, `name` what it is called aloud ("Undo: €38.95 to Rent"). */
export interface NoticeAction {
  label: string
  name?: string
  run: () => void
}

interface NoticeApi {
  notify: (text: string, tone?: NoticeTone, action?: NoticeAction) => void
}
const NoticeContext = createContext<NoticeApi>({ notify: () => undefined })

/** How long a notice stays: one with an action (Undo) and an error 8 s, the rest 5 s. */
export const NOTICE_MS = { plain: 5000, long: 8000 } as const

/**
 * One line at the bottom of the screen (bottom right on a wide screen), gone after a few seconds;
 * one with an action (Undo) carries its button and stays a little longer. On the phone the line
 * sits above the tab bar, and above the floating "+ Transaction" where the screen has one (the
 * shell marks the page has-fab); while a sheet covers the bottom it moves to the top (index.css).
 */
export function NoticeProvider({ children }: { children: ReactNode }) {
  const [notices, setNotices] = useState<{ id: number; text: string; tone: NoticeTone; action?: NoticeAction }[]>([])
  const dismiss = useCallback((id: number) => setNotices((n) => n.filter((x) => x.id !== id)), [])
  const notify = useCallback((text: string, tone: NoticeTone = 'info', action?: NoticeAction) => {
    const id = Date.now() + Math.random()
    setNotices((n) => [...n.slice(-2), { id, text, tone, action }])
    setTimeout(() => dismiss(id), tone === 'error' || action ? NOTICE_MS.long : NOTICE_MS.plain)
  }, [dismiss])
  const api = useMemo(() => ({ notify }), [notify])
  return (
    <NoticeContext.Provider value={api}>
      {children}
      <div aria-live="polite"
           className="notices pointer-events-none fixed inset-x-0 bottom-[calc(5.25rem+env(safe-area-inset-bottom))] z-50 flex flex-col items-center gap-2 px-4 md:inset-x-auto md:right-6 md:bottom-6 md:items-end">
        {notices.map((n) => (
          <div key={n.id} role="status" data-tone={n.tone}
               className={`pointer-events-auto flex w-full max-w-md animate-rise items-center gap-2.5 rounded-card bg-ink py-2 pl-4 text-body text-surface shadow-float md:w-auto ${n.action ? 'pr-2' : 'pr-4'}`}>
            {n.tone === 'error' ? <AlertIcon size={18} className="shrink-0 text-negative" />
              : n.tone === 'success' ? <CheckIcon size={18} className="shrink-0 text-positive" /> : null}
            <span className="min-w-0 flex-1 py-1">{n.text}</span>
            {n.action ? (
              <button type="button" aria-label={n.action.name ?? n.action.label}
                      onClick={() => { dismiss(n.id); n.action!.run() }}
                      className="hit min-h-9 shrink-0 rounded-full bg-surface/15 px-3.5 text-body font-semibold text-surface transition-colors hover:bg-surface/25 active:bg-surface/30">
                {n.action.label}
              </button>
            ) : null}
          </div>
        ))}
      </div>
    </NoticeContext.Provider>
  )
}

export function useNotice(): NoticeApi {
  return useContext(NoticeContext)
}
