import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { mockDb } from '../test/mockDb'
import { subscribeToRuns } from './useSyncRunsRealtime'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('Realtime for bank pulls (bank-sync.md §3 step 3)', () => {
  test('listens to the runs of each connection and refetches at most once a second', () => {
    const m = mockDb()
    const onChange = vi.fn()
    const stop = subscribeToRuns(m.db, ['c1', 'c2'], onChange)
    const [channel] = m.channels
    expect(channel!.handlers.map((h) => [h.table, h.filter])).toEqual([['sync_runs', 'connection_id=eq.c1'], ['sync_runs', 'connection_id=eq.c2']])
    for (const h of [...channel!.handlers, ...channel!.handlers]) h.fire()
    vi.advanceTimersByTime(1000)
    expect(onChange).toHaveBeenCalledTimes(1)
    stop()
    expect(channel!.removed).toBe(true)
  })
})
