// The budget screen's status strips (model.ts statusStrips, StatusStrips.tsx): which strips a
// month's numbers call for, in the order over-assigned, overspent, ready to assign, targets, a
// later month over-assigned, at most three; their words with the amount in tabular figures; and
// the "All money assigned" chip only when Ready to Assign is zero and nothing else needs doing.
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test, vi } from 'vitest'
import { allAssigned, MAX_STRIPS, statusStrips, type MonthStatus } from './model'
import { AllAssignedChip, StatusStrips, stripWords } from './StatusStrips'

const calm: MonthStatus = { rta: 0, overspent: { amount: 0, count: 0 }, underfunded: 0, later: null }
const kinds = (s: Partial<MonthStatus>) => statusStrips({ ...calm, ...s }).map((x) => x.kind)

describe('which strips a month calls for', () => {
  test('nothing to act on and Ready to Assign at zero: no strips, and the month is all assigned', () => {
    expect(statusStrips(calm)).toEqual([])
    expect(allAssigned(0, [])).toBe(true)
  })

  test('money to assign: one green strip with the amount, and the month is not all assigned', () => {
    const strips = statusStrips({ ...calm, rta: 152000 })
    expect(strips).toEqual([{ kind: 'ready', tone: 'positive', amount: 152000 }])
    expect(allAssigned(152000, strips)).toBe(false)
  })

  test('a negative Ready to Assign is red and says how much too much is assigned; never also "ready"', () => {
    expect(statusStrips({ ...calm, rta: -8000 })).toEqual([{ kind: 'over_assigned', tone: 'negative', amount: 8000 }])
  })

  test('overspent categories, underfunded targets and a later over-assigned month each add a strip', () => {
    expect(statusStrips({ ...calm, overspent: { amount: 3000, count: 2 } }))
      .toEqual([{ kind: 'overspent', tone: 'negative', amount: 3000, count: 2 }])
    expect(statusStrips({ ...calm, underfunded: 24000 })).toEqual([{ kind: 'underfunded', tone: 'caution', amount: 24000 }])
    expect(statusStrips({ ...calm, later: { month: '2027-03', rta: -8000 } }))
      .toEqual([{ kind: 'later_over_assigned', tone: 'caution', month: '2027-03', amount: 8000 }])
    // the later month's figure still loading: the strip shows without an amount
    expect(statusStrips({ ...calm, later: { month: '2027-03', rta: null } })[0]!.amount).toBe(null)
  })

  test('priority: over-assigned, overspent, ready, targets, later month', () => {
    const everything = { overspent: { amount: 3000, count: 1 }, underfunded: 24000, later: { month: '2027-03', rta: -100 } }
    expect(kinds({ ...everything, rta: -8000 })).toEqual(['over_assigned', 'overspent', 'underfunded'])
    expect(kinds({ ...everything, rta: 152000 })).toEqual(['overspent', 'ready', 'underfunded'])
    expect(kinds({ ...everything, rta: 0 })).toEqual(['overspent', 'underfunded', 'later_over_assigned'])
    expect(kinds({ rta: 152000, later: { month: '2027-03', rta: -100 } })).toEqual(['ready', 'later_over_assigned'])
  })

  test('never more than three, whatever the month holds', () => {
    expect(MAX_STRIPS).toBe(3)
    expect(kinds({ rta: 5, overspent: { amount: 1, count: 1 }, underfunded: 1, later: { month: '2027-03', rta: -1 } })).toHaveLength(3)
    expect(kinds({ rta: 0, overspent: { amount: 1, count: 1 }, underfunded: 0, later: null })).toHaveLength(1)
  })

  test('the words: the amount set apart, one category or several, next month or its name', () => {
    expect(stripWords({ kind: 'ready', tone: 'positive', amount: 152000 }, '2027-02')).toEqual(['', '€1,520.00', ' ready to assign'])
    expect(stripWords({ kind: 'over_assigned', tone: 'negative', amount: 8000 }, '2027-02').join(''))
      .toBe("You've assigned €80.00 more than you have")
    expect(stripWords({ kind: 'overspent', tone: 'negative', amount: 3000, count: 1 }, '2027-02').join('')).toBe('Overspent €30.00 in 1 category')
    expect(stripWords({ kind: 'overspent', tone: 'negative', amount: 4550, count: 3 }, '2027-02').join('')).toBe('Overspent €45.50 in 3 categories')
    expect(stripWords({ kind: 'underfunded', tone: 'caution', amount: 24000 }, '2027-02').join('')).toBe('Targets need €240.00')
    const later = { kind: 'later_over_assigned', tone: 'caution', amount: 8000, month: '2027-03' } as const
    expect(stripWords(later, '2027-02').join('')).toBe('Next month is over-assigned by €80.00')
    expect(stripWords(later, '2027-01').join('')).toBe('March 2027 is over-assigned by €80.00')
    expect(stripWords({ ...later, amount: null }, '2027-02').join('')).toBe('Next month is over-assigned')
  })
})

describe('the strips on screen', () => {
  test('one button each, most urgent first, with its icon, tone, tabular amount and action', async () => {
    const onAct = vi.fn()
    const strips = statusStrips({ rta: -8000, overspent: { amount: 3000, count: 1 }, underfunded: 24000, later: null })
    render(<StatusStrips strips={strips} month="2027-02" onAct={onAct} />)
    const list = screen.getByRole('list', { name: 'This month needs' })
    const buttons = within(list).getAllByRole('button')
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual([
      "You've assigned €80.00 more than you have. Fix",
      'Overspent €30.00 in 1 category. Fix',
      'Targets need €240.00. See',
    ])
    expect(buttons[0]!.className).toMatch(/bg-negative-soft/)
    expect(buttons[2]!.className).toMatch(/bg-caution-soft/)
    expect(buttons[0]!.querySelector('svg')).toBeTruthy()
    expect(within(buttons[1]!).getByText('€30.00').className).toMatch(/\bnum\b/)
    await userEvent.setup().click(buttons[1]!)
    expect(onAct).toHaveBeenCalledWith(strips[1])
  })

  test('a ready strip is green and says Assign; no strips render nothing', () => {
    const { container, rerender } = render(<StatusStrips strips={statusStrips({ ...calm, rta: 152000 })} month="2027-02" onAct={vi.fn()} />)
    const ready = screen.getByRole('button', { name: '€1,520.00 ready to assign. Assign' })
    expect(ready.className).toMatch(/bg-positive-soft/)
    rerender(<StatusStrips strips={[]} month="2027-02" onAct={vi.fn()} />)
    expect(container.innerHTML).toBe('')
  })

  test('the chip is small, quiet and says so', () => {
    render(<AllAssignedChip />)
    const chip = screen.getByRole('status')
    expect(chip.textContent).toBe('All money assigned')
    expect(chip.className).toMatch(/text-caption/)
    expect(chip.className).toMatch(/text-ink-2/)
  })
})
