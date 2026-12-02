// The Underfunded list (budget-rules.md §2, §13) against a mocked client: a row opens the
// category's detail (the sheet on the phone, the right-hand panel on a desktop) with Move money,
// Edit target and Snooze; "+ €X" assigns straight from Ready to Assign only when it holds X, and
// otherwise opens "Cover €X from…": Ready to Assign, then the categories with money by what they
// have, each one tap (all a source has when it has less, the rest from the next), and last an
// explicit over-assignment. Assign all is off while Ready to Assign is short, and the banner says
// why. Every assign and move leaves an Undo that puts the previous values back with the versions
// the write returned.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test } from 'vitest'
import type { CategoryMonth, MonthSummary } from '../api/types'
import { assignments, BUDGET, categories, categoryMonths, february, groups } from '../test/fixtureA'
import { mockDb, type Responder } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { resetViewport, setViewportWidth } from '../test/viewport'
import { UnderfundedView } from './UnderfundedView'

afterEach(() => resetViewport())

type Patch = Record<string, Partial<CategoryMonth>>
const withMonths = (patch: Patch) => categoryMonths.map((c) => (c.category_id && patch[c.category_id] ? { ...c, ...patch[c.category_id] } : c))
// February of Fixture A: Fun a 100.00 refill target with 60.00 assigned, 40.00 more needed; Eating Out
// holds 15.00 (carried in); Groceries 554.50; Rent 900.00
const FUN = { assigned: 6000, available: 6000, needed: 10000, underfunded: 4000, progress: 60, state: 'underfunded' as const,
  target_amount: 10000, funded: 0 }
const months = withMonths({ fun: FUN, 'eating-out': { carry_in: 1500, available: 1500 } })
const funAssignment = assignments.map((a) => (a.category_id === 'fun' ? { ...a, amount: 6000, version: 2 } : a))
const short: MonthSummary = { ...february, rta: 1000 } // €10.00: less than Fun's €40.00

/** assign() answers with a version per category, as the server would. */
const versions: Responder = (args) => ({ data: ({ groceries: 4, fun: 7, 'eating-out': 2, rent: 5 } as Record<string, number>)[String(args.p_category)] ?? 1 })

function setup(summary: MonthSummary = february, data = months) {
  const m = mockDb(
    { budget_months: { data: [summary] }, category_months: { data }, assign: versions, snooze_target: { data: true } },
    { categories: { data: categories }, category_groups: { data: groups }, assignments: { data: funAssignment },
      targets: { data: [] }, v_transactions: { data: [] }, target_snoozes: { data: [] } },
  )
  renderWithDb(<UnderfundedView budgetId={BUDGET} month="2027-02" currentMonth="2027-02" />, m)
  return { m, user: userEvent.setup() }
}

describe('a row opens the category', () => {
  test('on the phone: the detail sheet, with Move money (into it, the missing amount), Edit target and Snooze', async () => {
    const { user } = setup()
    await user.click(await screen.findByRole('button', { name: 'Fun: details' }))
    const detail = screen.getByRole('dialog', { name: 'Fun' })
    expect(within(detail).getByText('Available')).toBeTruthy()
    expect(within(detail).getByRole('button', { name: 'Edit target' })).toBeTruthy()
    expect(await within(detail).findByRole('button', { name: 'Snooze the target of Fun for February 2027' })).toBeTruthy()
    await user.click(within(detail).getByRole('button', { name: 'Move money for Fun' }))
    const move = screen.getByRole('dialog', { name: 'Move money' })
    expect(within(move).getByRole('combobox', { name: 'To' }).dataset.value).toBe('fun')
    expect((within(move).getByRole('textbox', { name: 'Amount to move' }) as HTMLInputElement).value).toBe('40.00')
  })

  test('tapping anywhere on the row opens it, not only the name', async () => {
    const { user } = setup()
    const row = await screen.findByTestId('underfunded-Fun')
    await user.click(within(row).getByText(/Assigned/))
    expect(screen.getByRole('dialog', { name: 'Fun' })).toBeTruthy()
  })

  test('on a desktop: the right-hand panel, the row marked as selected', async () => {
    setViewportWidth(1280)
    const { user } = setup()
    const panel = await screen.findByRole('complementary', { name: 'Details' })
    expect(within(panel).getByText(/Choose a category/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Fun: details' }))
    expect(within(panel).getByRole('heading', { name: 'Fun' })).toBeTruthy()
    expect(within(panel).getByRole('button', { name: 'Move money for Fun' })).toBeTruthy()
    expect(screen.getByTestId('underfunded-Fun').getAttribute('data-selected')).toBe('true')
    expect(screen.queryByRole('dialog')).toBe(null)
  })

  test('on a desktop narrower than 1280 px the list keeps the width and a row opens its sheet', async () => {
    setViewportWidth(1100)
    const { user } = setup()
    await user.click(await screen.findByRole('button', { name: 'Fun: details' }))
    expect(screen.queryByRole('complementary', { name: 'Details' })).toBe(null)
    expect(screen.getByRole('dialog', { name: 'Fun' })).toBeTruthy()
  })
})

describe('"+ €X" with enough in Ready to Assign', () => {
  test('assigns straight away, and the notice\'s Undo puts the old amount back with the version returned', async () => {
    const { m, user } = setup()
    await user.click(await screen.findByRole('button', { name: 'Assign €40.00 to Fun' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(1))
    expect(m.callsTo('assign')[0]!.args).toEqual({ p_category: 'fun', p_month: '2027-02-01', p_amount: 10000, p_version: 2 })
    expect(screen.queryByRole('dialog')).toBe(null)
    expect(await screen.findByText('Assigned €40.00 to Fun.')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Undo: €40.00 to Fun' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(2))
    expect(m.callsTo('assign')[1]!.args).toEqual({ p_category: 'fun', p_month: '2027-02-01', p_amount: 6000, p_version: 7 })
    expect(await screen.findByText('Undone: €40.00 to Fun.')).toBeTruthy()
  })

  test('an Undo the other phone overtook is refused and says so', async () => {
    const { m, user } = setup()
    await user.click(await screen.findByRole('button', { name: 'Assign €40.00 to Fun' }))
    await screen.findByText('Assigned €40.00 to Fun.')
    m.rpc.assign = { error: { code: 'EE409', message: 'this assignment changed since it was read' } }
    await user.click(screen.getByRole('button', { name: 'Undo: €40.00 to Fun' }))
    expect(await screen.findByText(/changed on the other phone a moment ago, so it was not undone/)).toBeTruthy()
  })

  test('Assign all assigns each in turn, with one Undo for all of them', async () => {
    const data = withMonths({ fun: FUN, rent: { needed: 20000, underfunded: 20000, progress: 81, state: 'underfunded', target_amount: 110000 } })
    const { m, user } = setup(february, data)
    await user.click(await screen.findByRole('button', { name: 'Assign all: €240.00' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(2))
    expect(await screen.findByText('Assigned €240.00 to 2 categories.')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Undo: €240.00 to 2 categories' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(4))
    expect(m.callsTo('assign').slice(2).map((c) => [c.args.p_category, c.args.p_amount, c.args.p_version])).toEqual([
      ['rent', 90000, 5], ['fun', 6000, 7],
    ])
  })

  test('an Undo of Assign all the other phone overtook on one category changes none of them, and says so', async () => {
    const data = withMonths({ fun: FUN, rent: { needed: 20000, underfunded: 20000, progress: 81, state: 'underfunded', target_amount: 110000 } })
    const { m, user } = setup(february, data)
    await user.click(await screen.findByRole('button', { name: 'Assign all: €240.00' }))
    await screen.findByText('Assigned €240.00 to 2 categories.')
    // Fun changed on the other phone after Assign all: its half of the Undo is refused
    m.rpc.assign = (args) => args.p_category === 'fun'
      ? { error: { code: 'EE409', message: 'this assignment changed since it was read' } }
      : { data: 9 }
    await user.click(screen.getByRole('button', { name: 'Undo: €240.00 to 2 categories' }))
    expect(await screen.findByText(/changed on the other phone a moment ago, so it was not undone/)).toBeTruthy()
    // Rent was put back, then given its €200.00 again with the version its own undo returned
    expect(m.callsTo('assign').slice(2).map((c) => [c.args.p_category, c.args.p_amount, c.args.p_version])).toEqual([
      ['rent', 90000, 5], ['fun', 6000, 7], ['rent', 110000, 9],
    ])
  })
})

describe('Assign all stopped partway', () => {
  // in the budget's order: Eating Out €25.00 (assigned €0.00), Fun €40.00 (assigned €60.00), Rent €200.00 (assigned €900.00)
  const three = withMonths({
    fun: FUN, rent: { needed: 20000, underfunded: 20000, progress: 81, state: 'underfunded', target_amount: 110000 },
    'eating-out': { carry_in: 1500, available: 1500, needed: 2500, underfunded: 2500, progress: 0, state: 'underfunded', target_amount: 2500 },
  })
  const refusedAt = (category: string): Responder => (args) => args.p_category === category
    ? { error: { code: 'EE409', message: 'this assignment changed since it was read' } }
    : versions(args)

  test('says how many it assigned before the refusal, with an Undo that puts those back', async () => {
    const { m, user } = setup(february, three)
    m.rpc.assign = refusedAt('rent')
    await user.click(await screen.findByRole('button', { name: 'Assign all: €265.00' }))
    expect(await screen.findByText(
      'Assigned €65.00 to 2 of 3 categories, then one changed on the other phone; the rest were not assigned. The month is reloaded.',
    )).toBeTruthy()
    expect(m.callsTo('assign').map((c) => c.args.p_category)).toEqual(['eating-out', 'fun', 'rent'])
    m.rpc.assign = versions
    await user.click(screen.getByRole('button', { name: 'Undo: €65.00 to 2 categories' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(5))
    // newest first, each with the version Assign all left; Rent was never changed
    expect(m.callsTo('assign').slice(3).map((c) => [c.args.p_category, c.args.p_amount, c.args.p_version])).toEqual([
      ['fun', 6000, 7], ['eating-out', 0, 2],
    ])
    expect(await screen.findByText('Undone: €65.00 to 2 categories.')).toBeTruthy()
  })

  test('the Undo of a partial Assign all is all or nothing too', async () => {
    const { m, user } = setup(february, three)
    m.rpc.assign = refusedAt('rent')
    await user.click(await screen.findByRole('button', { name: 'Assign all: €265.00' }))
    await screen.findByText(/to 2 of 3 categories/)
    m.rpc.assign = refusedAt('eating-out')
    await user.click(screen.getByRole('button', { name: 'Undo: €65.00 to 2 categories' }))
    expect(await screen.findByText(/changed on the other phone a moment ago, so it was not undone/)).toBeTruthy()
    // Fun was put back, then given its €40.00 again with the version its own undo returned
    expect(m.callsTo('assign').slice(3).map((c) => [c.args.p_category, c.args.p_amount, c.args.p_version])).toEqual([
      ['fun', 6000, 7], ['eating-out', 0, 2], ['fun', 10000, 7],
    ])
  })

  test('refused at the first category: nothing was assigned, and there is no Undo', async () => {
    const { m, user } = setup(february, three)
    m.rpc.assign = refusedAt('eating-out')
    await user.click(await screen.findByRole('button', { name: 'Assign all: €265.00' }))
    expect(await screen.findByText(/nothing was assigned/)).toBeTruthy()
    expect(m.callsTo('assign')).toHaveLength(1)
    expect(screen.queryByRole('button', { name: /^Undo/ })).toBe(null)
  })
})

describe('"+ €X" with less in Ready to Assign: Cover €X from…', () => {
  test('nothing is assigned; the chooser lists Ready to Assign, then categories with money, most first', async () => {
    const { m, user } = setup(short)
    await user.click(await screen.findByRole('button', { name: 'Cover €40.00 for Fun' }))
    expect(m.callsTo('assign')).toHaveLength(0)
    const sheet = screen.getByRole('dialog', { name: 'Cover €40.00 from…' })
    expect(within(within(sheet).getByRole('region', { name: 'Ready to Assign' })).getByRole('button').getAttribute('aria-label'))
      .toBe('Assign €10.00 from Ready to Assign')
    const from = within(sheet).getByRole('region', { name: 'From a category' })
    // Fun itself and Eating Out... is listed (15.00), Rent and Groceries first; nothing with 0
    expect(within(from).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual([
      'Move €40.00 from Rent', 'Move €40.00 from Groceries', 'Move €15.00 from Eating Out',
    ])
    // each row: the name, what it keeps or what is still to find, and what it has
    expect(within(from).getAllByRole('button')[1]!.textContent).toMatch(/Groceries.*Keeps €514\.50.*€554\.50/)
    expect(within(from).getAllByRole('button')[2]!.textContent).toMatch(/Eating Out.*Gives all of it · €25\.00 still to find.*€15\.00/)
    expect(within(sheet).getByRole('button', { name: 'Assign €40.00 to Fun anyway and over-assign the month' })).toBeTruthy()
    expect(within(sheet).getByText(/takes Ready to Assign to/).textContent).toMatch(/-€30\.00/)
  })

  test('a hidden category with money waits behind "Show hidden (n)", then shows with its mark', async () => {
    const m = mockDb(
      { budget_months: { data: [short] }, category_months: { data: months }, assign: versions, snooze_target: { data: true } },
      { categories: { data: categories.map((c) => (c.id === 'rent' ? { ...c, hidden: true } : c)) }, category_groups: { data: groups },
        assignments: { data: funAssignment }, targets: { data: [] }, v_transactions: { data: [] }, target_snoozes: { data: [] } },
    )
    renderWithDb(<UnderfundedView budgetId={BUDGET} month="2027-02" currentMonth="2027-02" />, m)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Cover €40.00 for Fun' }))
    const from = within(screen.getByRole('dialog', { name: 'Cover €40.00 from…' })).getByRole('region', { name: 'From a category' })
    const sources = () => within(from).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent)
    expect(sources()).toEqual(['Move €40.00 from Groceries', 'Move €15.00 from Eating Out', 'Show hidden (1)'])
    await user.click(within(from).getByRole('button', { name: 'Show hidden (1)' }))
    expect(sources()).toEqual(['Move €40.00 from Rent', 'Move €40.00 from Groceries', 'Move €15.00 from Eating Out', 'Hide hidden categories'])
    expect(within(from).getByRole('button', { name: 'Move €40.00 from Rent' }).textContent).toContain('(hidden)')
  })

  test('one tap moves it from a category (two assign() calls with the versions read), closes, and offers an Undo', async () => {
    const { m, user } = setup(short)
    await user.click(await screen.findByRole('button', { name: 'Cover €40.00 for Fun' }))
    // what the engine says once the move is in
    m.rpc.category_months = { data: withMonths({ fun: { ...FUN, assigned: 10000, available: 10000, underfunded: 0, progress: 100, state: 'funded' },
      groceries: { assigned: 26000, available: 51450 }, 'eating-out': { carry_in: 1500, available: 1500 } }) }
    await user.click(within(screen.getByRole('dialog', { name: 'Cover €40.00 from…' })).getByRole('button', { name: 'Move €40.00 from Groceries' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(2))
    expect(m.callsTo('assign').map((c) => c.args)).toEqual([
      { p_category: 'groceries', p_month: '2027-02-01', p_amount: 26000, p_version: 3 },
      { p_category: 'fun', p_month: '2027-02-01', p_amount: 10000, p_version: 2 },
    ])
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
    expect(await screen.findByText('Moved €40.00 from Groceries to Fun.')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Undo: €40.00 from Groceries to Fun' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(4))
    // back the other way, from the versions the move returned
    expect(m.callsTo('assign').slice(2).map((c) => c.args)).toEqual([
      { p_category: 'fun', p_month: '2027-02-01', p_amount: 6000, p_version: 7 },
      { p_category: 'groceries', p_month: '2027-02-01', p_amount: 30000, p_version: 4 },
    ])
  })

  test('a source with less gives all it has and the sheet stays for the rest; then Ready to Assign', async () => {
    const { m, user } = setup(short)
    await user.click(await screen.findByRole('button', { name: 'Cover €40.00 for Fun' }))
    m.rpc.category_months = { data: withMonths({ fun: { ...FUN, assigned: 7500, available: 7500, underfunded: 2500, progress: 75 },
      'eating-out': { carry_in: 1500, assigned: -1500, available: 0 } }) }
    m.tables.assignments = { data: [...funAssignment.map((a) => (a.category_id === 'fun' ? { ...a, amount: 7500, version: 7 } : a)),
      { category_id: 'eating-out', amount: -1500, version: 2 }] }
    await user.click(within(screen.getByRole('dialog', { name: 'Cover €40.00 from…' })).getByRole('button', { name: 'Move €15.00 from Eating Out' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(2))
    expect(m.callsTo('assign').map((c) => [c.args.p_category, c.args.p_amount, c.args.p_version])).toEqual([
      ['eating-out', -1500, null], ['fun', 7500, 2],
    ])
    const rest = await screen.findByRole('dialog', { name: 'Cover €25.00 from…' })
    expect(within(rest).queryByRole('button', { name: /from Eating Out/ })).toBe(null)
    m.rpc.category_months = { data: withMonths({ fun: { ...FUN, assigned: 8500, available: 8500, underfunded: 1500, progress: 85 } }) }
    await user.click(await within(rest).findByRole('button', { name: 'Assign €10.00 from Ready to Assign' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(3))
    // one assign() from Ready to Assign, with the version the reload brought
    expect(m.callsTo('assign')[2]!.args).toEqual({ p_category: 'fun', p_month: '2027-02-01', p_amount: 8500, p_version: 7 })
    expect(await screen.findByRole('dialog', { name: 'Cover €15.00 from…' })).toBeTruthy()
  })

  test('"Assign anyway" over-assigns on purpose: one assign() of the whole amount', async () => {
    const { m, user } = setup(short)
    await user.click(await screen.findByRole('button', { name: 'Cover €40.00 for Fun' }))
    m.rpc.category_months = { data: withMonths({ fun: { ...FUN, assigned: 10000, available: 10000, underfunded: 0, progress: 100, state: 'funded' } }) }
    await user.click(screen.getByRole('button', { name: 'Assign €40.00 to Fun anyway and over-assign the month' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(1))
    expect(m.callsTo('assign')[0]!.args).toEqual({ p_category: 'fun', p_month: '2027-02-01', p_amount: 10000, p_version: 2 })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
    expect(await screen.findByRole('button', { name: 'Undo: €40.00 to Fun' })).toBeTruthy()
  })

  test('Assign all is off while Ready to Assign is short, and the banner says why', async () => {
    setup(short)
    const banner = await screen.findByTestId('underfunded-banner')
    expect(within(banner).queryByRole('button', { name: /Assign all/ })).toBe(null)
    expect(banner.textContent).toMatch(/Ready to Assign holds only €10\.00, so there is no Assign all/)
  })
})
