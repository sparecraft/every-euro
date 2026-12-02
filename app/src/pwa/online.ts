// Whether the phone is online, as TanStack Query sees it (the browser's online and offline
// events): queries pause while offline and refetch when the connection is back.
import { onlineManager } from '@tanstack/react-query'
import { useSyncExternalStore } from 'react'

export function useOnline(): boolean {
  return useSyncExternalStore(
    (notify) => onlineManager.subscribe(notify),
    () => onlineManager.isOnline(),
    () => true,
  )
}
