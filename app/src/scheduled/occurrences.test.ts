// Occurrences in the app match private.schedule_next() (engine/tests/scheduled.test.ts): every
// frequency, the month-end rule (the 31st falls on a shorter month's last day and comes back), a
// repeat's start after today, the register's rows from each side of a transfer, the category's
// month, and the words.
import { describe, expect, test } from 'vitest'
import type { Frequency } from '../api/scheduled'
import {
  cadence, dayOfMonthFor, firstAfter, nextOccurrence, occurrencesThrough, ordinal, repeatHint, upcomingFor, upcomingInCategory,
  whenLabel,
} from './occurrences'
import { pension, schedule, toSavings } from './testing'

const chain = (date: string, f: Frequency, day: number | null, n: number) => {
  const out = [date]
  for (let i = 1; i < n; i++) out.push(nextOccurrence(out[i - 1]!, f, day)!)
  return out
}

describe('the next occurrence (as private.schedule_next)', () => {
  test.each<[Frequency, string]>([
    ['weekly', '2026-11-06'], ['every_2_weeks', '2026-11-13'], ['every_4_weeks', '2026-11-27'], ['monthly', '2026-11-30'],
    ['every_2_months', '2026-12-30'], ['every_3_months', '2027-01-30'], ['every_6_months', '2027-04-30'], ['yearly', '2027-10-30'],
  ])('%s from Fri 30 Oct 2026 is %s', (f, next) => {
    expect(nextOccurrence('2026-10-30', f, dayOfMonthFor('2026-10-30', f))).toBe(next)
  })

  test('once has no next one', () => {
    expect(nextOccurrence('2026-10-30', 'once')).toBe(null)
    expect(firstAfter('2026-10-30', 'once', '2026-10-30')).toBe(null)
  })

  test('the 31st: the last day of shorter months, and back to the 31st', () => {
    expect(chain('2027-01-31', 'monthly', 31, 5)).toEqual(['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30', '2027-05-31'])
    expect(chain('2027-12-31', 'every_2_months', 31, 3)).toEqual(['2027-12-31', '2028-02-29', '2028-04-30'])
  })

  test('29 February: 28 February in other years, back on the 29th in a leap year', () => {
    expect(chain('2028-02-29', 'yearly', 29, 5)).toEqual(['2028-02-29', '2029-02-28', '2030-02-28', '2031-02-28', '2032-02-29'])
  })

  test('weekly ones count days; a change of clocks moves nothing', () => {
    // 25 October 2026 is the night the clocks go back in Dublin
    expect(chain('2026-10-21', 'weekly', null, 3)).toEqual(['2026-10-21', '2026-10-28', '2026-11-04'])
    expect(chain('2027-03-24', 'every_2_weeks', null, 2)).toEqual(['2027-03-24', '2027-04-07'])
  })

  test('a repeat starts after the row\'s date and today: no past to catch up', () => {
    expect(firstAfter('2026-10-23', 'monthly', '2026-10-23')).toBe('2026-11-23')
    expect(firstAfter('2026-09-05', 'weekly', '2026-10-23')).toBe('2026-10-24')
    expect(firstAfter('2026-08-31', 'monthly', '2026-10-23')).toBe('2026-10-31')
  })

  test('occurrences through a day, from the next date', () => {
    expect(occurrencesThrough(schedule({ next_date: '2027-01-31', day_of_month: 31 }), '2027-04-30'))
      .toEqual(['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30'])
    expect(occurrencesThrough(schedule({ frequency: 'once', day_of_month: null }), '2027-12-31')).toEqual(['2027-03-01'])
  })
})

describe('a register\'s upcoming rows', () => {
  const today = '2027-02-10'
  test('the next 30 days of the account\'s schedules, soonest first; paused and closed ones left out', () => {
    const rows = upcomingFor([
      schedule(), schedule({ id: 's-gym', payee_name: 'Gym', amount: -4000, frequency: 'weekly', day_of_month: null, next_date: '2027-02-12' }),
      schedule({ id: 's-paused', paused: true, next_date: '2027-02-11' }), schedule({ id: 's-closed', account_closed: true }),
      schedule({ id: 's-other', account_id: 'savings' }),
    ], new Set(['current']), today)
    expect(rows.map((r) => [r.date, r.title, r.isNext])).toEqual([
      ['2027-02-12', 'Gym', true], ['2027-02-19', 'Gym', false], ['2027-02-26', 'Gym', false], ['2027-03-01', 'Landlord', true],
      ['2027-03-05', 'Gym', false], ['2027-03-12', 'Gym', false],
    ])
  })

  test('a transfer shows in both registers, each from its own side', () => {
    const s = toSavings()
    expect(upcomingFor([s], new Set(['current']), today).map((r) => [r.title, r.amount, r.detail])).toEqual([['To Savings', -20000, 'Transfer']])
    expect(upcomingFor([s], new Set(['savings']), today).map((r) => [r.title, r.amount, r.detail])).toEqual([['From Current', 20000, 'Transfer']])
    expect(upcomingFor([s], new Set(['current', 'savings']), today)).toHaveLength(2)
  })

  test('to a tracking account: the category on the budget\'s side; the other currency\'s amount on its side', () => {
    const s = toSavings({ transfer_account_id: 'pension', transfer_account_name: 'Pension', transfer_on_budget: false,
      category_id: 'fun', category_name: 'Fun' })
    expect(upcomingFor([s], new Set(['current', pension.account_id]), today).map((r) => [r.accountId, r.detail]))
      .toEqual([['pension', 'Transfer'], ['current', 'Fun']])
    const usd = toSavings({ transfer_account_currency: 'USD', transfer_amount: 21500 })
    expect(upcomingFor([usd], new Set(['savings']), today)[0]).toMatchObject({ amount: 21500, currency: 'USD' })
  })
})

describe('the category detail\'s line', () => {
  test('this month\'s occurrences still to come, in the category', () => {
    const items = upcomingInCategory([
      schedule({ next_date: '2027-02-01' }), schedule({ id: 's-w', frequency: 'weekly', day_of_month: null, next_date: '2027-02-05', payee_name: 'Cleaner', amount: -3000 }),
      schedule({ id: 's-p', paused: true, next_date: '2027-02-20' }), schedule({ id: 's-f', category_id: 'fun', next_date: '2027-02-20' }),
    ], 'rent', '2027-02', '2027-02-10')
    expect(items.map((i) => [i.date, i.who, i.amount])).toEqual([
      ['2027-02-12', 'Cleaner', -3000], ['2027-02-19', 'Cleaner', -3000], ['2027-02-26', 'Cleaner', -3000],
    ])
    expect(upcomingInCategory([schedule()], 'rent', '2027-03', '2027-02-10').map((i) => i.date)).toEqual(['2027-03-01'])
  })

  test('a transfer from a tracking account: from the budget\'s side, named by the other account', () => {
    const s = toSavings({ account_id: 'pension', account_name: 'Pension', on_budget: false, transfer_account_id: 'current',
      transfer_account_name: 'Current', transfer_on_budget: true, category_id: 'inflow', category_name: 'Inflow: Ready to Assign' })
    expect(upcomingInCategory([s], 'inflow', '2027-02', '2027-02-10')).toEqual([
      { key: 's-save:2027-02-15', date: '2027-02-15', amount: 20000, currency: 'EUR', who: 'Pension' },
    ])
  })
})

describe('words', () => {
  test('how it repeats', () => {
    expect(cadence(schedule({ next_date: '2027-04-30', day_of_month: 31 }))).toBe('Every month on the 31st')
    expect(cadence(schedule({ frequency: 'every_2_weeks', day_of_month: null, next_date: '2026-10-30' }))).toBe('Every 2 weeks on Friday')
    expect(cadence(schedule({ frequency: 'yearly', next_date: '2029-02-28', day_of_month: 29 }))).toBe('Every year on 28 Feb')
    expect(cadence(schedule({ frequency: 'once' }))).toBe('Once')
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 31].map(ordinal).join(' ')).toBe('1st 2nd 3rd 4th 11th 12th 13th 21st 22nd 23rd 31st')
  })

  test('when, and the hint under Repeat', () => {
    expect(whenLabel('2026-10-23', '2026-10-23')).toBe('Today')
    expect(whenLabel('2026-10-24', '2026-10-23')).toBe('Tomorrow')
    expect(whenLabel('2026-10-30', '2026-10-23')).toBe('Fri 30 Oct')
    expect(repeatHint('2026-11-23', 'monthly', 23, '2026-10-23')).toBe('Next: Mon 23 Nov, then every month on the 23rd.')
    expect(repeatHint('2026-11-30', 'monthly', 31, '2026-10-23'))
      .toBe('Next: Mon 30 Nov, then every month on the 31st (the last day in shorter months).')
    expect(repeatHint('2026-10-24', 'once', null, '2026-10-23')).toBe('Once, tomorrow.')
  })
})
