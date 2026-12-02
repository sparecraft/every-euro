// Upcoming occurrences of scheduled transactions, computed in the app from next_date, frequency and
// day_of_month exactly as the database's private.schedule_next() does (data-model.md §4
// "Scheduled transactions"): the weekly ones add 7, 14 or 28 days; the monthly ones aim for their
// day of the month, which falls on a shorter month's last day and comes back (the 31st, 30 April,
// the 31st). Dates are calendar dates; no time of day, so a DST change moves nothing.
// An occurrence is not a transaction: these feed the registers' Upcoming rows, the category
// detail's line and the Scheduled page, never a budget number.
import { MONTHLY, type Frequency, type Scheduled } from '../api/scheduled'
import { addMonths, dayLabel, monthOf, type IsoDate, type Month } from '../lib/dates'

const utc = (d: IsoDate) => {
  const [y, m, day] = d.split('-').map(Number) as [number, number, number]
  return new Date(Date.UTC(y, m - 1, day))
}
const iso = (t: Date) => t.toISOString().slice(0, 10)

export function addDays(date: IsoDate, n: number): IsoDate {
  const t = utc(date)
  t.setUTCDate(t.getUTCDate() + n)
  return iso(t)
}

/** Days from a to b (b − a). */
export function daysBetween(a: IsoDate, b: IsoDate): number {
  return Math.round((utc(b).getTime() - utc(a).getTime()) / 86_400_000)
}

export function daysInMonth(month: Month): number {
  const [y, m] = month.split('-').map(Number) as [number, number]
  return new Date(Date.UTC(y, m, 0)).getUTCDate()
}

/** Day `day` of the month, or the month's last day when it is shorter. */
export function dayIn(month: Month, day: number): IsoDate {
  return `${month}-${String(Math.min(day, daysInMonth(month))).padStart(2, '0')}`
}

const MONTHS: Partial<Record<Frequency, number>> = {
  monthly: 1, every_2_months: 2, every_3_months: 3, every_6_months: 6, yearly: 12,
}
const DAYS: Partial<Record<Frequency, number>> = { weekly: 7, every_2_weeks: 14, every_4_weeks: 28 }

/** The occurrence after `date`; null for once. `day` is the day a monthly-type schedule aims for (else the date's own). */
export function nextOccurrence(date: IsoDate, frequency: Frequency, day: number | null = null): IsoDate | null {
  const days = DAYS[frequency]
  if (days) return addDays(date, days)
  const months = MONTHS[frequency]
  if (!months) return null
  return dayIn(addMonths(monthOf(date), months), day ?? Number(date.slice(8, 10)))
}

/** The day a monthly-type schedule starting on `date` aims for (null for the others). */
export function dayOfMonthFor(date: IsoDate, frequency: Frequency): number | null {
  return MONTHLY.has(frequency) ? Number(date.slice(8, 10)) : null
}

/**
 * The first occurrence after both `date` and `after` (today): where a schedule starts when a
 * transaction dated `date` repeats. A row dated today repeats from its next occurrence; one dated in
 * the past never makes the nightly run enter the occurrences in between. Null for once.
 */
export function firstAfter(date: IsoDate, frequency: Frequency, after: IsoDate): IsoDate | null {
  const day = dayOfMonthFor(date, frequency)
  let d: IsoDate | null = nextOccurrence(date, frequency, day)
  for (let i = 0; d !== null && d <= after && i < 2000; i++) d = nextOccurrence(d, frequency, day)
  return d
}

/** A schedule's occurrences from its next date through `until`, at most `max`. */
export function occurrencesThrough(s: Pick<Scheduled, 'next_date' | 'frequency' | 'day_of_month'>, until: IsoDate, max = 60): IsoDate[] {
  const out: IsoDate[] = []
  let d: IsoDate | null = s.next_date
  while (d !== null && d <= until && out.length < max) {
    out.push(d)
    d = nextOccurrence(d, s.frequency, s.day_of_month)
  }
  return out
}

/** Upcoming rows reach this many days ahead. */
export const UPCOMING_DAYS = 30

/** One upcoming occurrence as a register shows it: from one account's side. */
export interface Upcoming {
  key: string
  schedule: Scheduled
  date: IsoDate
  /** the schedule's next occurrence: the one Enter now and Skip act on */
  isNext: boolean
  /** the account whose register shows it (the other account of a transfer has its own row) */
  accountId: string
  accountName: string
  currency: string
  /** signed, from this account's side, its currency */
  amount: number
  /** the payee, or "To/From <account>" for a transfer */
  title: string
  /** the category, a transfer's other account, or nothing */
  detail: string | null
}

/** A transfer schedule from its other account's side: the amount that moves there, signed. */
function otherSideAmount(s: Scheduled): number {
  const magnitude = s.transfer_amount ?? Math.abs(s.amount)
  return s.amount < 0 ? magnitude : -magnitude
}

/** The rows a schedule shows in one account's register (its own, and a transfer's other side). */
export function sidesOf(s: Scheduled, accountIds: ReadonlySet<string>): Omit<Upcoming, 'key' | 'date' | 'isNext'>[] {
  const out: Omit<Upcoming, 'key' | 'date' | 'isNext'>[] = []
  const transfer = s.transfer_account_id !== null
  if (accountIds.has(s.account_id)) {
    out.push({
      schedule: s, accountId: s.account_id, accountName: s.account_name, currency: s.account_currency, amount: s.amount,
      title: transfer ? `${s.amount < 0 ? 'To' : 'From'} ${s.transfer_account_name ?? 'another account'}` : s.payee_name ?? 'No payee',
      detail: transfer ? (s.on_budget && !s.transfer_on_budget ? s.category_name : 'Transfer') : s.category_name,
    })
  }
  if (transfer && accountIds.has(s.transfer_account_id!)) {
    const amount = otherSideAmount(s)
    out.push({
      schedule: s, accountId: s.transfer_account_id!, accountName: s.transfer_account_name ?? 'Another account',
      currency: s.transfer_account_currency ?? s.account_currency, amount,
      title: `${amount < 0 ? 'To' : 'From'} ${s.account_name}`,
      detail: s.transfer_on_budget && !s.on_budget ? s.category_name : 'Transfer',
    })
  }
  return out
}

/**
 * The occurrences due through today + UPCOMING_DAYS (an overdue one too) of the schedules that
 * touch the given accounts, soonest first: paused schedules and those of closed accounts are left
 * out, since the nightly run enters neither.
 */
export function upcomingFor(schedules: Scheduled[], accountIds: ReadonlySet<string>, today: IsoDate,
                            days = UPCOMING_DAYS): Upcoming[] {
  const until = addDays(today, days)
  const out: Upcoming[] = []
  for (const s of schedules) {
    if (s.paused || s.account_closed) continue
    const sides = sidesOf(s, accountIds)
    if (sides.length === 0) continue
    occurrencesThrough(s, until).forEach((date, i) => {
      for (const side of sides) out.push({ ...side, key: `${s.id}:${side.accountId}:${date}`, date, isNext: i === 0 })
    })
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.title.localeCompare(b.title) || a.key.localeCompare(b.key))
}

/** One occurrence in a category's month, from the on-budget side, signed. */
export interface CategoryUpcoming {
  key: string
  date: IsoDate
  amount: number
  currency: string
  /** the payee, or the transfer's other account */
  who: string
}

/** A schedule's occurrences in `month` that land in `categoryId` (not paused; on or after today). */
export function upcomingInCategory(schedules: Scheduled[], categoryId: string, month: Month, today: IsoDate): CategoryUpcoming[] {
  const from = `${month}-01`
  const until = dayIn(month, 31)
  const out: CategoryUpcoming[] = []
  for (const s of schedules) {
    if (s.paused || s.account_closed || s.category_id !== categoryId) continue
    // the on-budget side carries the category (a transfer to or from an off-budget account)
    const ownSide = s.transfer_account_id === null || s.on_budget
    const amount = ownSide ? s.amount : otherSideAmount(s)
    const currency = ownSide ? s.account_currency : s.transfer_account_currency ?? s.account_currency
    const who = s.transfer_account_id === null ? s.payee_name ?? 'No payee'
      : ownSide ? s.transfer_account_name ?? 'Transfer' : s.account_name
    for (const date of occurrencesThrough(s, until)) {
      if (date >= from && date >= today) out.push({ key: `${s.id}:${date}`, date, amount, currency, who })
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.who.localeCompare(b.who))
}

// Words -----------------------------------------------------------------------------------------

const FREQUENCY_WORDS: Record<Frequency, string> = {
  once: 'Once', weekly: 'Every week', every_2_weeks: 'Every 2 weeks', every_4_weeks: 'Every 4 weeks', monthly: 'Every month',
  every_2_months: 'Every 2 months', every_3_months: 'Every 3 months', every_6_months: 'Every 6 months', yearly: 'Every year',
}

/** "Every month", "Every 2 weeks", "Once". */
export function frequencyLabel(f: Frequency): string {
  return FREQUENCY_WORDS[f]
}

/** 1st, 2nd, 3rd, 4th … 31st. */
export function ordinal(n: number): string {
  const tens = n % 100
  const suffix = tens >= 11 && tens <= 13 ? 'th' : n % 10 === 1 ? 'st' : n % 10 === 2 ? 'nd' : n % 10 === 3 ? 'rd' : 'th'
  return `${n}${suffix}`
}

const weekdays = new Intl.DateTimeFormat('en-IE', { weekday: 'long', timeZone: 'UTC' })
const shortWeekdays = new Intl.DateTimeFormat('en-IE', { weekday: 'short', timeZone: 'UTC' })
const shortMonths = new Intl.DateTimeFormat('en-IE', { month: 'short', timeZone: 'UTC' })
const longDays = new Intl.DateTimeFormat('en-IE', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })

/** "Every month on the 31st", "Every 2 weeks on Friday", "Once". */
export function cadence(s: Pick<Scheduled, 'frequency' | 'day_of_month' | 'next_date'>): string {
  if (s.frequency === 'once') return 'Once'
  if (DAYS[s.frequency]) return `${FREQUENCY_WORDS[s.frequency]} on ${weekdays.format(utc(s.next_date))}`
  const day = s.day_of_month ?? Number(s.next_date.slice(8, 10))
  if (s.frequency === 'yearly') return `Every year on ${dayLabel(dayIn(monthOf(s.next_date), day))}`
  return `${FREQUENCY_WORDS[s.frequency]} on the ${ordinal(day)}`
}

/** "Today", "Tomorrow", "Yesterday", else "Fri 30 Oct". */
export function whenLabel(date: IsoDate, today: IsoDate): string {
  const d = daysBetween(today, date)
  if (d === 0) return 'Today'
  if (d === 1) return 'Tomorrow'
  if (d === -1) return 'Yesterday'
  return `${shortWeekdays.format(utc(date))} ${dayLabel(date)}`
}

/** "Today", "Tomorrow", "In 9 days"; "Yesterday", "3 days late" for one the run has not entered. */
export function relativeLabel(date: IsoDate, today: IsoDate): string {
  const d = daysBetween(today, date)
  if (d < -1) return `${-d} days late`
  if (d <= 1) return whenLabel(date, today)
  return `In ${d} days`
}

/** A calendar tile's parts: "30" and "Oct". */
export function tileParts(date: IsoDate): { day: string; month: string } {
  return { day: String(Number(date.slice(8, 10))), month: shortMonths.format(utc(date)) }
}

/** "30 October 2026" */
export function longDate(date: IsoDate): string {
  return longDays.format(utc(date))
}

/** The hint under a Repeat choice: when it comes next, and how a month's end is handled. */
export function repeatHint(nextDate: IsoDate | null, frequency: Frequency, day: number | null, today: IsoDate): string | null {
  if (!nextDate) return null
  const when = whenLabel(nextDate, today)
  if (frequency === 'once') return `Once, ${['Today', 'Tomorrow', 'Yesterday'].includes(when) ? when.toLowerCase() : `on ${when}`}.`
  const then = cadence({ frequency, day_of_month: day, next_date: nextDate })
  const monthEnd = day !== null && day >= 29 && frequency !== 'yearly' ? ' (the last day in shorter months)' : ''
  return `Next: ${when}, then ${then.charAt(0).toLowerCase()}${then.slice(1)}${monthEnd}.`
}
