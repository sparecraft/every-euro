// Pieces the scheduled screens share: the calendar tile of an occurrence, the Repeat choice of the
// add forms (TransactionForm, TransferForm) with its hint, and what saving a repeat does: the row
// is added first, then a schedule from its next occurrence after today (data-model.md §4
// "Scheduled transactions"), so the nightly run never enters a past the person did not ask for.
// A refused repeat leaves the row saved and says so; trying again never adds the row twice.
import { FREQUENCIES, saveScheduled, type Frequency } from '../api/scheduled'
import type { Db } from '../api/db'
import { Field, Select } from '../components/ui'
import { dayLabel, type IsoDate } from '../lib/dates'
import { messageOf } from '../lib/errors'
import { dayOfMonthFor, firstAfter, frequencyLabel, repeatHint, tileParts } from './occurrences'

/** An occurrence's day as a calendar page: the month above, the day large. */
export function DateTile({ date, muted = false, size = 'md' }: { date: IsoDate; muted?: boolean; size?: 'sm' | 'md' | 'lg' }) {
  const { day, month } = tileParts(date)
  const box = size === 'lg' ? 'size-16 rounded-[16px]' : size === 'sm' ? 'size-10 rounded-[10px]' : 'size-11 rounded-[11px]'
  const num = size === 'lg' ? 'text-large' : size === 'sm' ? 'text-body' : 'text-headline'
  return (
    <span aria-hidden="true"
          className={`grid shrink-0 place-content-center gap-px text-center leading-none ${box} ${muted ? 'bg-sunken' : 'bg-accent-soft'}`}>
      <span className={`text-[0.625rem] font-bold tracking-[0.08em] uppercase ${muted ? 'text-muted' : 'text-accent-ink'}`}>{month}</span>
      <span className={`num font-display font-bold ${num} ${muted ? 'text-ink-2' : 'text-ink'}`}>{day}</span>
    </span>
  )
}

/** The choices of the add forms' Repeat: never, or a frequency (Once is not a repeat of a row added now). */
const REPEATS = FREQUENCIES.filter((f) => f !== 'once')

/** The Repeat field of an add form: none or a frequency, and when it comes next. */
export function RepeatField({ value, onChange, date, today, disabled = false }: {
  value: Frequency | null
  onChange: (f: Frequency | null) => void
  /** the row's date */
  date: IsoDate
  today: IsoDate
  disabled?: boolean
}) {
  const next = value && date ? firstAfter(date, value, today) : null
  const hint = value && next ? repeatHint(next, value, dayOfMonthFor(date, value), today) : undefined
  return (
    <Field label="Repeat" hint={hint ?? undefined}>
      <Select aria-label="Repeat" value={value ?? ''} disabled={disabled}
              onChange={(e) => onChange(e.target.value === '' ? null : e.target.value as Frequency)}>
        <option value="">Never</option>
        {REPEATS.map((f) => <option key={f} value={f}>{frequencyLabel(f)}</option>)}
      </Select>
    </Field>
  )
}

/** What a row added now repeats as. */
export interface RepeatOf {
  budgetId: string
  frequency: Frequency
  accountId: string
  /** the row's date */
  date: IsoDate
  /** signed, the account's currency */
  amount: number
  payee: string | null
  categoryId: string | null
  memo: string | null
  transferAccountId?: string | null
  transferAmount?: number | null
}

/**
 * The schedule of a row just added: from its first occurrence after the row's date and today.
 * Says what happened in a notice: when it comes next, or that the row is saved without its
 * repeat (and why), so the person adds it on the Scheduled page.
 */
export async function saveRepeat(db: Db, r: RepeatOf, today: IsoDate,
                                 notify: (text: string, tone?: 'info' | 'success' | 'error') => void): Promise<void> {
  const next = firstAfter(r.date, r.frequency, today)
  if (!next) return
  try {
    await saveScheduled(db, {
      budgetId: r.budgetId, id: null, version: null, accountId: r.accountId, nextDate: next, frequency: r.frequency,
      amount: r.amount, payee: r.payee, categoryId: r.categoryId, memo: r.memo, transferAccountId: r.transferAccountId ?? null,
      transferAmount: r.transferAmount ?? null, paused: false, dayOfMonth: dayOfMonthFor(r.date, r.frequency),
    })
    notify(`Saved. It repeats ${frequencyLabel(r.frequency).toLowerCase()}; next on ${dayLabel(next)}.`, 'success')
  } catch (e) {
    notify(`Saved, but it does not repeat: ${messageOf(e).replace(/\.?$/, '.')} Add it on the Scheduled page.`, 'error')
  }
}
