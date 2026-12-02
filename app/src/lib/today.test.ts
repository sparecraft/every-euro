// useToday: today's Dublin date moves on while the app stays open, on the minute's tick and when
// the app returns to the foreground, across the night the clocks go back.
import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { useToday } from './today'

afterEach(() => vi.useRealTimers())

describe('useToday', () => {
  test('rolls over at Dublin midnight, not UTC midnight', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    // 23:59:30 in Dublin on 24 Oct 2026 (Irish summer time, UTC+1)
    vi.setSystemTime(new Date('2026-10-24T22:59:30Z'))
    const { result } = renderHook(() => useToday())
    expect(result.current).toBe('2026-10-24')
    act(() => { vi.advanceTimersByTime(60_000) })
    expect(result.current).toBe('2026-10-25')
    // the clocks went back at 02:00: 23:30 UTC on the 25th is still the 25th in Dublin
    act(() => { vi.setSystemTime(new Date('2026-10-25T23:30:00Z')); vi.advanceTimersByTime(60_000) })
    expect(result.current).toBe('2026-10-25')
    act(() => { vi.setSystemTime(new Date('2026-10-26T00:00:30Z')); vi.advanceTimersByTime(60_000) })
    expect(result.current).toBe('2026-10-26')
  })

  test('re-reads the date when the app comes back to the foreground', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    vi.setSystemTime(new Date('2026-10-31T12:00:00Z'))
    const { result } = renderHook(() => useToday())
    expect(result.current).toBe('2026-10-31')
    act(() => {
      vi.setSystemTime(new Date('2026-11-01T08:00:00Z'))
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(result.current).toBe('2026-11-01')
  })
})
