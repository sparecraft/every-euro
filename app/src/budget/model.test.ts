import { describe, expect, test } from 'vitest'
import { assignments, categories, categoryMonths, february, groups } from '../test/fixtureA'
import { buildBudgetView, laterOverAssigned, overspentOf, planMove, READY } from './model'

describe('buildBudgetView', () => {
  test('groups the engine\'s numbers by category group, with each assignment\'s version', () => {
    const v = buildBudgetView(groups, categories, categoryMonths, assignments)
    expect(v.groups.map((g) => [g.name, g.categories.map((c) => c.name)])).toEqual([
      ['Everyday', ['Groceries', 'Eating Out', 'Fun']], ['Housing', ['Rent']],
    ])
    const groceries = v.all.find((c) => c.id === 'groceries')
    expect(groceries).toMatchObject({ assigned: 30000, available: 55450, version: 3 })
    expect(v.all.find((c) => c.id === 'eating-out')).toMatchObject({ assigned: 0, version: null })
    expect(v.groups[0]).toMatchObject({ assigned: 40000, available: 65450 })
    expect(v.all.some((c) => c.id === 'inflow')).toBe(false) // never assignable (rules §1)
    expect(v.uncategorised).toBe(null)
  })

  test('hidden categories and groups move to the hidden list; Uncategorised shows when it holds money', () => {
    const v = buildBudgetView(
      [...groups.slice(0, 1), { ...groups[1]!, hidden: true }],
      categories.map((c) => (c.id === 'fun' ? { ...c, hidden: true } : c)),
      categoryMonths.map((m) => (m.category_id === null ? { ...m, activity: -2500, available: -2500 } : m)),
      assignments,
    )
    expect(v.hidden.map((c) => c.name)).toEqual(['Fun', 'Rent'])
    expect(v.groups.map((g) => g.name)).toEqual(['Everyday'])
    expect(v.uncategorised).toEqual({ activity: -2500, available: -2500 })
  })

  test('categories without a group go under Other', () => {
    const v = buildBudgetView([], categories, categoryMonths, assignments)
    expect(v.groups.map((g) => g.name)).toEqual(['Other'])
    expect(v.groups[0]!.categories).toHaveLength(4)
  })
})

describe('what the strips are made of (rules §2)', () => {
  test('the first later month with a negative RTA (Example 8), as a month', () => {
    expect(laterOverAssigned(february)).toBe(null)
    expect(laterOverAssigned({ ...february, over_assigned_months: ['2027-03-01', '2027-05-01'] })).toBe('2027-03')
    expect(laterOverAssigned(null)).toBe(null)
  })

  test('overspending: every category below zero, hidden ones and Uncategorised included, first in screen order', () => {
    const months = categoryMonths.map((m) => (m.category_id === 'fun' ? { ...m, available: -1500 }
      : m.category_id === 'rent' ? { ...m, available: -2000 } : m.category_id === null ? { ...m, available: -500 } : m))
    const v = buildBudgetView([groups[0]!, { ...groups[1]!, hidden: true }], categories, months, assignments)
    expect(overspentOf(v)).toMatchObject({ amount: 4000, count: 3, first: { id: 'fun' } })
    expect(overspentOf(buildBudgetView(groups, categories, categoryMonths, assignments))).toEqual({ amount: 0, count: 0, first: null })
  })

  test('a move needs two different ends and an amount above zero; Ready to Assign can be either end', () => {
    const v = buildBudgetView(groups, categories, categoryMonths, assignments)
    const [a, b] = [v.all[0], v.all[1]]
    expect(planMove(a, b, 100)).toEqual({ ok: true })
    expect(planMove(READY, b, 100)).toEqual({ ok: true })
    expect(planMove(a, READY, 100)).toEqual({ ok: true })
    expect(planMove(READY, READY, 100)).toMatchObject({ ok: false })
    expect(planMove(a, a, 100)).toMatchObject({ ok: false })
    expect(planMove(a, b, 0)).toMatchObject({ ok: false })
    expect(planMove(a, undefined, 100)).toMatchObject({ ok: false })
  })
})
