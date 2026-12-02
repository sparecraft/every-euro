// The Undo after every assign and move on the budget screen (the Underfunded list's "+" and the
// cover chooser are in Underfunded.test.tsx): the notice names what it reverts ("Undo: €50.25 to
// Groceries") and puts the previous values back through the same assign() calls, carrying the
// versions the write returned, so the other phone's change in between is refused, not overwritten.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test, vi } from 'vitest'
import { assignments, BUDGET, categories, categoryMonths, february, groups } from '../test/fixtureA'
import { mockDb, type Responder } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { pick } from '../test/picker'
import { BudgetMonth } from './BudgetMonth'
import { assignWords, moveWords } from './useBudget'

const versions: Responder = (args) => ({ data: ({ groceries: 4, 'eating-out': 1, fun: 2 } as Record<string, number>)[String(args.p_category)] ?? 1 })

function setup() {
  const m = mockDb(
    { budget_months: { data: [february] }, category_months: { data: categoryMonths }, assign: versions },
    { categories: { data: categories }, category_groups: { data: groups }, assignments: { data: assignments }, target_snoozes: { data: [] } },
  )
  renderWithDb(<BudgetMonth budgetId={BUDGET} month="2027-02" currentMonth="2027-02" onMonthChange={vi.fn()} onUnderfunded={vi.fn()} />, m)
  return { m, user: userEvent.setup() }
}

async function editAssigned(user: ReturnType<typeof userEvent.setup>, name: string, text: string) {
  await user.click(await screen.findByRole('button', { name: new RegExp(`^Assigned to ${name}:`) }))
  const input = screen.getByRole('textbox', { name: `Assigned to ${name}` })
  await user.clear(input)
  await user.type(input, `${text}{Enter}`)
}

describe('what the notice says', () => {
  test('an assign up or down, and a move between categories or with Ready to Assign', () => {
    expect(assignWords('Home supply', -1599, 2296)).toEqual({ text: 'Assigned €38.95 to Home supply.', undo: '€38.95 to Home supply' })
    expect(assignWords('Groceries', 30000, 25000)).toEqual({ text: 'Took €50.00 back from Groceries.', undo: '€50.00 back from Groceries' })
    expect(moveWords(2000, 'Gifts', 'Fun')).toEqual({ text: 'Moved €20.00 from Gifts to Fun.', undo: '€20.00 from Gifts to Fun' })
    expect(moveWords(2000, null, 'Fun')).toEqual({ text: 'Assigned €20.00 to Fun.', undo: '€20.00 to Fun' })
    // a name's leading emoji stays out of the sentence
    expect(assignWords('🛒 Groceries', 0, 5000)).toEqual({ text: 'Assigned €50.00 to Groceries.', undo: '€50.00 to Groceries' })
    expect(moveWords(2000, '🎁 Gifts', '🇮🇪 Trip home')).toEqual({ text: 'Moved €20.00 from Gifts to Trip home.', undo: '€20.00 from Gifts to Trip home' })
    expect(moveWords(8000, 'Groceries', null)).toEqual({
      text: 'Moved €80.00 from Groceries to Ready to Assign.', undo: '€80.00 from Groceries to Ready to Assign',
    })
  })
})

describe('Undo on the budget screen', () => {
  test('an inline assigned edit: Undo assigns the old amount with the version the edit returned', async () => {
    const { m, user } = setup()
    await editAssigned(user, 'Groceries', '350.25')
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(1))
    expect(await screen.findByText('Assigned €50.25 to Groceries.')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Undo: €50.25 to Groceries' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(2))
    expect(m.callsTo('assign')[1]!.args).toEqual({ p_category: 'groceries', p_month: '2027-02-01', p_amount: 30000, p_version: 4 })
    expect(await screen.findByText('Undone: €50.25 to Groceries.')).toBeTruthy()
    // the notice and its button are gone once used
    expect(screen.queryByRole('button', { name: 'Undo: €50.25 to Groceries' })).toBe(null)
  })

  test('taking money back from a category says so', async () => {
    const { m, user } = setup()
    await editAssigned(user, 'Groceries', '250')
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(1))
    await user.click(await screen.findByRole('button', { name: 'Undo: €50.00 back from Groceries' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(2))
    expect(m.callsTo('assign')[1]!.args).toMatchObject({ p_category: 'groceries', p_amount: 30000, p_version: 4 })
  })

  test('the Move money sheet: Undo moves the amount back, two assign() calls with the versions the move left', async () => {
    const { m, user } = setup()
    await user.click(await screen.findByRole('button', { name: /^Available in Groceries/ }))
    const dialog = screen.getByRole('dialog', { name: 'Move money' })
    await pick(user, within(dialog).getByRole('combobox', { name: 'From' }), 'groceries')
    await pick(user, within(dialog).getByRole('combobox', { name: 'To' }), 'eating-out')
    await user.type(within(dialog).getByRole('textbox', { name: 'Amount to move' }), '50')
    await user.click(within(dialog).getByRole('button', { name: 'Move' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(2))
    expect(await screen.findByText('Moved €50.00 from Groceries to Eating Out.')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Undo: €50.00 from Groceries to Eating Out' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(4))
    expect(m.callsTo('assign').slice(2).map((c) => c.args)).toEqual([
      { p_category: 'eating-out', p_month: '2027-02-01', p_amount: 0, p_version: 1 },
      { p_category: 'groceries', p_month: '2027-02-01', p_amount: 30000, p_version: 4 },
    ])
  })

  test('an Undo of a move the other phone overtook on one side changes neither side, and says so', async () => {
    const { m, user } = setup()
    await user.click(await screen.findByRole('button', { name: /^Available in Groceries/ }))
    const dialog = screen.getByRole('dialog', { name: 'Move money' })
    await pick(user, within(dialog).getByRole('combobox', { name: 'To' }), 'eating-out')
    await user.type(within(dialog).getByRole('textbox', { name: 'Amount to move' }), '50')
    await user.click(within(dialog).getByRole('button', { name: 'Move' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(2))
    // Groceries changed on the other phone after the move: its half of the Undo is refused
    m.rpc.assign = (args) => args.p_category === 'groceries'
      ? { error: { code: 'EE409', message: 'this assignment changed since it was read' } }
      : { data: 7 }
    await user.click(await screen.findByRole('button', { name: 'Undo: €50.00 from Groceries to Eating Out' }))
    expect(await screen.findByText(/changed on the other phone a moment ago, so it was not undone/)).toBeTruthy()
    // Eating Out was put back to what the move left, with the version its own undo returned
    expect(m.callsTo('assign').slice(2).map((c) => c.args)).toEqual([
      { p_category: 'eating-out', p_month: '2027-02-01', p_amount: 0, p_version: 1 },
      { p_category: 'groceries', p_month: '2027-02-01', p_amount: 30000, p_version: 4 },
      { p_category: 'eating-out', p_month: '2027-02-01', p_amount: 5000, p_version: 7 },
    ])
    expect(screen.queryByText(/^Undone/)).toBe(null)
  })

  test('an Undo of a move left half done (both of its halves refused) says so, naming both categories', async () => {
    const { m, user } = setup()
    await user.click(await screen.findByRole('button', { name: /^Available in Groceries/ }))
    const dialog = screen.getByRole('dialog', { name: 'Move money' })
    await pick(user, within(dialog).getByRole('combobox', { name: 'To' }), 'eating-out')
    await user.type(within(dialog).getByRole('textbox', { name: 'Amount to move' }), '50')
    await user.click(within(dialog).getByRole('button', { name: 'Move' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(2))
    // the undo takes the €50.00 out of Eating Out; Groceries then refuses it, and Eating Out refuses being put back
    m.rpc.assign = (args) => args.p_category === 'eating-out' && args.p_version === 1
      ? { data: 7 }
      : { error: { code: 'EE409', message: 'this assignment changed since it was read' } }
    await user.click(await screen.findByRole('button', { name: 'Undo: €50.00 from Groceries to Eating Out' }))
    expect(await screen.findByText('Moved €50.00 from Eating Out, but Groceries refused the change: check both categories.')).toBeTruthy()
    expect(m.callsTo('assign')).toHaveLength(5)
    expect(screen.queryByText(/so it was not undone/)).toBe(null)
  })

  test('a move from Ready to Assign is undone with one assign()', async () => {
    const { m, user } = setup()
    await user.click(await screen.findByRole('button', { name: '€1,520.00 ready to assign. Assign' }))
    const dialog = screen.getByRole('dialog', { name: 'Move money' })
    await pick(user, within(dialog).getByRole('combobox', { name: 'To' }), 'fun')
    await user.type(within(dialog).getByRole('textbox', { name: 'Amount to move' }), '20')
    await user.click(within(dialog).getByRole('button', { name: 'Move' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(1))
    await user.click(await screen.findByRole('button', { name: 'Undo: €20.00 to Fun' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(2))
    expect(m.callsTo('assign')[1]!.args).toEqual({ p_category: 'fun', p_month: '2027-02-01', p_amount: 10000, p_version: 2 })
  })

  test('a refused write offers no Undo', async () => {
    const { m, user } = setup()
    m.rpc.assign = { error: { code: 'EE409', message: 'this assignment changed since it was read' } }
    await editAssigned(user, 'Groceries', '350')
    expect(await screen.findByText(/changed this assignment a moment ago/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Undo/ })).toBe(null)
  })
})
