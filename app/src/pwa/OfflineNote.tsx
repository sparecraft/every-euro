// The note over a screen that shows what the app already had (Review, Reports) while the phone is
// offline: "Shown as it was at 08:12; it updates when you are back online." (the strip over the
// content already says Offline). The time is the oldest of the screen's loaded queries under
// `prefix` that are on screen (that have an observer). Nothing loaded, no note: the Loading
// placeholder says it then.
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useSyncExternalStore } from 'react'
import { CloudOffIcon } from '../components/icons'
import { keptAt } from '../offline/when'
import { useOnline } from './online'

/** The oldest dataUpdatedAt of the loaded, observed queries under `prefix`; 0 when there is none. */
export function useLoadedAt(prefix: readonly unknown[]): number {
  const cache = useQueryClient().getQueryCache()
  const key = JSON.stringify(prefix)
  const read = useCallback(() => {
    const at = cache.findAll({ queryKey: JSON.parse(key) as unknown[] })
      .filter((q) => q.state.status === 'success' && q.state.dataUpdatedAt > 0 && q.getObserversCount() > 0)
      .map((q) => q.state.dataUpdatedAt)
    return at.length > 0 ? Math.min(...at) : 0
  }, [cache, key])
  return useSyncExternalStore((notify) => cache.subscribe(notify), read, () => 0)
}

export function OfflineNote({ prefix, className = '' }: { prefix: readonly unknown[]; className?: string }) {
  const online = useOnline()
  const at = useLoadedAt(prefix)
  if (online || at === 0) return null
  return (
    <p role="status" data-testid="offline-note"
       className={`flex items-start gap-2 rounded-control bg-ink/[0.055] px-3 py-2 text-footnote text-ink-2 ${className}`}>
      <CloudOffIcon size={15} className="mt-0.5 shrink-0" />
      <span>Shown as it was {keptAt(at)}; it updates when you are back online.</span>
    </p>
  )
}
