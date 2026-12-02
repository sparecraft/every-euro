// Snoozing a target for a month (budget-rules.md §13 "Snooze"; migration 20261023000000) against a
// mocked client. The controls appear only once the database is known to have target_snoozes (the
// draft runs against the live database before the migration is applied: a missing table, 42P01 or
// PostgREST's PGRST205, hides them, and so does a missing snooze_target(), 42883 or PGRST202, at the
// first try). The category detail offers "Snooze" for this month and later ones and says "Snoozed
// for <month> · Unsnooze" while on; a snoozed row shows a muted "Snoozed" chip in place of what it
// would ask, and the month's underfunded figures leave it out; every change leaves an Undo.
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test, vi } from 'vitest'
import type { CategoryMonth } from '../api/types'
import { assignments, BUDGET, categories, categoryMonths, february, groups } from '../test/fixtureA'
import { mockDb, type Responder } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { BudgetMonth } from './BudgetMonth'
import { buildBudgetView } from './model'
import { UnderfundedView } from './UnderfundedView'

// February of Fixture A: Fun a 100.00 refill target with 60.00 assigned (40.00 more needed)
const fun = (t: Partial<CategoryMonth>) => categoryMonths.map((c) => (c.category_id === 'fun'
  ? { ...c, assigned: 6000, available: 6000, needed: 10000, underfunded: 4000, progress: 60, state: 'underfunded' as const,
      target_amount: 10000, funded: 0, ...t } : c))
const underfunded = fun({})
const snoozed = fun({ underfunded: 0, state: 'snoozed' })
const funAssignment = assignments.map((a) => (a.category_id === 'fun' ? { ...a, amount: 6000, version: 2 } : a))

function setup({ months = underfunded, snoozes = { data: [] } as Responder, rpc = {} as Record<string, Responder>,
                 month = '2027-02', currentMonth = '2027-02' } = {}) {
  const m = mockDb(
    { budget_months: { data: [february] }, category_months: { data: months }, snooze_target: { data: true }, ...rpc },
    { categories: { data: categories }, category_groups: { data: groups }, assignments: { data: funAssignment },
      targets: { data: [] }, v_transactions: { data: [] }, target_snoozes: snoozes },
  )
  const onUnderfunded = vi.fn()
  renderWithDb(<BudgetMonth budgetId={BUDGET} month={month} currentMonth={currentMonth} onMonthChange={vi.fn()}
                            onUnderfunded={onUnderfunded} />, m)
  return { m, onUnderfunded, user: userEvent.setup() }
}

/** Lets the answer of the (immediately resolved) support query reach the screen. */
const settle = () => act(() => new Promise((r) => setTimeout(r, 30)))

async function openDetail(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(await screen.findByRole('button', { name: `${name}: details` }))
  return screen.getByRole('dialog', { name })
}

describe('feature detection', () => {
  for (const code of ['42P01', 'PGRST205']) {
    test(`target_snoozes missing (${code}): no snooze controls anywhere`, async () => {
      const { m, user } = setup({ snoozes: { error: { code, message: 'relation "public.target_snoozes" does not exist' } } })
      const detail = await openDetail(user, 'Fun')
      await waitFor(() => expect(m.callsTo('target_snoozes')).toHaveLength(1))
      expect(m.callsTo('target_snoozes')[0]!.args).toMatchObject({ budget_id: BUDGET, limit: 1 })
      await settle()
      expect(within(detail).queryByTestId('snooze-row')).toBe(null)
      expect(within(detail).queryByRole('button', { name: /Snooze/ })).toBe(null)
      // the target itself still shows
      expect(within(detail).getByRole('button', { name: 'Edit target' })).toBeTruthy()
    })
  }

  test('with target_snoozes there, the detail offers Snooze; the support is asked once per budget', async () => {
    const { m, user } = setup()
    const detail = await openDetail(user, 'Fun')
    expect(await within(detail).findByRole('button', { name: 'Snooze the target of Fun for February 2027' })).toBeTruthy()
    await user.click(within(detail).getByRole('button', { name: 'Close' }))
    await openDetail(user, 'Groceries') // no target: nothing to snooze
    expect(screen.queryByTestId('snooze-row')).toBe(null)
    expect(m.callsTo('target_snoozes')).toHaveLength(1)
  })

  for (const code of ['42883', 'PGRST202']) {
    test(`snooze_target() missing (${code}) at the first try: says so and the controls go`, async () => {
      const { m, user } = setup({ rpc: { snooze_target: { error: { code, message: 'Could not find the function public.snooze_target' } } } })
      const detail = await openDetail(user, 'Fun')
      await user.click(await within(detail).findByRole('button', { name: /^Snooze the target of Fun/ }))
      await waitFor(() => expect(m.callsTo('snooze_target')).toHaveLength(1))
      expect(await screen.findByText('Snoozing is not on this server yet; nothing was changed.')).toBeTruthy()
      await waitFor(() => expect(within(detail).queryByTestId('snooze-row')).toBe(null))
    })
  }
})

describe('snoozing from the category detail', () => {
  test('Snooze sends the category and the month; the notice offers an Undo that un-snoozes', async () => {
    const { m, user } = setup()
    const detail = await openDetail(user, 'Fun')
    expect(within(detail).getByText('Not needed in February?')).toBeTruthy()
    expect(within(detail).getByText('It asks again in March.')).toBeTruthy()
    m.rpc.category_months = { data: snoozed }
    await user.click(await within(detail).findByRole('button', { name: 'Snooze the target of Fun for February 2027' }))
    await waitFor(() => expect(m.callsTo('snooze_target')).toHaveLength(1))
    expect(m.callsTo('snooze_target')[0]!.args).toEqual({ p_category: 'fun', p_month: '2027-02-01', p_snoozed: true })
    expect(await screen.findByText('Snoozed Fun for February 2027.')).toBeTruthy()
    // the detail now says so, with the way back
    expect(await within(detail).findByText('Snoozed for February 2027')).toBeTruthy()
    expect(within(detail).getByTestId('target-Fun-detail').textContent).not.toMatch(/needs/)
    await user.click(screen.getByRole('button', { name: 'Undo: snooze of Fun' }))
    await waitFor(() => expect(m.callsTo('snooze_target')).toHaveLength(2))
    expect(m.callsTo('snooze_target')[1]!.args).toEqual({ p_category: 'fun', p_month: '2027-02-01', p_snoozed: false })
    expect(await screen.findByText('Undone: snooze of Fun.')).toBeTruthy()
  })

  test('a snooze the other phone made a moment before changes nothing and offers no Undo', async () => {
    const { m, user } = setup({ rpc: { snooze_target: { data: false } } })
    const detail = await openDetail(user, 'Fun')
    await user.click(await within(detail).findByRole('button', { name: 'Snooze the target of Fun for February 2027' }))
    await waitFor(() => expect(m.callsTo('snooze_target')).toHaveLength(1))
    expect(await screen.findByText('Fun was already snoozed for February 2027.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Undo/ })).toBe(null)
  })

  test('a snoozed month: muted chip on the row, no targets strip, and Unsnooze in the detail', async () => {
    const { m, user } = setup({ months: snoozed })
    const caption = await screen.findByTestId('target-Fun')
    expect(caption.textContent).toBe('Snoozed')
    expect(caption.getAttribute('data-state')).toBe('snoozed')
    expect(caption.className).toMatch(/text-muted/)
    expect(screen.queryByRole('button', { name: /^Targets need/ })).toBe(null)
    expect(within(screen.getByTestId('category-Fun')).getByRole('button', { name: /^Available in Fun: €60\.00\. Move money$/ })).toBeTruthy()
    const detail = await openDetail(user, 'Fun')
    expect(within(within(detail).getByTestId('target-Fun-detail')).getByText('Snoozed').className).toMatch(/text-muted/)
    await user.click(await within(detail).findByRole('button', { name: 'Unsnooze the target of Fun' }))
    await waitFor(() => expect(m.callsTo('snooze_target')).toHaveLength(1))
    expect(m.callsTo('snooze_target')[0]!.args).toEqual({ p_category: 'fun', p_month: '2027-02-01', p_snoozed: false })
    expect(await screen.findByText('Fun asks again for February 2027.')).toBeTruthy()
  })

  test('a month that has passed offers no snooze, but a snooze in it can still be undone', async () => {
    // Rent snoozed in that month too: its Unsnooze shows that snoozing is supported here
    const months = underfunded.map((c) => (c.category_id === 'rent'
      ? { ...c, needed: 90000, underfunded: 0, progress: 100, state: 'snoozed' as const, target_amount: 90000 } : c))
    const { user } = setup({ months, month: '2027-02', currentMonth: '2027-03' })
    const rent = await openDetail(user, 'Rent')
    expect(await within(rent).findByRole('button', { name: 'Unsnooze the target of Rent' })).toBeTruthy()
    await user.click(within(rent).getByRole('button', { name: 'Close' }))
    const detail = await openDetail(user, 'Fun')
    expect(within(detail).getByRole('button', { name: 'Edit target' })).toBeTruthy()
    expect(within(detail).queryByTestId('snooze-row')).toBe(null)
    expect(within(detail).queryByRole('button', { name: /^Snooze/ })).toBe(null)
  })
})

describe('snoozed targets leave the underfunded figures', () => {
  test('the model leaves a snoozed category out of the list and the total, whatever its underfunded says', () => {
    const v = buildBudgetView(groups, categories, fun({ state: 'snoozed' }), funAssignment)
    expect(v.underfunded).toEqual([])
    expect(v.underfundedTotal).toBe(0)
    expect(v.snoozed.map((l) => l.name)).toEqual(['Fun'])
  })

  test('the Underfunded list: "Snooze" on a row snoozes it with an Undo; snoozed ones are listed apart with Unsnooze', async () => {
    const m = mockDb(
      { budget_months: { data: [february] }, category_months: { data: underfunded }, snooze_target: { data: true } },
      { categories: { data: categories }, category_groups: { data: groups }, assignments: { data: funAssignment },
        targets: { data: [] }, target_snoozes: { data: [] } },
    )
    renderWithDb(<UnderfundedView budgetId={BUDGET} month="2027-02" currentMonth="2027-02" />, m)
    const user = userEvent.setup()
    const row = await screen.findByTestId('underfunded-Fun')
    m.rpc.category_months = { data: snoozed }
    await user.click(await within(row).findByRole('button', { name: 'Snooze the target of Fun for February 2027' }))
    await waitFor(() => expect(m.callsTo('snooze_target')).toHaveLength(1))
    expect(m.callsTo('snooze_target')[0]!.args).toEqual({ p_category: 'fun', p_month: '2027-02-01', p_snoozed: true })
    expect(await screen.findByText('Every target is funded this month.')).toBeTruthy()
    const apart = screen.getByRole('region', { name: 'Snoozed for February 2027' })
    expect(within(apart).getByTestId('snoozed-Fun').textContent).toMatch(/Snoozed ·Unsnooze/)
    expect(screen.getByRole('button', { name: 'Undo: snooze of Fun' })).toBeTruthy()
    await user.click(within(apart).getByRole('button', { name: 'Unsnooze the target of Fun' }))
    await waitFor(() => expect(m.callsTo('snooze_target')).toHaveLength(2))
    expect(m.callsTo('snooze_target')[1]!.args).toMatchObject({ p_category: 'fun', p_snoozed: false })
  })

  test('without the table the Underfunded rows have no Snooze', async () => {
    const m = mockDb(
      { budget_months: { data: [february] }, category_months: { data: underfunded } },
      { categories: { data: categories }, category_groups: { data: groups }, assignments: { data: funAssignment },
        targets: { data: [] }, target_snoozes: { error: { code: 'PGRST205', message: 'Could not find the table' } } },
    )
    renderWithDb(<UnderfundedView budgetId={BUDGET} month="2027-02" currentMonth="2027-02" />, m)
    const row = await screen.findByTestId('underfunded-Fun')
    await waitFor(() => expect(m.callsTo('target_snoozes')).toHaveLength(1))
    await settle()
    expect(within(row).queryByRole('button', { name: /Snooze/ })).toBe(null)
  })
})
