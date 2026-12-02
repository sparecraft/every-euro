// Targets on the budget screen (M6; budget-rules.md §13) against a mocked client: each row shows
// the engine's state as a chip and a progress bar (funded green, underfunded amber, overdue red,
// complete grey) with what the month needs; the editor offers the five types in plain words and
// sends set_target() exactly the parameters of the type; delete_target() removes one; the
// Underfunded list assigns the needed amount through assign() with the version read.
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { Target } from '../api/targets'
import type { CategoryMonth } from '../api/types'
import { assignments, BUDGET, categories, categoryMonths, february, groups } from '../test/fixtureA'
import { mockDb, type Responder } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { resetViewport, setViewportWidth } from '../test/viewport'
import { BudgetMonth } from './BudgetMonth'
import { UnderfundedView } from './UnderfundedView'

const withTarget = (id: string, t: Partial<CategoryMonth>) => categoryMonths.map((c) => (c.category_id === id ? { ...c, ...t } : c))
// February of Fixture A with Examples 34 (Groceries, funded), 35 (Fun: 100.00 refill, 60.00 assigned)
// and 40 (Rent as a once target past its month, overdue: nothing asked, 200.00 short); Eating Out complete
let months = withTarget('groceries', { needed: 30000, underfunded: 0, progress: 100, state: 'funded', target_amount: 30000 })
months = months.map((c) => (c.category_id === 'fun' ? { ...c, assigned: 6000, available: 6000, needed: 10000, underfunded: 4000,
  progress: 60, state: 'underfunded', target_amount: 10000 } : c))
months = months.map((c) => (c.category_id === 'rent' ? { ...c, needed: 0, underfunded: 0, progress: 90, state: 'overdue',
  target_amount: 200000, funded: 90000 } : c))
months = months.map((c) => (c.category_id === 'eating-out' ? { ...c, needed: 0, underfunded: 0, progress: 100, state: 'complete' } : c))
const funAssignment = assignments.map((a) => (a.category_id === 'fun' ? { ...a, amount: 6000, version: 2 } : a))

const stored: Target[] = [
  { category_id: 'groceries', type: 'spending_monthly', amount: 30000, mode: 'set_aside', weekday: null, due_month: null, repeat: null,
    created_month: '2027-01-01', linked_account_id: null },
]

function setup(rpc: Record<string, Responder> = {}) {
  const m = mockDb(
    { budget_months: { data: [february] }, category_months: { data: months }, set_target: { data: {} }, delete_target: { data: true },
      assign: { data: 3 }, account_balances: { data: [] }, ...rpc },
    { categories: { data: categories }, category_groups: { data: groups }, assignments: { data: funAssignment }, targets: { data: stored } },
  )
  const onUnderfunded = vi.fn()
  renderWithDb(<BudgetMonth budgetId={BUDGET} month="2027-02" currentMonth="2027-02" onMonthChange={vi.fn()}
                            onUnderfunded={onUnderfunded} />, m)
  return { m, onUnderfunded, user: userEvent.setup() }
}

// on the phone a category opens its detail sheet; the target editor replaces it
async function openEditor(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(await screen.findByRole('button', { name: `${name}: details` }))
  const detail = screen.getByRole('dialog', { name })
  await user.click(within(detail).getByRole('button', { name: /^(Set a target|Edit target)$/ }))
  expect(screen.queryByRole('dialog', { name })).toBe(null)
  return screen.getByRole('dialog', { name: `Target for ${name}` })
}

describe('what each category spent (rules §13 "On the budget screen", 2026-11-01)', () => {
  afterEach(() => resetViewport())
  // February of Fixture A with spending: Fun 35.00 of its 100.00 refill target, Eating Out a weekly 25.00 on
  // Fridays (4 in February) with 60.00 spent, Groceries (no target) 80.00, Rent overspent by 50.00
  const spending = categoryMonths.map((c) => {
    switch (c.category_id) {
      case 'fun': return { ...c, activity: -3500, available: 6500, needed: 10000, underfunded: 0, progress: 100, state: 'funded' as const,
                           target_amount: 10000, funded: 0 }
      case 'eating-out': return { ...c, assigned: 10000, activity: -6000, available: 4000, needed: 10000, underfunded: 0, progress: 100,
                                  state: 'funded' as const, target_amount: 10000, funded: 0 }
      case 'groceries': return { ...c, activity: -8000, available: 47450 }
      case 'rent': return { ...c, activity: -95000, available: -5000 }
      default: return c
    }
  })
  const weekly: Target[] = [
    { category_id: 'fun', type: 'spending_monthly', amount: 10000, mode: 'refill', weekday: null, due_month: null, repeat: null,
      created_month: '2027-01-01', linked_account_id: null },
    { category_id: 'eating-out', type: 'spending_weekly', amount: 2500, mode: 'refill', weekday: 5, due_month: null, repeat: null,
      created_month: '2027-01-01', linked_account_id: null },
  ]
  const render = () => renderWithDb(
    <BudgetMonth budgetId={BUDGET} month="2027-02" currentMonth="2027-02" onMonthChange={vi.fn()} onUnderfunded={vi.fn()} />,
    mockDb({ budget_months: { data: [february] }, category_months: { data: spending } },
           { categories: { data: categories }, category_groups: { data: groups }, assignments: { data: assignments }, targets: { data: weekly } }),
  )

  test('on the phone: what was spent of the target or of what the month had under the name, and the bar', async () => {
    render()
    expect((await screen.findByTestId('target-Fun')).textContent).toBe('Spent €35.00 of €100.00')
    expect(screen.getByTestId('target-Fun').className).toMatch(/text-positive/)
    expect(within(screen.getByTestId('category-Fun')).getByRole('img', { name: '100% of the target, €35.00 spent' })).toBeTruthy()
    // a weekly target's bar has a section per week
    expect(within(screen.getByTestId('category-Eating Out')).getByRole('img').getAttribute('data-sections')).toBe('4')
    // no target: what it spent of what it had, in the secondary ink
    expect(screen.getByTestId('spent-Groceries').textContent).toBe('Spent €80.00 of €554.50')
    expect(screen.getByTestId('spent-Groceries').className).toMatch(/text-ink-2/)
    expect(within(screen.getByTestId('category-Groceries')).getByRole('img', { name: '€80.00 spent of €554.50' })).toBeTruthy()
    // overspent: red
    expect(screen.getByTestId('spent-Rent').textContent).toBe('Overspent €50.00')
    expect(screen.getByTestId('spent-Rent').className).toMatch(/text-negative/)
    expect(within(screen.getByTestId('category-Rent')).getByRole('img', { name: '€950.00 spent, €50.00 overspent' })).toBeTruthy()
  })

  test('on the desktop the words sit beside the name, as YNAB writes them', async () => {
    setViewportWidth(1440)
    render()
    expect((await screen.findByTestId('target-Fun')).textContent).toBe('Funded. Spent €35.00 of €100.00')
    expect(screen.getByTestId('spent-Rent').textContent).toBe('Overspent €50.00. Spent €950.00 of €900.00')
  })

  test('the detail says what was spent of the target', async () => {
    render()
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Fun: details' }))
    expect(within(screen.getByTestId('target-Fun-detail')).getByTestId('spent-Fun-detail').textContent).toBe('Spent €35.00 of €100.00')
  })
})

describe('targets on the budget rows', () => {
  test('each state as a chip with the engine\'s numbers, and a progress bar', async () => {
    const { user, onUnderfunded } = setup()
    const chip = async (name: string) => within(await screen.findByTestId(`target-${name}`))
    expect((await chip('Groceries')).getByText('Funded').getAttribute('data-state')).toBe('funded')
    expect((await chip('Fun')).getByText('€40.00 more needed').getAttribute('data-state')).toBe('underfunded')
    // on the phone the row carries the state under the name and a thin progress line across it
    expect(within(screen.getByTestId('category-Fun')).getByRole('img', { name: '60% of the target' })).toBeTruthy()
    expect((await chip('Rent')).getByText('Overdue: €200.00 short').className).toMatch(/negative/)
    expect((await chip('Eating Out')).getByText('Complete').className).toMatch(/text-ink-2/)
    expect((await chip('Fun')).getByText('€40.00 more needed').className).toMatch(/caution/)
    expect((await chip('Groceries')).getByText('Funded').className).toMatch(/positive/)
    // what the month asks for is in the detail
    await user.click(screen.getByRole('button', { name: 'Fun: details' }))
    expect(within(screen.getByTestId('target-Fun-detail')).getByText('needs €100.00 this month')).toBeTruthy()
    // the big figure is labelled Available; the target's state is the card's chip, as on the row
    expect(within(screen.getByRole('dialog', { name: 'Fun' })).getByText('Available')).toBeTruthy()
    expect(within(screen.getByRole('dialog', { name: 'Fun' })).queryByText('Underfunded')).toBe(null)
    expect(within(screen.getByTestId('target-Fun-detail')).getByText('€40.00 more needed').className).toMatch(/caution/)
    await user.click(within(screen.getByRole('dialog', { name: 'Fun' })).getByRole('button', { name: 'Close' }))
    // the month's underfunded total, Fun 40.00 (overdue Rent asks for nothing), as a strip that opens the list
    await user.click(screen.getByRole('button', { name: 'Targets need €40.00. See' }))
    expect(onUnderfunded).toHaveBeenCalledTimes(1)
    // with targets underfunded, "Assign" on the ready strip opens the same list
    await user.click(screen.getByRole('button', { name: '€1,520.00 ready to assign. Assign' }))
    expect(onUnderfunded).toHaveBeenCalledTimes(2)
  })

  test('a category without a target shows no target, only its bar; no targets strip when nothing is underfunded', async () => {
    const m = mockDb(
      { budget_months: { data: [february] }, category_months: { data: categoryMonths } },
      { categories: { data: categories }, category_groups: { data: groups }, assignments: { data: assignments } },
    )
    renderWithDb(<BudgetMonth budgetId={BUDGET} month="2027-02" currentMonth="2027-02" onMonthChange={vi.fn()} onUnderfunded={vi.fn()} />, m)
    await screen.findByTestId('category-Groceries')
    expect(screen.queryByTestId('target-Groceries')).toBe(null)
    // nothing spent yet: no words, a bar of what it has
    expect(screen.queryByTestId('spent-Groceries')).toBe(null)
    expect(within(screen.getByTestId('category-Groceries')).getByRole('img', { name: '€554.50 available, nothing spent' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Targets need/ })).toBe(null)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Groceries: details' }))
    expect(within(screen.getByRole('dialog', { name: 'Groceries' })).getByRole('button', { name: 'Set a target' })).toBeTruthy()
  })
})

describe('the target editor', () => {
  test('monthly, set aside: the default, in words, with exactly its parameters', async () => {
    const { m, user } = setup()
    const dialog = await openEditor(user, 'Fun')
    await user.type(within(dialog).getByRole('textbox', { name: 'Target amount' }), '100')
    expect(within(dialog).getByRole('radio', { name: 'Set aside another €100.00 each month' })).toBeTruthy()
    await user.click(within(dialog).getByRole('radio', { name: 'Refill up to €100.00 each month' }))
    expect(within(dialog).getByTestId('target-preview').textContent).toBe('Refill up to €100.00 each month')
    await user.click(within(dialog).getByRole('button', { name: 'Set target' }))
    await waitFor(() => expect(m.callsTo('set_target')).toHaveLength(1))
    expect(m.callsTo('set_target')[0]!.args).toEqual({
      p_category: 'fun', p_type: 'spending_monthly', p_amount: 10000, p_mode: 'refill', p_weekday: null, p_due_month: null,
      p_repeat: null, p_linked_account: null,
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
    expect(await screen.findByText('Target for Fun: Refill up to €100.00 each month.')).toBeTruthy()
  })

  test('weekly on a weekday', async () => {
    const { m, user } = setup()
    const dialog = await openEditor(user, 'Eating Out')
    await user.click(within(dialog).getByRole('radio', { name: /Each week/ }))
    await user.type(within(dialog).getByRole('textbox', { name: 'Target amount' }), '50')
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Weekday' }), 'Friday')
    expect(within(dialog).getByTestId('target-preview').textContent).toBe('Set aside another €50.00 each Friday')
    await user.click(within(dialog).getByRole('button', { name: 'Set target' }))
    await waitFor(() => expect(m.callsTo('set_target')).toHaveLength(1))
    expect(m.callsTo('set_target')[0]!.args).toMatchObject({ p_type: 'spending_weekly', p_amount: 5000, p_mode: 'set_aside', p_weekday: 5,
      p_due_month: null, p_repeat: null })
  })

  test('by a month, every year or once', async () => {
    const { m, user } = setup()
    const dialog = await openEditor(user, 'Rent')
    await user.click(within(dialog).getByRole('radio', { name: /By a month/ }))
    await user.type(within(dialog).getByRole('textbox', { name: 'Target amount' }), '1500')
    fireEvent.change(within(dialog).getByLabelText('Due month'), { target: { value: '2027-06' } })
    expect(within(dialog).getByTestId('target-preview').textContent).toBe('€1,500.00 by June 2027, every year')
    await user.click(within(dialog).getByRole('radio', { name: 'Once' }))
    await user.click(within(dialog).getByRole('radio', { name: /Refill: count what is already/ }))
    expect(within(dialog).getByTestId('target-preview').textContent).toBe('€1,500.00 by June 2027, once')
    await user.click(within(dialog).getByRole('button', { name: 'Set target' }))
    await waitFor(() => expect(m.callsTo('set_target')).toHaveLength(1))
    expect(m.callsTo('set_target')[0]!.args).toEqual({
      p_category: 'rent', p_type: 'spending_by_date', p_amount: 150000, p_mode: 'refill', p_weekday: null, p_due_month: '2027-06-01',
      p_repeat: 'once', p_linked_account: null,
    })
  })

  test('a balance, and a balance by a month: no mode, weekday or repeat', async () => {
    const { m, user } = setup()
    const dialog = await openEditor(user, 'Eating Out')
    await user.click(within(dialog).getByRole('radio', { name: /^A balance\s*Build/ }))
    await user.type(within(dialog).getByRole('textbox', { name: 'Target amount' }), '3000')
    expect(within(dialog).getByTestId('target-preview').textContent).toBe('Have a balance of €3,000.00')
    expect(within(dialog).queryByRole('radio', { name: /Set aside/ })).toBe(null)
    await user.click(within(dialog).getByRole('radio', { name: /A balance by a month/ }))
    fireEvent.change(within(dialog).getByLabelText('Due month'), { target: { value: '2027-07' } })
    expect(within(dialog).getByTestId('target-preview').textContent).toBe('Have a balance of €3,000.00 by July 2027')
    await user.click(within(dialog).getByRole('button', { name: 'Set target' }))
    await waitFor(() => expect(m.callsTo('set_target')).toHaveLength(1))
    expect(m.callsTo('set_target')[0]!.args).toEqual({
      p_category: 'eating-out', p_type: 'balance_by_date', p_amount: 300000, p_mode: null, p_weekday: null, p_due_month: '2027-07-01',
      p_repeat: null, p_linked_account: null,
    })
  })

  test('a passed month for a dated target and an empty amount are refused before anything is sent', async () => {
    const { m, user } = setup()
    const dialog = await openEditor(user, 'Fun')
    await user.click(within(dialog).getByRole('button', { name: 'Set target' }))
    expect(within(dialog).getByRole('alert').textContent).toBe('Enter an amount above zero.')
    await user.click(within(dialog).getByRole('radio', { name: /A balance by a month/ }))
    await user.type(within(dialog).getByRole('textbox', { name: 'Target amount' }), '10')
    fireEvent.change(within(dialog).getByLabelText('Due month'), { target: { value: '2027-01' } })
    await user.click(within(dialog).getByRole('button', { name: 'Set target' }))
    expect(within(dialog).getByRole('alert').textContent).toBe('January 2027 has passed; choose this month or a later one.')
    expect(m.callsTo('set_target')).toHaveLength(0)
  })

  test('an existing target opens filled in; the server\'s refusal is shown; Remove takes two taps', async () => {
    const { m, user } = setup({ set_target: { error: { code: '22023', message: 'a spending_monthly target takes a mode (set_aside or refill) and no weekday, due month or repeat' } } })
    const dialog = await openEditor(user, 'Groceries')
    expect((within(dialog).getByRole('textbox', { name: 'Target amount' }) as HTMLInputElement).value).toBe('300.00')
    expect(within(dialog).getByTestId('target-preview').textContent).toBe('Set aside another €300.00 each month')
    expect(within(dialog).getByText(/Counted from January 2027/)).toBeTruthy()
    await user.click(within(dialog).getByRole('button', { name: 'Save target' }))
    expect(await screen.findByText(/A spending_monthly target takes a mode/)).toBeTruthy()
    await user.click(within(dialog).getByRole('button', { name: 'Remove target' }))
    expect(m.callsTo('delete_target')).toHaveLength(0)
    await user.click(within(dialog).getByRole('button', { name: 'Tap again to remove the target' }))
    await waitFor(() => expect(m.callsTo('delete_target')).toHaveLength(1))
    expect(m.callsTo('delete_target')[0]!.args).toEqual({ p_category: 'groceries' })
  })
})

describe('the Underfunded list', () => {
  // Rent as an ordinary underfunded target here, 200.00 short this month
  const listed = months.map((c) => (c.category_id === 'rent' ? { ...c, needed: 20000, underfunded: 20000, state: 'underfunded' as const } : c))
  function underfunded(assignResponder: Responder = { data: 3 }, data = listed) {
    const m = mockDb(
      { budget_months: { data: [february] }, category_months: { data }, assign: assignResponder },
      { categories: { data: categories }, category_groups: { data: groups }, assignments: { data: funAssignment }, targets: { data: [] } },
    )
    renderWithDb(<UnderfundedView budgetId={BUDGET} month="2027-02" />, m)
    return { m, user: userEvent.setup() }
  }

  test('lists only what is underfunded, and one tap assigns what is needed with the version read', async () => {
    const { m, user } = underfunded()
    expect(await screen.findByTestId('underfunded-Fun')).toBeTruthy()
    expect(screen.getByTestId('underfunded-Rent')).toBeTruthy()
    expect(screen.queryByTestId('underfunded-Groceries')).toBe(null)
    expect(screen.getByText('Ready to Assign:')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Assign €40.00 to Fun' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(1))
    expect(m.callsTo('assign')[0]!.args).toEqual({ p_category: 'fun', p_month: '2027-02-01', p_amount: 10000, p_version: 2 })
    await waitFor(() => expect(m.callsTo('category_months').length).toBeGreaterThanOrEqual(2))
  })

  test('Assign all assigns each in turn and stops at the first refusal', async () => {
    const { m, user } = underfunded((args) => (args.p_category === 'rent'
      ? { error: { code: 'EE409', message: 'this assignment changed since it was read' } } : { data: 3 }))
    await user.click(await screen.findByRole('button', { name: 'Assign all: €240.00' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(2))
    expect(m.callsTo('assign').map((c) => [c.args.p_category, c.args.p_amount, c.args.p_version])).toEqual([
      ['fun', 10000, 2], ['rent', 110000, 1],
    ])
    expect(await screen.findByText(/^Assigned €40\.00 to 1 of 2 categories, then one changed on the other phone/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Undo: €40.00 to Fun' })).toBeTruthy()
  })

  test('an overdue once target asks for nothing, so it is not listed (rules §13)', async () => {
    underfunded({ data: 3 }, months)
    expect(await screen.findByTestId('underfunded-Fun')).toBeTruthy()
    expect(screen.queryByTestId('underfunded-Rent')).toBe(null)
    expect(screen.getByRole('button', { name: 'Assign all: €40.00' })).toBeTruthy()
  })

  test('nothing underfunded says so', async () => {
    const m = mockDb(
      { budget_months: { data: [february] }, category_months: { data: categoryMonths } },
      { categories: { data: categories }, category_groups: { data: groups }, assignments: { data: assignments } },
    )
    renderWithDb(<UnderfundedView budgetId={BUDGET} month="2027-02" currentMonth="2027-02" />, m)
    expect(await screen.findByText('Every target is funded this month.')).toBeTruthy()
  })

  test('a later month says which month it asks for (rules §13 Future months: a refill target asks for its whole amount)', async () => {
    const m = mockDb(
      { budget_months: { data: [february] }, category_months: { data: listed } },
      { categories: { data: categories }, category_groups: { data: groups }, assignments: { data: funAssignment }, targets: { data: [] } },
    )
    renderWithDb(<UnderfundedView budgetId={BUDGET} month="2027-02" currentMonth="2026-12" />, m)
    const banner = await screen.findByTestId('underfunded-banner')
    expect(banner.textContent).toContain('more in February.')
    expect(within(screen.getByTestId('underfunded-Rent')).getByText('needs €200.00 in February')).toBeTruthy()
  })
})
