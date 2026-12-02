import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { coalesce } from './coalesce'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('coalesce', () => {
  test('a burst of triggers runs once, a second after the first', () => {
    const fn = vi.fn()
    const trigger = coalesce(fn, 1000)
    trigger()
    vi.advanceTimersByTime(400)
    trigger()
    trigger()
    expect(fn).not.toHaveBeenCalled()
    vi.advanceTimersByTime(600)
    expect(fn).toHaveBeenCalledTimes(1)
    trigger()
    vi.advanceTimersByTime(1000)
    expect(fn).toHaveBeenCalledTimes(2)
  })

  test('cancel drops a pending run', () => {
    const fn = vi.fn()
    const trigger = coalesce(fn, 1000)
    trigger()
    trigger.cancel()
    vi.advanceTimersByTime(2000)
    expect(fn).not.toHaveBeenCalled()
  })
})
