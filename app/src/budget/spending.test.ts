// The spending bar's parts and words (budget-rules.md §13 "On the budget screen"): what each part
// is as a share of the bar, and what the row says, with and without a target, overspent or not.
import { describe, expect, test } from 'vitest'
import type { CategoryLine, TargetView } from './model'
import { barParts, spendingWords } from './spending'

const target = (t: Partial<TargetView>): TargetView => ({
  state: 'funded', needed: 0, underfunded: 0, progress: 100, amount: 15000, shortfall: 0, dueMonth: null, monthsLeft: null,
  kind: 'spending', sections: 1, ...t,
})
type Line = Pick<CategoryLine, 'activity' | 'available' | 'target'>
const line = (activity: number, available: number, t: Partial<TargetView> | null = null): Line =>
  ({ activity, available, target: t ? target(t) : null })
const rounded = (l: Line) => {
  const p = barParts(l)
  return { spent: Math.round(p.spent), left: Math.round(p.left), over: Math.round(p.over), sections: p.sections }
}

describe('barParts', () => {
  test('a funded spending target: what was spent of it lighter, what is left solid', () => {
    // 150.00 refill, 80.00 spent, 70.00 left
    expect(rounded(line(-8000, 7000, {}))).toEqual({ spent: 53, left: 47, over: 0, sections: 1 })
  })

  test('an underfunded one: spent, then left, then the track for what it still asks', () => {
    // 100.00 target, 60 % funded, 35.00 spent, 25.00 left, 40.00 more needed
    expect(rounded(line(-3500, 2500, { state: 'underfunded', progress: 60, amount: 10000, underfunded: 4000 })))
      .toEqual({ spent: 35, left: 25, over: 0, sections: 1 })
  })

  test('a funded target that carried in more than it asks fills the bar; spending beyond it fills it lighter', () => {
    expect(rounded(line(0, 59000, { amount: 11000 }))).toEqual({ spent: 0, left: 100, over: 0, sections: 1 })
    expect(rounded(line(-30000, 29000, { amount: 11000 }))).toEqual({ spent: 100, left: 0, over: 0, sections: 1 })
  })

  test('a weekly target keeps its sections', () => {
    expect(barParts(line(-20000, 10000, { amount: 30000, sections: 5 })).sections).toBe(5)
  })

  test('overspent: what the money covered lighter, the overspending red', () => {
    // a 100.00 target half funded, 80.00 spent, 30.00 overspent
    expect(rounded(line(-8000, -3000, { state: 'underfunded', progress: 50, amount: 10000 })))
      .toEqual({ spent: 50, left: 0, over: 30, sections: 1 })
    // a 100.00 target with 500.00 carried in and 700.00 spent: the bar is what was spent, 200.00 of it red
    expect(rounded(line(-70000, -20000, { amount: 10000 }))).toEqual({ spent: 71, left: 0, over: 29, sections: 1 })
    // without a target: 35.00 spent of 20.00
    expect(rounded(line(-3500, -1500))).toEqual({ spent: 57, left: 0, over: 43, sections: 1 })
    // overspent with nothing spent (a negative assignment): all red
    expect(rounded(line(0, -1000))).toEqual({ spent: 0, left: 0, over: 100, sections: 1 })
  })

  test('a balance target shows its progress only', () => {
    expect(rounded(line(-1000, 120000, { state: 'on_track', progress: 40, amount: 300000, kind: 'balance' })))
      .toEqual({ spent: 0, left: 40, over: 0, sections: 1 })
  })

  test('without a target the bar is what the month had; empty when it had nothing', () => {
    expect(rounded(line(-52000, 18000))).toEqual({ spent: 74, left: 26, over: 0, sections: 1 })
    expect(rounded(line(0, 0))).toEqual({ spent: 0, left: 0, over: 0, sections: 1 })
    // a refund leaves nothing spent
    expect(rounded(line(1200, 5000))).toEqual({ spent: 0, left: 100, over: 0, sections: 1 })
  })
})

describe('spendingWords', () => {
  const words = (l: Line, short = false, when = 'this month') => spendingWords(l, 'State', { short, when })

  test('a funded spending target says what it spent of the target, as YNAB does', () => {
    expect(words(line(-8315, 6685, {}))).toEqual({ strong: 'Funded.', rest: 'Spent €83.15 of €150.00', tone: 'state' })
    expect(words(line(-8315, 6685, {}), true)).toEqual({ strong: 'Spent €83.15', rest: 'of €150.00', tone: 'state' })
    // nothing spent yet: its state's words
    expect(words(line(0, 15000, {}))).toEqual({ strong: 'State', rest: '', tone: 'state' })
  })

  test('an underfunded one says what it still needs, with the month on the table', () => {
    const l = line(-3676, 2429, { state: 'underfunded', underfunded: 3895, progress: 61, amount: 10000 })
    expect(words(l, false, 'in December')).toEqual({ strong: '€38.95 more needed', rest: 'in December', tone: 'state' })
    expect(words(l, true)).toEqual({ strong: '€38.95 more needed', rest: '', tone: 'state' })
  })

  test('overspent says so, in red, whatever the target', () => {
    expect(words(line(-3500, -1500))).toEqual({ strong: 'Overspent €15.00.', rest: 'Spent €35.00 of €20.00', tone: 'negative' })
    expect(words(line(-3500, -1500, { state: 'snoozed' }), true)).toEqual({ strong: 'Overspent €15.00', rest: '', tone: 'negative' })
    // nothing to compare with: what it spent alone
    expect(words(line(-3500, -3500))).toEqual({ strong: 'Overspent €35.00.', rest: 'Spent €35.00', tone: 'negative' })
  })

  test('without a target: what it spent of what it had, once it spent anything', () => {
    expect(words(line(-52000, 18000))).toEqual({ strong: '', rest: 'Spent €520.00 of €700.00', tone: 'plain' })
    expect(words(line(-52000, 18000), true)).toEqual({ strong: 'Spent €520.00', rest: 'of €700.00', tone: 'plain' })
    expect(words(line(0, 18000))).toBe(null)
    expect(words(line(1200, 5000))).toBe(null)
  })

  test('a balance target and the other states keep their own words', () => {
    expect(words(line(-1000, 120000, { state: 'on_track', progress: 40, amount: 300000, kind: 'balance' })))
      .toEqual({ strong: 'State', rest: '', tone: 'state' })
    expect(words(line(-2000, 0, { state: 'snoozed' }))).toEqual({ strong: 'State', rest: '', tone: 'state' })
  })
})
