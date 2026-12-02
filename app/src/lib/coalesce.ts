// At most one call per window: the first trigger schedules fn after `ms`, later triggers in that
// window join it. Realtime events refetch a budget at most once a second (data-model.md §6).
export interface Coalesced {
  (): void
  cancel(): void
}

export function coalesce(fn: () => void, ms: number): Coalesced {
  let timer: ReturnType<typeof setTimeout> | null = null
  const trigger = (() => {
    if (timer !== null) return
    timer = setTimeout(() => {
      timer = null
      fn()
    }, ms)
  }) as Coalesced
  trigger.cancel = () => {
    if (timer !== null) clearTimeout(timer)
    timer = null
  }
  return trigger
}
