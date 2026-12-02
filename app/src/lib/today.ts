// Today in Dublin as a value that moves on. A date read once when a screen rendered goes stale
// when the installed app stays open past midnight (an iPhone keeps it alive for days): the next
// transaction would default to yesterday and "this month" would stay last month. Screens that
// need today read it here; it is read again each minute while the app is open and whenever it
// comes back to the foreground, and a screen re-renders only when the date has changed.
import { useSyncExternalStore } from 'react'
import { todayDublin, type IsoDate } from './dates'

const listeners = new Set<() => void>()
let timer: ReturnType<typeof setInterval> | undefined

const tick = () => { for (const l of listeners) l() }
const onVisible = () => { if (document.visibilityState === 'visible') tick() }

function subscribe(notify: () => void): () => void {
  listeners.add(notify)
  if (listeners.size === 1) {
    timer = setInterval(tick, 60_000)
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', tick)
  }
  return () => {
    listeners.delete(notify)
    if (listeners.size === 0) {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', tick)
    }
  }
}

/** Today's date in Europe/Dublin, kept current while the app stays open. */
export function useToday(): IsoDate {
  return useSyncExternalStore(subscribe, () => todayDublin(), () => todayDublin())
}
