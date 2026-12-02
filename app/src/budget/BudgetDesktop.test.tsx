// The budget month at desktop width: the status strips above one table with group rows (or the
// "All money assigned" chip in the header row), the month at a glance beside it,
// spreadsheet keys between the assigned cells (Tab or Enter saves and opens the next, Shift goes
// back, Escape puts the amount back, the arrow keys move between closed cells), and a selected
// category's detail in the right-hand panel with its own Move money.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { assignments, BUDGET, categories, categoryMonths, february, groups } from '../test/fixtureA'
import { mockDb } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { resetViewport, setViewportWidth } from '../test/viewport'
import { BudgetMonth } from './BudgetMonth'

beforeEach(() => setViewportWidth(1280))
afterEach(() => resetViewport())

function setup(summary = february) {
  const m = mockDb(
    { budget_months: { data: [summary] }, category_months: { data: categoryMonths }, assign: { data: 4 } },
    { categories: { data: categories }, category_groups: { data: groups }, assignments: { data: assignments }, v_transactions: { data: [] } },
  )
  renderWithDb(<BudgetMonth budgetId={BUDGET} month="2027-02" currentMonth="2027-02" onMonthChange={vi.fn()} onUnderfunded={vi.fn()} />, m)
  return { m, user: userEvent.setup() }
}

const cell = (name: string) => screen.findByRole('button', { name: new RegExp(`^Assigned to ${name}:`) })
const input = (name: string) => screen.getByRole('textbox', { name: `Assigned to ${name}` })

describe('the budget month on a desktop', () => {
  test('a table with group rows and columns, and the month at a glance beside it', async () => {
    setup()
    const table = await screen.findByRole('table')
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Category', 'Assigned', 'Activity', 'Available'])
    expect(within(table).getByRole('button', { name: 'Everyday' }).getAttribute('aria-expanded')).toBe('true')
    expect(within(screen.getByRole('complementary', { name: 'Details' })).getByText('At a glance')).toBeTruthy()
  })

  test('narrower than 1280 px the table has the width and a category opens its detail as a sheet', async () => {
    setViewportWidth(1100)
    const { user } = setup()
    const table = await screen.findByRole('table')
    expect(screen.queryByRole('complementary', { name: 'Details' })).toBe(null)
    await user.click(within(table).getAllByRole('button', { name: /: details$/ })[0]!)
    expect(await screen.findByRole('dialog')).toBeTruthy()
    // "+ Transaction" stays in the header row
    expect(screen.getByRole('button', { name: 'Add transaction' }).closest('header')).toBeTruthy()
  })

  test('"+ Transaction" is a button in the header row, beside the month, and opens the add sheet', async () => {
    const { m, user } = setup()
    m.rpc.account_balances = { data: [] }
    const add = await screen.findByRole('button', { name: 'Add transaction' })
    expect(add.closest('header')).toBe(screen.getByRole('heading', { level: 1, name: 'February 2027' }).closest('header'))
    await user.click(add)
    expect(await screen.findByRole('dialog', { name: 'Add transaction' })).toBeTruthy()
  })

  test('the same strips sit above the table', async () => {
    setup()
    const strip = await screen.findByRole('button', { name: '€1,520.00 ready to assign. Assign' })
    expect(strip.compareDocumentPosition(screen.getByRole('table')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByText('All money assigned')).toBe(null)
  })

  test('with every euro assigned the chip sits in the header row, beside the month', async () => {
    setup({ ...february, rta: 0 })
    const chip = await screen.findByRole('status')
    expect(chip.textContent).toBe('All money assigned')
    expect(chip.closest('header')).toBe(screen.getByRole('heading', { level: 1, name: 'February 2027' }).closest('header'))
    expect(screen.queryByRole('list', { name: 'This month needs' })).toBe(null)
  })

  test('Tab and Enter save and open the next cell, Shift+Tab goes back, Escape puts it back', async () => {
    const { m, user } = setup()
    await user.click(await cell('Groceries'))
    await user.clear(input('Groceries'))
    await user.type(input('Groceries'), '350.25')
    await user.keyboard('{Tab}')
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(1))
    expect(m.callsTo('assign')[0]!.args).toMatchObject({ p_category: 'groceries', p_amount: 35025, p_version: 3 })
    expect(document.activeElement).toBe(input('Eating Out'))

    await user.keyboard('20{Enter}')
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(2))
    expect(m.callsTo('assign')[1]!.args).toMatchObject({ p_category: 'eating-out', p_amount: 2000, p_version: null })
    expect(document.activeElement).toBe(input('Fun'))

    await user.keyboard('{Shift>}{Tab}{/Shift}')
    expect(document.activeElement).toBe(input('Eating Out'))
    await user.keyboard('999{Escape}')
    expect(screen.queryByRole('textbox', { name: 'Assigned to Eating Out' })).toBe(null)
    expect(m.callsTo('assign')).toHaveLength(2)
    expect(document.activeElement).toBe(await cell('Eating Out'))

    await user.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(await cell('Fun'))
    await user.keyboard('{ArrowUp}{ArrowUp}')
    expect(document.activeElement).toBe(await cell('Groceries'))
  })

  test('a selected category shows its detail beside the table; its Move money starts from it', async () => {
    const { user } = setup()
    await user.click(await screen.findByRole('button', { name: 'Groceries: details' }))
    const panel = screen.getByRole('complementary', { name: 'Details' })
    expect(within(panel).getByRole('heading', { name: 'Groceries' })).toBeTruthy()
    expect(screen.getByTestId('category-Groceries').getAttribute('aria-selected')).toBe('true')
    await user.click(within(panel).getByRole('button', { name: 'Move money for Groceries' }))
    const dialog = screen.getByRole('dialog', { name: 'Move money' })
    expect(within(dialog).getByRole('combobox', { name: 'From' }).dataset.value).toBe('groceries')
  })
})
