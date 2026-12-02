// The budget screen against a mocked client: it renders the engine's numbers formatted in
// en-IE, writes assignments through assign() with the version it read, reloads the month on
// EE409, and moves money as two assign() calls that undo the first if the second fails (one when
// Ready to Assign is an end). The status strips open their fixes; with nothing to do the header
// says "All money assigned"; the ⋯ menu edits categories and shows hidden ones.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test, vi } from 'vitest'
import { mockDb, type Responder } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { pick } from '../test/picker'
import { assignments, BUDGET, categories, categoryMonths, february, groups } from '../test/fixtureA'
import { BudgetMonth } from './BudgetMonth'

const conflict = { code: 'EE409', message: 'this assignment changed since it was read (version 4 now, 3 read)' }

function setup(rpcAssign: Responder = { data: 4 }) {
  const m = mockDb(
    { budget_months: { data: [february] }, category_months: { data: categoryMonths }, assign: rpcAssign },
    { categories: { data: categories }, category_groups: { data: groups }, assignments: { data: assignments } },
  )
  const onMonthChange = vi.fn()
  renderWithDb(<BudgetMonth budgetId={BUDGET} month="2027-02" currentMonth="2027-02" onMonthChange={onMonthChange} />, m)
  return { m, onMonthChange, user: userEvent.setup() }
}

async function editAssigned(user: ReturnType<typeof userEvent.setup>, name: string, text: string) {
  await user.click(await screen.findByRole('button', { name: new RegExp(`^Assigned to ${name}:`) }))
  const input = screen.getByRole('textbox', { name: `Assigned to ${name}` })
  await user.clear(input)
  await user.type(input, `${text}{Enter}`)
}

describe('BudgetMonth', () => {
  test('shows Ready to Assign as a strip and every category in en-IE euros, from the server\'s numbers', async () => {
    const { m } = setup()
    const strip = await screen.findByRole('button', { name: '€1,520.00 ready to assign. Assign' })
    expect(within(strip).getByText('€1,520.00')).toBeTruthy()
    expect(screen.queryByText('All money assigned')).toBe(null)
    const groceries = screen.getByTestId('category-Groceries')
    expect(within(groceries).getByRole('button', { name: /^Assigned to Groceries/ }).textContent).toBe('€300.00')
    expect(within(groceries).getByRole('button', { name: /^Available in Groceries/ }).textContent).toBe('€554.50')
    expect(screen.getByRole('heading', { name: 'February 2027' })).toBeTruthy()
    expect(m.callsTo('budget_months')[0]!.args).toEqual({ p_budget: BUDGET, p_from: '2027-02-01', p_to: '2027-02-01' })
    expect(m.callsTo('assignments')[0]!.args).toMatchObject({ budget_id: BUDGET, month: '2027-02-01' })
  })

  test('on the phone a long name takes a second line instead of an ellipsis', async () => {
    setup()
    const details = await screen.findByRole('button', { name: 'Groceries: details' })
    const name = within(details).getByText('Groceries')
    expect(name.className).toContain('line-clamp-2')
    expect(name.className).not.toContain('truncate')
  })

  test('a month that fails to load says so with Try again, never zeros in its place', async () => {
    const m = mockDb(
      { budget_months: { data: [february] }, category_months: { error: { code: '08006', message: 'connection failure' } }, assign: { data: 4 } },
      { categories: { data: categories }, category_groups: { data: groups }, assignments: { data: assignments } },
    )
    renderWithDb(<BudgetMonth budgetId={BUDGET} month="2027-02" currentMonth="2027-02" onMonthChange={vi.fn()} />, m)
    expect(await screen.findByText('February 2027 did not load')).toBeTruthy()
    expect(screen.queryByTestId('category-Groceries')).toBe(null)
    expect(screen.queryByText('All money assigned')).toBe(null)
    m.rpc.category_months = { data: categoryMonths }
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByTestId('category-Groceries')).toBeTruthy()
  })

  test('assigning sends integer cents with the version read, then reloads the month', async () => {
    const { m, user } = setup()
    await editAssigned(user, 'Groceries', '350.25')
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(1))
    expect(m.callsTo('assign')[0]!.args).toEqual({ p_category: 'groceries', p_month: '2027-02-01', p_amount: 35025, p_version: 3 })
    await waitFor(() => expect(m.callsTo('budget_months')).toHaveLength(2))
    expect(m.callsTo('category_months')).toHaveLength(2)
  })

  test('a category with nothing assigned yet sends a null version; an unchanged amount sends nothing', async () => {
    const { m, user } = setup()
    await editAssigned(user, 'Eating Out', '20')
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(1))
    expect(m.callsTo('assign')[0]!.args).toMatchObject({ p_category: 'eating-out', p_amount: 2000, p_version: null })
    await editAssigned(user, 'Rent', '900.00')
    expect(m.callsTo('assign')).toHaveLength(1)
  })

  test('an amount that is not a number stays in the field and sends nothing', async () => {
    const { m, user } = setup()
    await editAssigned(user, 'Fun', '12.345')
    expect(screen.getByRole('textbox', { name: 'Assigned to Fun' }).getAttribute('aria-invalid')).toBe('true')
    expect(m.callsTo('assign')).toHaveLength(0)
  })

  test('EE409: says so, reloads the month and shows the other phone\'s amount', async () => {
    const { m, user } = setup({ error: conflict })
    await screen.findByTestId('category-Groceries')
    // meanwhile the other phone assigned 400.00 to Groceries
    m.rpc.category_months = { data: categoryMonths.map((c) => (c.category_id === 'groceries'
      ? { ...c, assigned: 40000, available: 65450 } : c)) }
    m.tables.assignments = { data: assignments.map((a) => (a.category_id === 'groceries' ? { ...a, amount: 40000, version: 4 } : a)) }
    await editAssigned(user, 'Groceries', '350')
    expect(await screen.findByText(/changed this assignment a moment ago/)).toBeTruthy()
    await waitFor(() => expect(screen.getByRole('button', { name: /^Assigned to Groceries/ }).textContent).toBe('€400.00'))
    expect(m.callsTo('category_months').length).toBeGreaterThanOrEqual(2)
    // the next attempt carries the new version
    m.rpc.assign = { data: 5 }
    await editAssigned(user, 'Groceries', '350')
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(2))
    expect(m.callsTo('assign')[1]!.args).toMatchObject({ p_amount: 35000, p_version: 4 })
  })

  test('move money is two assign() calls with each category\'s version', async () => {
    const { m, user } = setup((args) => ({ data: args.p_category === 'groceries' ? 4 : 1 }))
    await user.click(await screen.findByRole('button', { name: /^Available in Groceries: €554\.50\. Move money$/ }))
    const dialog = screen.getByRole('dialog', { name: 'Move money' })
    await pick(user, within(dialog).getByRole('combobox', { name: 'From' }), 'groceries')
    await pick(user, within(dialog).getByRole('combobox', { name: 'To' }), 'eating-out')
    await user.type(within(dialog).getByRole('textbox', { name: 'Amount to move' }), '50')
    await user.click(within(dialog).getByRole('button', { name: 'Move' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(2))
    expect(m.callsTo('assign').map((c) => c.args)).toEqual([
      { p_category: 'groceries', p_month: '2027-02-01', p_amount: 25000, p_version: 3 },
      { p_category: 'eating-out', p_month: '2027-02-01', p_amount: 5000, p_version: null },
    ])
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
  })

  test('a move whose second half is refused puts the first back and says nothing moved', async () => {
    const { m, user } = setup((args) => (args.p_category === 'groceries' ? { data: 4 } : { error: conflict }))
    await user.click(await screen.findByRole('button', { name: /^Available in Groceries/ }))
    const dialog = screen.getByRole('dialog', { name: 'Move money' })
    await pick(user, within(dialog).getByRole('combobox', { name: 'From' }), 'groceries')
    await pick(user, within(dialog).getByRole('combobox', { name: 'To' }), 'fun')
    await user.type(within(dialog).getByRole('textbox', { name: 'Amount to move' }), '10')
    await user.click(within(dialog).getByRole('button', { name: 'Move' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(3))
    expect(m.callsTo('assign')[2]!.args).toEqual({ p_category: 'groceries', p_month: '2027-02-01', p_amount: 30000, p_version: 4 })
    expect(await screen.findByText(/Nothing moved/)).toBeTruthy()
  })

  test('a move whose second half and its put-back are both refused says it is half done, names both, and reloads', async () => {
    // Groceries gives its €10.00 (version 4), then Fun refuses, then Groceries refuses being put back
    const { m, user } = setup((args) => (args.p_category === 'groceries' && args.p_version === 3 ? { data: 4 } : { error: conflict }))
    await user.click(await screen.findByRole('button', { name: /^Available in Groceries/ }))
    const reads = m.callsTo('budget_months').length
    const dialog = screen.getByRole('dialog', { name: 'Move money' })
    await pick(user, within(dialog).getByRole('combobox', { name: 'From' }), 'groceries')
    await pick(user, within(dialog).getByRole('combobox', { name: 'To' }), 'fun')
    await user.type(within(dialog).getByRole('textbox', { name: 'Amount to move' }), '10')
    await user.click(within(dialog).getByRole('button', { name: 'Move' }))
    expect(await screen.findByText('Moved €10.00 from Groceries, but Fun refused the change: check both categories.')).toBeTruthy()
    expect(m.callsTo('assign').map((c) => [c.args.p_category, c.args.p_amount])).toEqual([
      ['groceries', 29000], ['fun', 11000], ['groceries', 30000],
    ])
    expect(screen.queryByText(/Nothing moved/)).toBe(null)
    expect(screen.queryByRole('button', { name: /^Undo/ })).toBe(null)
    await waitFor(() => expect(m.callsTo('budget_months').length).toBeGreaterThan(reads))
  })

  test('Example 8: February warns that March is over-assigned, and the strip goes there', async () => {
    const m = mockDb(
      { budget_months: (args) => ({ data: [args.p_from === '2027-03-01'
          ? { ...february, month: '2027-03-01', rta: -8000, over_assigned_months: [] }
          : { ...february, rta: 0, over_assigned_months: ['2027-03-01'] }] }),
        category_months: { data: categoryMonths } },
      { categories: { data: categories }, category_groups: { data: groups }, assignments: { data: assignments } },
    )
    const onMonthChange = vi.fn()
    renderWithDb(<BudgetMonth budgetId={BUDGET} month="2027-02" currentMonth="2027-02" onMonthChange={onMonthChange} />, m)
    const strip = await screen.findByRole('button', { name: 'Next month is over-assigned by €80.00. See' })
    expect(screen.queryByText('All money assigned')).toBe(null)
    await userEvent.setup().click(strip)
    expect(onMonthChange).toHaveBeenCalledWith('2027-03')
  })

  test('Example 8 in March: a negative Ready to Assign; Fix takes an assignment back to Ready to Assign', async () => {
    const march = categoryMonths.map((c) => ({ ...c, month: '2027-03-01', ...(c.category_id === 'groceries'
      ? { assigned: 70000, available: 125450 } : {}) }))
    const m = mockDb(
      { budget_months: { data: [{ ...february, month: '2027-03-01', rta: -8000 }] }, category_months: { data: march },
        assign: { data: 2 } },
      { categories: { data: categories }, category_groups: { data: groups },
        assignments: { data: [{ category_id: 'groceries', amount: 70000, version: 1 }] } },
    )
    renderWithDb(<BudgetMonth budgetId={BUDGET} month="2027-03" currentMonth="2027-02" onMonthChange={vi.fn()} />, m)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: "You've assigned €80.00 more than you have. Fix" }))
    const dialog = screen.getByRole('dialog', { name: 'Move money' })
    expect(within(dialog).getByRole('combobox', { name: 'To' }).dataset.value).toBe('ready-to-assign')
    // the field says what Ready to Assign holds
    expect(within(dialog).getByRole('combobox', { name: 'To' }).textContent).toBe('Ready to Assign-€80.00')
    expect((within(dialog).getByRole('textbox', { name: 'Amount to move' }) as HTMLInputElement).value).toBe('80.00')
    await pick(user, within(dialog).getByRole('combobox', { name: 'From' }), 'groceries')
    expect(within(dialog).getByRole('definition').textContent).toBe('€1,174.50')
    await user.click(within(dialog).getByRole('button', { name: 'Move' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(1))
    expect(m.callsTo('assign')[0]!.args).toEqual({ p_category: 'groceries', p_month: '2027-03-01', p_amount: 62000, p_version: 1 })
  })

  test('overspent categories: a red strip whose Fix covers the first one from another category', async () => {
    const m = mockDb(
      { budget_months: { data: [february] },
        category_months: { data: categoryMonths.map((c) => (c.category_id === 'eating-out' ? { ...c, activity: -3000, available: -3000 } : c)) } },
      { categories: { data: categories }, category_groups: { data: groups }, assignments: { data: assignments } },
    )
    renderWithDb(<BudgetMonth budgetId={BUDGET} month="2027-02" currentMonth="2027-02" onMonthChange={vi.fn()} />, m)
    const user = userEvent.setup()
    const list = await screen.findByRole('list', { name: 'This month needs' })
    expect(within(list).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual([
      'Overspent €30.00 in 1 category. Fix', '€1,520.00 ready to assign. Assign',
    ])
    await user.click(within(list).getByRole('button', { name: /^Overspent/ }))
    const dialog = screen.getByRole('dialog', { name: 'Move money' })
    expect(within(dialog).getByRole('combobox', { name: 'To' }).dataset.value).toBe('eating-out')
    expect((within(dialog).getByRole('textbox', { name: 'Amount to move' }) as HTMLInputElement).value).toBe('30.00')
  })

  test('Assign with no target underfunded assigns from Ready to Assign: one assign() call', async () => {
    const { m, user } = setup({ data: 2 })
    await user.click(await screen.findByRole('button', { name: '€1,520.00 ready to assign. Assign' }))
    const dialog = screen.getByRole('dialog', { name: 'Move money' })
    expect(within(dialog).getByRole('combobox', { name: 'From' }).dataset.value).toBe('ready-to-assign')
    await pick(user, within(dialog).getByRole('combobox', { name: 'To' }), 'fun')
    await user.type(within(dialog).getByRole('textbox', { name: 'Amount to move' }), '20')
    await user.click(within(dialog).getByRole('button', { name: 'Move' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(1))
    expect(m.callsTo('assign')[0]!.args).toEqual({ p_category: 'fun', p_month: '2027-02-01', p_amount: 12000, p_version: 1 })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
  })

  test('every euro assigned and nothing to act on: no strips, only the chip (on the phone at the head of the columns)', async () => {
    const m = mockDb(
      { budget_months: { data: [{ ...february, rta: 0 }] }, category_months: { data: categoryMonths } },
      { categories: { data: categories }, category_groups: { data: groups }, assignments: { data: assignments } },
    )
    renderWithDb(<BudgetMonth budgetId={BUDGET} month="2027-02" currentMonth="2027-02" onMonthChange={vi.fn()} />, m)
    const chip = await screen.findByRole('status')
    expect(chip.textContent).toBe('All money assigned')
    // the phone's header row is full with the month and its buttons; the chip leads the column heads
    expect(chip.closest('header')).toBe(null)
    expect(chip.parentElement!.nextElementSibling!.textContent).toBe('AssignedAvailable')
    expect(screen.queryByRole('list', { name: 'This month needs' })).toBe(null)
  })

  test('the ⋯ menu: edit categories, show hidden (remembered), month notes not yet', async () => {
    const m = mockDb(
      { budget_months: { data: [february] }, category_months: { data: categoryMonths } },
      { categories: { data: categories.map((c) => (c.id === 'fun' ? { ...c, hidden: true } : c)) }, category_groups: { data: groups },
        assignments: { data: assignments } },
    )
    renderWithDb(<BudgetMonth budgetId={BUDGET} month="2027-02" currentMonth="2027-02" onMonthChange={vi.fn()} />, m)
    const user = userEvent.setup()
    await screen.findByTestId('category-Groceries')
    expect(screen.queryByTestId('category-Fun')).toBe(null)
    expect(screen.queryByRole('button', { name: 'Edit categories' })).toBe(null)
    await user.click(screen.getByRole('button', { name: 'Budget options' }))
    const menu = screen.getByRole('menu', { name: 'Budget options' })
    expect([...menu.querySelectorAll('[role^="menuitem"]')].map((i) => i.textContent)).toEqual(['Edit categories', 'Show hidden (1)', 'Month notesSoon'])
    expect(within(menu).getByRole('menuitem', { name: /Month notes/ }).getAttribute('aria-disabled')).toBe('true')
    const show = within(menu).getByRole('menuitemcheckbox', { name: 'Show hidden (1)' })
    expect(show.getAttribute('aria-checked')).toBe('false')
    await user.click(show)
    expect(screen.queryByRole('menu')).toBe(null)
    expect(within(screen.getByRole('region', { name: 'Hidden (1)' })).getByTestId('category-Fun')).toBeTruthy()
    expect(localStorage.getItem(`every-euro:show-hidden:${BUDGET}`)).toBe('1')
    await user.click(screen.getByRole('button', { name: 'Budget options' }))
    expect(screen.getByRole('menuitemcheckbox', { name: 'Show hidden (1)' }).getAttribute('aria-checked')).toBe('true')
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).toBe(null)
    localStorage.clear()
  })

  test('month navigation stops twelve months ahead', async () => {
    const m = mockDb(
      { budget_months: { data: [] }, category_months: { data: [] } },
      { categories: { data: categories }, category_groups: { data: groups }, assignments: { data: [] } },
    )
    const onMonthChange = vi.fn()
    renderWithDb(<BudgetMonth budgetId={BUDGET} month="2028-02" currentMonth="2027-02" onMonthChange={onMonthChange} />, m)
    expect((await screen.findByRole('button', { name: 'Next month' })).hasAttribute('disabled')).toBe(true)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Previous month' }))
    expect(onMonthChange).toHaveBeenCalledWith('2028-01')
    expect(await screen.findByText(/Nothing is budgeted before this month/)).toBeTruthy()
  })
})
