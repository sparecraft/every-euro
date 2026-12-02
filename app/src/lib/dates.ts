// Dates are calendar dates in Europe/Dublin, written YYYY-MM-DD; months are YYYY-MM in the app
// and YYYY-MM-01 for the database (CLAUDE.md Conventions, budget-rules.md §0–§1).

export type IsoDate = string // YYYY-MM-DD
export type Month = string // YYYY-MM

const dublin = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Dublin', year: 'numeric', month: '2-digit', day: '2-digit',
})

/** Today's date in Europe/Dublin, whatever the phone's time zone. */
export function todayDublin(now: Date = new Date()): IsoDate {
  const parts = Object.fromEntries(dublin.formatToParts(now).map((p) => [p.type, p.value]))
  return `${parts.year}-${parts.month}-${parts.day}`
}

export function monthOf(date: IsoDate): Month {
  return date.slice(0, 7)
}

export function isMonth(value: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(value)
}

/** The first day of the month, as the engine and assignments store it. */
export function monthStart(month: Month): IsoDate {
  return `${month}-01`
}

export function addMonths(month: Month, n: number): Month {
  const [y, m] = month.split('-').map(Number) as [number, number]
  const index = y * 12 + (m - 1) + n
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`
}

/** Whole months from a to b (b − a). */
export function monthsBetween(a: Month, b: Month): number {
  const [ya, ma] = a.split('-').map(Number) as [number, number]
  const [yb, mb] = b.split('-').map(Number) as [number, number]
  return (yb * 12 + mb) - (ya * 12 + ma)
}

const monthLabels = new Intl.DateTimeFormat('en-IE', { month: 'long', year: 'numeric', timeZone: 'UTC' })
const shortMonths = new Intl.DateTimeFormat('en-IE', { month: 'short', year: 'numeric', timeZone: 'UTC' })
const dayLabels = new Intl.DateTimeFormat('en-IE', { day: 'numeric', month: 'short', timeZone: 'UTC' })
const dayYearLabels = new Intl.DateTimeFormat('en-IE', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })

const utc = (date: IsoDate) => {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number]
  return new Date(Date.UTC(y, m - 1, d))
}

/** "October 2026" */
export function monthLabel(month: Month): string {
  return monthLabels.format(utc(monthStart(month)))
}

const monthNames = new Intl.DateTimeFormat('en-IE', { month: 'long', timeZone: 'UTC' })

/** "October" */
export function monthName(month: Month): string {
  return monthNames.format(utc(monthStart(month)))
}

/** "this month" for the current month, else "in January": what a month's figures are for, in a sentence. */
export function inMonth(month: Month, currentMonth: Month): string {
  return month === currentMonth ? 'this month' : `in ${monthName(month)}`
}

/** "Oct 2026" */
export function shortMonthLabel(month: Month): string {
  return shortMonths.format(utc(monthStart(month)))
}

/** "22 Oct" */
export function dayLabel(date: IsoDate): string {
  return dayLabels.format(utc(date))
}

/** "22 Oct 2026" */
export function dayYearLabel(date: IsoDate): string {
  return dayYearLabels.format(utc(date))
}
