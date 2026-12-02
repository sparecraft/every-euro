import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { mockDb } from '../test/mockDb'
import { subscribeToBudget } from './useBudgetRealtime'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('Realtime (data-model.md §6)', () => {
  test('listens to assignments and transactions of one budget and refetches at most once a second', () => {
    const m = mockDb()
    const onChange = vi.fn()
    const stop = subscribeToBudget(m.db, 'b1', onChange)
    const [channel] = m.channels
    expect(channel!.handlers.map((h) => [h.table, h.filter])).toEqual([
      ['assignments', 'budget_id=eq.b1'], ['transactions', 'budget_id=eq.b1'],
    ])
    for (const h of [...channel!.handlers, ...channel!.handlers]) h.fire()
    expect(onChange).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1000)
    expect(onChange).toHaveBeenCalledTimes(1)
    channel!.handlers[0]!.fire()
    stop()
    vi.advanceTimersByTime(1000)
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(channel!.removed).toBe(true)
  })
})
