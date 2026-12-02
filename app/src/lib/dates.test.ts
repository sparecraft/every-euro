import { describe, expect, test } from 'vitest'
import { addMonths, dayLabel, dayYearLabel, isMonth, monthLabel, monthsBetween, todayDublin } from './dates'

describe('dates in Europe/Dublin', () => {
  test('today follows Dublin, not the phone or UTC', () => {
    expect(todayDublin(new Date('2026-10-24T23:30:00Z'))).toBe('2026-10-25') // Irish summer time, UTC+1
    expect(todayDublin(new Date('2026-12-31T23:30:00Z'))).toBe('2026-12-31') // winter, UTC+0
    expect(todayDublin(new Date('2027-01-01T00:00:00Z'))).toBe('2027-01-01')
  })

  test('month arithmetic crosses years', () => {
    expect(addMonths('2026-12', 1)).toBe('2027-01')
    expect(addMonths('2027-01', -1)).toBe('2026-12')
    expect(addMonths('2026-10', 12)).toBe('2027-10')
    expect(addMonths('2026-10', -22)).toBe('2024-12')
    expect(monthsBetween('2026-10', '2027-10')).toBe(12)
  })

  test('labels and validation', () => {
    expect(monthLabel('2027-02')).toBe('February 2027')
    expect(dayLabel('2027-02-05')).toBe('5 Feb')
    expect(dayYearLabel('2022-11-18')).toBe('18 Nov 2022')
    expect(isMonth('2027-02')).toBe(true)
    expect(isMonth('2027-13')).toBe(false)
    expect(isMonth('feb')).toBe(false)
  })
})
