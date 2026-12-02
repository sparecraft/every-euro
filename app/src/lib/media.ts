// Which layout the screen gets (AGENTS.md decision 4: phone first, desktop is the same app with
// more room). Three steps, the same as Tailwind's md and lg:
//   phone    < 768 px   bottom tab bar, lists, bottom sheets
//   tablet   ≥ 768 px   sidebar, the budget as a table, side sheets
//   desktop  ≥ 1024 px  sidebar with accounts, two-pane review and import, a category detail
//                       panel, the register as a keyboard-driven table
// Where only styling differs the components use Tailwind's md:/lg: classes; where the structure
// differs they ask this hook, so one tree is rendered (and tested) at a time. Without
// matchMedia (tests, very old browsers) the layout is the phone's.
import { useSyncExternalStore } from 'react'

export type Breakpoint = 'phone' | 'tablet' | 'desktop'

export const TABLET_QUERY = '(min-width: 768px)'
export const DESKTOP_QUERY = '(min-width: 1024px)'
/** Room for the budget table with its four columns and a detail panel beside it (Tailwind's xl). */
export const PANE_QUERY = '(min-width: 1280px)'

function lists(): MediaQueryList[] {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return []
  return [window.matchMedia(TABLET_QUERY), window.matchMedia(DESKTOP_QUERY)]
}

function subscribe(notify: () => void): () => void {
  const all = lists()
  for (const m of all) m.addEventListener?.('change', notify)
  return () => {
    for (const m of all) m.removeEventListener?.('change', notify)
  }
}

export function currentBreakpoint(): Breakpoint {
  const [tablet, desktop] = lists()
  if (desktop?.matches) return 'desktop'
  if (tablet?.matches) return 'tablet'
  return 'phone'
}

export function useBreakpoint(): Breakpoint {
  return useSyncExternalStore(subscribe, currentBreakpoint, () => 'phone')
}

/** The sidebar layouts (tablet and desktop). */
export function useWide(): boolean {
  return useBreakpoint() !== 'phone'
}

/** Whether one media query matches now, following it as the window changes. */
export function useMatches(query: string): boolean {
  return useSyncExternalStore(
    (notify) => {
      if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {}
      const m = window.matchMedia(query)
      m.addEventListener?.('change', notify)
      return () => m.removeEventListener?.('change', notify)
    },
    () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(query).matches,
    () => false,
  )
}
