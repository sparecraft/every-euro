// "Edit categories" against a mocked client: reordering writes 0, 1, 2 … only where the order
// changed (update_category_group, update_category), a category is renamed, moved and hidden in one
// update_category call, deleting takes two taps and sends where its rows and money go
// (delete_category, delete_category_group; budget-rules.md §10), a refusal is shown in words,
// and adding goes to the categories and category_groups tables. The budget screen opens it.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test, vi } from 'vitest'
import { assignments, BUDGET, categories, categoryMonths, february, groups } from '../test/fixtureA'
import { mockDb, type Responder } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { pick } from '../test/picker'
import { BudgetMonth } from './BudgetMonth'
import { CategoryManager } from './CategoryManager'

function setup(rpc: Record<string, Responder> = {}) {
  const m = mockDb({
    update_category: { data: null }, update_category_group: { data: null },
    delete_category: { data: { category_id: 'fun', moved_to: 'groceries', transactions: 3, lines: 0, assignment_months: 2 } },
    delete_category_group: { data: { group_id: 'g-housing', moved_to: 'g-everyday', categories_moved: 1 } },
    ...rpc,
  }, { 'insert:categories': { data: null }, 'insert:category_groups': { data: null } })
  const onClose = vi.fn()
  renderWithDb(<CategoryManager budgetId={BUDGET} groups={groups} categories={categories} onClose={onClose} />, m)
  return { m, onClose, user: userEvent.setup() }
}

const sheet = () => screen.getByRole('dialog')

describe('CategoryManager', () => {
  test('lists every group and category, Inflow left out', () => {
    setup()
    expect(screen.getByRole('dialog', { name: 'Edit categories' })).toBeTruthy()
    const everyday = screen.getByRole('region', { name: 'Group Everyday' })
    expect(within(everyday).getAllByRole('button', { name: /^Edit category / }).map((b) => b.getAttribute('aria-label')))
      .toEqual(['Edit category Groceries', 'Edit category Eating Out', 'Edit category Fun'])
    expect(screen.queryByRole('button', { name: /Inflow/ })).toBe(null)
    expect((screen.getByRole('button', { name: 'Move Groceries up' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Move Housing down' }) as HTMLButtonElement).disabled).toBe(true)
  })

  test('reordering writes the new order only where it changed', async () => {
    const { m, user } = setup()
    await user.click(screen.getByRole('button', { name: 'Move Groceries down' }))
    await waitFor(() => expect(m.callsTo('update_category')).toHaveLength(2))
    expect(m.callsTo('update_category').map((c) => c.args)).toEqual([
      { p_category: 'eating-out', p_name: null, p_group: null, p_sort_order: 0, p_hidden: null },
      { p_category: 'groceries', p_name: null, p_group: null, p_sort_order: 1, p_hidden: null },
    ])
    await user.click(screen.getByRole('button', { name: 'Move Housing up' }))
    await waitFor(() => expect(m.callsTo('update_category_group')).toHaveLength(2))
    expect(m.callsTo('update_category_group').map((c) => [c.args.p_group, c.args.p_sort_order, c.args.p_name, c.args.p_hidden]))
      .toEqual([['g-housing', 0, null, null], ['g-everyday', 1, null, null]])
  })

  test('a category is renamed, moved to another group and hidden in one call', async () => {
    const { m, user } = setup()
    await user.click(screen.getByRole('button', { name: 'Edit category Fun' }))
    expect(screen.getByRole('dialog', { name: 'Edit category' })).toBeTruthy()
    const name = within(sheet()).getByRole('textbox', { name: 'Category name' })
    await user.clear(name)
    await user.type(name, 'Fun money')
    await user.selectOptions(within(sheet()).getByRole('combobox', { name: 'Group' }), 'g-housing')
    await user.click(within(sheet()).getByRole('checkbox', { name: /Hide this category/ }))
    await user.click(within(sheet()).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('update_category')).toHaveLength(1))
    // it goes to the end of Housing, which holds Rent
    expect(m.callsTo('update_category')[0]!.args).toEqual({
      p_category: 'fun', p_name: 'Fun money', p_group: 'g-housing', p_sort_order: 1, p_hidden: true,
    })
    expect(await screen.findByText('Category saved.')).toBeTruthy()
    expect(screen.getByRole('dialog', { name: 'Edit categories' })).toBeTruthy()
  })

  test('deleting a category takes two taps and sends where its rows and money go', async () => {
    const { m, user } = setup()
    await user.click(screen.getByRole('button', { name: 'Edit category Fun' }))
    await pick(user, within(sheet()).getByRole('combobox', { name: 'Move its transactions and assignments to' }), 'groceries')
    await user.click(within(sheet()).getByRole('button', { name: 'Delete category' }))
    expect(m.callsTo('delete_category')).toEqual([])
    await user.click(within(sheet()).getByRole('button', { name: 'Tap again to delete the category' }))
    await waitFor(() => expect(m.callsTo('delete_category')).toHaveLength(1))
    expect(m.callsTo('delete_category')[0]!.args).toEqual({ p_category: 'fun', p_move_to: 'groceries' })
    expect(await screen.findByText('Fun deleted; its money and rows are in Groceries.')).toBeTruthy()
  })

  test('the database\'s refusal is shown in words and nothing else happens', async () => {
    const { m, user } = setup({
      delete_category: { error: { code: '23514', message: 'Fun has transactions or assignments; choose a category to move them to' } },
    })
    await user.click(screen.getByRole('button', { name: 'Edit category Fun' }))
    await user.click(within(sheet()).getByRole('button', { name: 'Delete category' }))
    await user.click(within(sheet()).getByRole('button', { name: 'Tap again to delete the category' }))
    await waitFor(() => expect(m.callsTo('delete_category')).toHaveLength(1))
    expect(m.callsTo('delete_category')[0]!.args).toEqual({ p_category: 'fun', p_move_to: null })
    expect((await within(sheet()).findByRole('alert')).textContent).toMatch(/choose a category to move them to/)
    expect(within(sheet()).getByRole('button', { name: 'Delete category' })).toBeTruthy()
  })

  test('a group is renamed and hidden; deleting one with categories moves them first', async () => {
    const { m, user } = setup()
    await user.click(screen.getByRole('button', { name: 'Edit group Everyday' }))
    const name = within(sheet()).getByRole('textbox', { name: 'Group name' })
    await user.clear(name)
    await user.type(name, 'Day to day')
    await user.click(within(sheet()).getByRole('checkbox', { name: /Hide this group/ }))
    await user.click(within(sheet()).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('update_category_group')).toHaveLength(1))
    expect(m.callsTo('update_category_group')[0]!.args).toEqual({ p_group: 'g-everyday', p_name: 'Day to day', p_sort_order: null, p_hidden: true })

    await user.click(await screen.findByRole('button', { name: 'Edit group Housing' }))
    expect((within(sheet()).getByRole('combobox', { name: 'Move its categories to' }) as HTMLSelectElement).value).toBe('g-everyday')
    await user.click(within(sheet()).getByRole('button', { name: 'Delete group' }))
    await user.click(within(sheet()).getByRole('button', { name: 'Tap again to delete the group' }))
    await waitFor(() => expect(m.callsTo('delete_category_group')).toHaveLength(1))
    expect(m.callsTo('delete_category_group')[0]!.args).toEqual({ p_group: 'g-housing', p_move_to: 'g-everyday' })
  })

  test('adding a category to a group and a new group', async () => {
    const { m, user } = setup()
    const everyday = screen.getByRole('region', { name: 'Group Everyday' })
    await user.type(within(everyday).getByRole('textbox', { name: 'New category in Everyday' }), 'Gifts')
    await user.click(within(everyday).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(m.callsTo('categories', 'insert')).toHaveLength(1))
    expect(m.callsTo('categories', 'insert')[0]!.args.values).toEqual({ budget_id: BUDGET, group_id: 'g-everyday', name: 'Gifts', sort_order: 3 })
    await user.type(screen.getByRole('textbox', { name: 'New group name' }), 'Goals')
    await user.click(screen.getByRole('button', { name: 'Add group' }))
    await waitFor(() => expect(m.callsTo('category_groups', 'insert')).toHaveLength(1))
    expect(m.callsTo('category_groups', 'insert')[0]!.args.values).toEqual({ budget_id: BUDGET, name: 'Goals', sort_order: 2 })
  })

  test('the budget screen opens it, and a category\'s detail opens it on that category', async () => {
    const m = mockDb(
      { budget_months: { data: [february] }, category_months: { data: categoryMonths } },
      { categories: { data: categories }, category_groups: { data: groups }, assignments: { data: assignments }, v_transactions: { data: [] } },
    )
    renderWithDb(<BudgetMonth budgetId={BUDGET} month="2027-02" currentMonth="2027-02" onMonthChange={vi.fn()} />, m)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Budget options' }))
    await user.click(screen.getByRole('menuitem', { name: 'Edit categories' }))
    expect(screen.getByRole('dialog', { name: 'Edit categories' })).toBeTruthy()
    await user.click(within(sheet()).getByRole('button', { name: 'Close' }))
    await user.click(screen.getByRole('button', { name: 'Rent: details' }))
    await user.click(within(screen.getByRole('dialog', { name: 'Rent' })).getByRole('button', { name: 'Edit category Rent' }))
    expect((within(screen.getByRole('dialog', { name: 'Edit category' })).getByRole('textbox', { name: 'Category name' }) as HTMLInputElement).value)
      .toBe('Rent')
  })
})
