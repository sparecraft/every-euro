// Quick assign on the budget screen (budget-rules.md §17): the month menu's sheet with the
// server's preview of each mode (an over-assigning one in the caution colour), applying a mode
// with its Undo (every changed category back to its before, with the versions quick_assign
// returned, all or nothing), and a category's chips, which assign through assign() with the "+"'s
// guard: an increase Ready to Assign cannot pay opens "Cover €X from…" instead. Reduce
// overfunding (2026-10-27) lists what it would lower, is off with its reason when nothing is
// overfunded, and is a chip only on a category that holds more than its target asks; since
// 2026-11-01 it brings the category down to its target, below zero when the month carried in more
// than the target, and says what stays available.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { undoQuickAssign, type QuickAssignPreview, type QuickModePreview } from '../api/budget'
import { assignments, BUDGET, categories, categoryMonths, february, groups } from '../test/fixtureA'
import { mockDb, type MockDb, type Responder } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { resetViewport, setViewportWidth } from '../test/viewport'
import { BudgetMonth } from './BudgetMonth'
import { averageRange, modeDetail } from './QuickAssign'
import { quickAssignWords } from './useQuickAssign'

// February 2027 of Fixture A: January's amounts, as quick_assign_preview() would send them
const amounts = (category_id: string, assigned: number, version: number | null, a: number, s: number, aa: number, as: number,
                 reduce = assigned) => ({
  category_id, in_whole_month: true, assigned, version, assigned_last_month: a, spent_last_month: s, average_assigned: aa,
  average_spent: as, reduce_overfunding: reduce,
})
const mode = (m: QuickModePreview['mode'], changed: number, nonzero: number, total_after: number, rta_after: number): QuickModePreview => ({
  mode: m, changed, nonzero, total_before: 130000, total_after, rta_after,
})
const preview: QuickAssignPreview = {
  month: '2027-02-01', rta: 152000,
  categories: [
    amounts('groceries', 30000, 3, 30000, 4550, 10000, 1517), amounts('eating-out', 0, null, 5000, 8000, 1667, 2667),
    // Rent holds 100.00 more than its target asks: Reduce overfunding leaves it 800.00
    amounts('fun', 10000, 1, 0, 0, 0, 0), amounts('rent', 90000, 1, 90000, 90000, 30000, 30000, 80000),
  ],
  modes: [
    mode('assigned_last_month', 2, 3, 125000, 157000), mode('spent_last_month', 3, 3, 102550, 179450),
    // over-assigns in this test's story: the warning
    mode('average_assigned', 4, 3, 290000, -8000), mode('average_spent', 0, 3, 130000, 152000),
    mode('reset', 3, 0, 0, 282000),
  ],
  target_modes: [mode('reduce_overfunding', 1, 3, 120000, 162000)],
}

const versions: Responder = (args) => ({ data: ({ groceries: 4, 'eating-out': 1, fun: 2 } as Record<string, number>)[String(args.p_category)] ?? 1 })

function setup(rpc: Record<string, Responder> = {}) {
  const m = mockDb(
    {
      budget_months: { data: [february] }, category_months: { data: categoryMonths }, assign: versions,
      quick_assign_preview: { data: preview },
      quick_assign: { data: {
        changed: [
          { category_id: 'eating-out', before: 0, after: 5000, version: 1 },
          { category_id: 'fun', before: 10000, after: 0, version: 2 },
        ],
        total_before: 130000, total_after: 125000,
      } },
      ...rpc,
    },
    { categories: { data: categories }, category_groups: { data: groups }, assignments: { data: assignments }, target_snoozes: { data: [] } },
  )
  renderWithDb(<BudgetMonth budgetId={BUDGET} month="2027-02" currentMonth="2027-02" onMonthChange={vi.fn()} onUnderfunded={vi.fn()} />, m)
  return { m, user: userEvent.setup() }
}

async function openSheet(user: ReturnType<typeof userEvent.setup>) {
  await screen.findByRole('button', { name: 'Groceries: details' })
  await user.click(screen.getByRole('button', { name: 'Budget options' }))
  await user.click(await screen.findByRole('menuitem', { name: 'Quick assign' }))
  return screen.getByRole('dialog', { name: 'Quick assign' })
}

async function openDetail(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(await screen.findByRole('button', { name: `${name}: details` }))
  return screen.findByRole('region', { name: `Quick assign for ${name}` })
}

const row = (dialog: HTMLElement, m: string) => within(dialog).getByTestId(`quick-${m}`)

afterEach(() => resetViewport())

describe('the words', () => {
  test('where a mode\'s amounts come from, and the notice after it', () => {
    expect(averageRange('2027-03')).toBe('Dec–Feb')
    expect(modeDetail(preview.modes[0]!, '2027-02')).toBe('As in January · 3 categories')
    expect(modeDetail(preview.modes[2]!, '2027-02')).toBe('Mean of Nov–Jan · 3 categories')
    expect(modeDetail(preview.modes[3]!, '2027-02')).toBe('Every category already has this')
    expect(modeDetail(preview.modes[4]!, '2027-02')).toBe('Takes €1,300.00 back from 3 categories')
    expect(modeDetail({ ...preview.modes[1]!, nonzero: 0 }, '2027-02')).toBe('What January spent · clears 3 categories')
    expect(quickAssignWords('assigned_last_month', '2027-02', ['Groceries', 'Fun']))
      .toEqual({ text: "Assigned January's amounts to 2 categories.", undo: 'quick assign of 2 categories' })
    expect(quickAssignWords('reset', '2027-02', ['🛒 Groceries'])).toEqual({ text: 'Reset Groceries to zero.', undo: 'quick assign of Groceries' })
    expect(quickAssignWords('average_spent', '2027-02', ['Rent']).text).toBe('Assigned the three-month average spent to Rent.')
    expect(modeDetail(preview.target_modes![0]!, '2027-02')).toBe('Takes €100.00 back from 1 category')
    expect(modeDetail({ ...preview.target_modes![0]!, changed: 0, total_after: 130000 }, '2027-02')).toBe('Nothing is overfunded in February')
    expect(quickAssignWords('reduce_overfunding', '2027-02', ['🏠 Rent'], 10000))
      .toEqual({ text: 'Returned €100.00 from Rent to Ready to Assign.', undo: 'quick assign of Rent' })
  })
})

describe('the Quick assign sheet', () => {
  test('lists the five modes with the server\'s preview, warns about an over-assigning one, and turns off one that changes nothing', async () => {
    const { user } = setup()
    const dialog = await openSheet(user)
    expect(within(dialog).getByText(/Replaces what each of the 4 categories shown has in February/)).toBeTruthy()
    const last = row(dialog, 'assigned_last_month')
    expect(last.getAttribute('aria-label')).toBe(
      'Assigned last month: €1,250.00, As in January · 3 categories; leaves €1,570.00 to assign')
    expect(within(last).getByText('€1,250.00')).toBeTruthy()
    expect(last.textContent).toContain('Leaves €1,570.00 to assign')
    const avg = row(dialog, 'average_assigned')
    expect(avg.textContent).toContain('Would leave Ready to Assign at -€80.00')
    expect(avg.querySelector('.text-caution')).not.toBe(null)
    expect(last.querySelector('.text-caution')).toBe(null)
    expect((row(dialog, 'average_spent') as HTMLButtonElement).disabled).toBe(true)
    expect(row(dialog, 'average_spent').textContent).toContain('Every category already has this')
    expect(row(dialog, 'reset').textContent).toContain('Takes €1,300.00 back from 3 categories')
  })

  test('choosing a mode applies it to the whole month, closes the sheet and offers an Undo that puts every category back', async () => {
    const { m, user } = setup()
    const dialog = await openSheet(user)
    await user.click(row(dialog, 'assigned_last_month'))
    await waitFor(() => expect(m.callsTo('quick_assign')).toHaveLength(1))
    expect(m.callsTo('quick_assign')[0]!.args).toEqual({
      p_budget: BUDGET, p_month: '2027-02-01', p_mode: 'assigned_last_month', p_category: null,
    })
    expect(await screen.findByText("Assigned January's amounts to 2 categories.")).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Quick assign' })).toBe(null))
    await user.click(screen.getByRole('button', { name: 'Undo: quick assign of 2 categories' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(2))
    // newest first, each back to its before with the version quick_assign returned
    expect(m.callsTo('assign').map((c) => c.args)).toEqual([
      { p_category: 'fun', p_month: '2027-02-01', p_amount: 10000, p_version: 2 },
      { p_category: 'eating-out', p_month: '2027-02-01', p_amount: 0, p_version: 1 },
    ])
    expect(await screen.findByText('Undone: quick assign of 2 categories.')).toBeTruthy()
  })

  test('an Undo the other phone overtook on one category changes none of them, and says so', async () => {
    const { m, user } = setup()
    await user.click(row(await openSheet(user), 'assigned_last_month'))
    await waitFor(() => expect(m.callsTo('quick_assign')).toHaveLength(1))
    // Fun goes back; Eating Out changed on the other phone since, so Fun gets its after again
    m.rpc.assign = (args) => args.p_category === 'eating-out'
      ? { error: { code: 'EE409', message: 'this assignment changed since it was read' } }
      : { data: 7 }
    await user.click(await screen.findByRole('button', { name: 'Undo: quick assign of 2 categories' }))
    expect(await screen.findByText(/changed on the other phone a moment ago, so it was not undone/)).toBeTruthy()
    expect(m.callsTo('assign').map((c) => c.args)).toEqual([
      { p_category: 'fun', p_month: '2027-02-01', p_amount: 10000, p_version: 2 },
      { p_category: 'eating-out', p_month: '2027-02-01', p_amount: 0, p_version: 1 },
      { p_category: 'fun', p_month: '2027-02-01', p_amount: 0, p_version: 7 },
    ])
    expect(screen.queryByText(/^Undone/)).toBe(null)
  })

  test('a quick assign that changed nothing offers no Undo; a refusal says so and keeps the sheet', async () => {
    const { m, user } = setup({ quick_assign: { data: { changed: [], total_before: 0, total_after: 0 } } })
    await user.click(row(await openSheet(user), 'reset'))
    expect(await screen.findByText('Nothing changed: every category already had that amount.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Undo/ })).toBe(null)
    m.rpc.quick_assign = { error: { code: 'EE409', message: 'this assignment was created by someone else a moment ago' } }
    await user.click(row(await openSheet(user), 'reset'))
    expect(await screen.findByText(/A category changed on the other phone a moment ago/)).toBeTruthy()
    expect(screen.getByRole('dialog', { name: 'Quick assign' })).toBeTruthy()
  })

  test('Reduce overfunding lists each category it lowers, before → after; applied, its Undo puts them back', async () => {
    const { m, user } = setup({ quick_assign: { data: {
      changed: [{ category_id: 'rent', before: 90000, after: 80000, version: 2 }], total_before: 130000, total_after: 120000,
    } } })
    const dialog = await openSheet(user)
    const section = within(dialog).getByRole('region', { name: 'From targets' })
    const reduce = within(section).getByTestId('quick-reduce_overfunding')
    expect(reduce.getAttribute('aria-label')).toBe(
      'Reduce overfunding: €1,200.00, Takes €100.00 back from 1 category; Rent €900.00 to €800.00; leaves €1,620.00 to assign')
    const changes = within(reduce).getByTestId('quick-changes')
    expect(changes.textContent).toBe('Rent€900.00→€800.00')
    expect(reduce.textContent).toContain('Leaves €1,620.00 to assign')
    await user.click(reduce)
    await waitFor(() => expect(m.callsTo('quick_assign')).toHaveLength(1))
    expect(m.callsTo('quick_assign')[0]!.args).toEqual({
      p_budget: BUDGET, p_month: '2027-02-01', p_mode: 'reduce_overfunding', p_category: null,
    })
    expect(await screen.findByText('Returned €100.00 from Rent to Ready to Assign.')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Undo: quick assign of Rent' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(1))
    expect(m.callsTo('assign')[0]!.args).toEqual({ p_category: 'rent', p_month: '2027-02-01', p_amount: 90000, p_version: 2 })
  })

  test('with nothing overfunded Reduce overfunding is shown but off, with the reason; a hidden category is never listed', async () => {
    const { user } = setup({ quick_assign_preview: { data: {
      ...preview,
      categories: preview.categories.map((c) => (c.category_id === 'rent' ? { ...c, in_whole_month: false } : c)),
      target_modes: [mode('reduce_overfunding', 0, 3, 130000, 152000)],
    } } })
    const reduce = row(await openSheet(user), 'reduce_overfunding') as HTMLButtonElement
    expect(reduce.disabled).toBe(true)
    expect(reduce.textContent).toContain('Nothing is overfunded in February')
    expect(reduce.getAttribute('aria-label')).toBe('Reduce overfunding: Nothing is overfunded in February')
    expect(within(reduce).queryByTestId('quick-changes')).toBe(null)
  })

  test('a server without Reduce overfunding shows the other modes and no "From targets"', async () => {
    const { target_modes: _, ...older } = preview
    const { user } = setup({ quick_assign_preview: { data: {
      ...older, categories: older.categories.map(({ reduce_overfunding: __, ...c }) => c),
    } } })
    const dialog = await openSheet(user)
    expect(row(dialog, 'assigned_last_month')).toBeTruthy()
    expect(within(dialog).queryByRole('region', { name: 'From targets' })).toBe(null)
    await user.keyboard('{Escape}')
    await openDetail(user, 'Rent')
    expect(screen.queryByTestId('quick-reduce')).toBe(null)
  })

  test('without quick assign on the server there is no menu item and no chips', async () => {
    const { user } = setup({ quick_assign_preview: { error: { code: 'PGRST202', message: 'Could not find the function' } } })
    await screen.findByRole('button', { name: 'Groceries: details' })
    await user.click(screen.getByRole('button', { name: 'Budget options' }))
    const menu = screen.getByRole('menu', { name: 'Budget options' })
    expect(within(menu).queryByRole('menuitem', { name: 'Quick assign' })).toBe(null)
    await user.keyboard('{Escape}')
    await user.click(screen.getByRole('button', { name: 'Groceries: details' }))
    await screen.findByRole('dialog', { name: 'Groceries' })
    expect(screen.queryByTestId('quick-chips')).toBe(null)
  })
})

describe('a category\'s chips', () => {
  test('show its four amounts; the one it has now is ticked and off', async () => {
    const { user } = setup()
    const chips = await openDetail(user, 'Groceries')
    const buttons = within(chips).getAllByRole('button')
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Last month: €300.00, assigned now', 'Assign €45.50 to Groceries, spent last month',
      'Assign €100.00 to Groceries, average assigned', 'Assign €15.17 to Groceries, average spent',
    ])
    expect(buttons[0]!.getAttribute('aria-pressed')).toBe('true')
    expect((buttons[0] as HTMLButtonElement).disabled).toBe(true)
  })

  test('a lower amount goes straight through assign(), with the version read, and its Undo puts the old amount back', async () => {
    const { m, user } = setup()
    const chips = await openDetail(user, 'Groceries')
    await user.click(within(chips).getByRole('button', { name: 'Assign €45.50 to Groceries, spent last month' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(1))
    expect(m.callsTo('assign')[0]!.args).toEqual({ p_category: 'groceries', p_month: '2027-02-01', p_amount: 4550, p_version: 3 })
    expect(m.callsTo('quick_assign')).toHaveLength(0)
    await user.click(await screen.findByRole('button', { name: 'Undo: €254.50 back from Groceries' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(2))
    expect(m.callsTo('assign')[1]!.args).toEqual({ p_category: 'groceries', p_month: '2027-02-01', p_amount: 30000, p_version: 4 })
  })

  test('an increase Ready to Assign can pay is assigned at once', async () => {
    const { m, user } = setup()
    const chips = await openDetail(user, 'Eating Out')
    await user.click(within(chips).getByRole('button', { name: 'Assign €50.00 to Eating Out, assigned last month' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(1))
    expect(m.callsTo('assign')[0]!.args).toEqual({ p_category: 'eating-out', p_month: '2027-02-01', p_amount: 5000, p_version: null })
    expect(await screen.findByText('Assigned €50.00 to Eating Out.')).toBeTruthy()
  })

  test('an increase Ready to Assign cannot pay opens "Cover €X from…" and assigns nothing by itself', async () => {
    const { m, user } = setup({
      budget_months: { data: [{ ...february, rta: 2000, l: 2000 }] },
      quick_assign_preview: { data: { ...preview, rta: 2000 } },
    })
    const chips = await openDetail(user, 'Eating Out')
    await user.click(within(chips).getByRole('button', { name: 'Assign €50.00 to Eating Out, assigned last month' }))
    const cover = await screen.findByRole('dialog', { name: 'Cover €50.00 from…' })
    expect(cover.textContent).toContain('Eating Out needs €50.00 more to have €50.00 assigned; Ready to Assign has €20.00.')
    expect(m.callsTo('assign')).toHaveLength(0)
    // Ready to Assign gives what it has, toward the chip's amount
    await user.click(within(cover).getByRole('button', { name: 'Assign €20.00 from Ready to Assign' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(1))
    expect(m.callsTo('assign')[0]!.args).toEqual({ p_category: 'eating-out', p_month: '2027-02-01', p_amount: 2000, p_version: null })
  })

  test('Reduce overfunding is offered only where the category holds more than its target asks, and lowers it at once', async () => {
    const { m, user } = setup()
    const fun = await openDetail(user, 'Fun')
    expect(within(fun).queryByTestId('quick-reduce')).toBe(null)
    await user.keyboard('{Escape}')
    const chips = await openDetail(user, 'Rent')
    const reduce = within(chips).getByTestId('quick-reduce')
    expect(reduce.getAttribute('aria-label'))
      .toBe('Reduce Rent to €800.00: €100.00 above its target goes back to Ready to Assign, leaving €800.00 available')
    expect(reduce.textContent).toContain('€100.00 back to Ready to Assign')
    expect(reduce.textContent).toContain('Leaves €800.00 available')
    await user.click(reduce)
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(1))
    expect(m.callsTo('assign')[0]!.args).toEqual({ p_category: 'rent', p_month: '2027-02-01', p_amount: 80000, p_version: 1 })
    expect(screen.queryByRole('dialog', { name: /^Cover/ })).toBe(null)
  })

  test('a category that carried in more than its target goes below zero, down to the target', async () => {
    // Groceries: 254.50 carried in and 300.00 assigned for a 200.00 refill target: 354.50 goes back,
    // so −54.50 assigned leaves 200.00 (rules §17, Example 56)
    const below = { ...preview, categories: preview.categories.map((c) => (c.category_id === 'groceries' ? { ...c, reduce_overfunding: -5450 } : c)) }
    const { m, user } = setup({ quick_assign_preview: { data: below } })
    const chips = await openDetail(user, 'Groceries')
    const reduce = within(chips).getByTestId('quick-reduce')
    expect(reduce.getAttribute('aria-label'))
      .toBe('Reduce Groceries to -€54.50: €354.50 above its target goes back to Ready to Assign, leaving €200.00 available')
    expect(reduce.textContent).toContain('Leaves €200.00 available')
    await user.click(reduce)
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(1))
    expect(m.callsTo('assign')[0]!.args).toEqual({ p_category: 'groceries', p_month: '2027-02-01', p_amount: -5450, p_version: 3 })
  })

  test('on the desktop they sit in the right-hand panel', async () => {
    setViewportWidth(1440)
    const { m, user } = setup()
    await user.click(await screen.findByRole('button', { name: 'Rent: details' }))
    const panel = screen.getByRole('complementary', { name: 'Details' })
    const chips = await within(panel).findByRole('region', { name: 'Quick assign for Rent' })
    await user.click(within(chips).getByRole('button', { name: 'Assign €300.00 to Rent, average assigned' }))
    await waitFor(() => expect(m.callsTo('assign')).toHaveLength(1))
    expect(m.callsTo('assign')[0]!.args).toMatchObject({ p_category: 'rent', p_amount: 30000, p_version: 1 })
  })
})

describe('undoQuickAssign', () => {
  test('puts every category back newest first, and on a refusal re-applies the ones already put back', async () => {
    const m: MockDb = mockDb({ assign: (args) => args.p_category === 'a' ? { error: { code: 'EE409', message: 'stale' } } : { data: 9 } })
    const undo = undoQuickAssign('2027-02', [
      { category_id: 'a', before: 100, after: 200, version: 2 },
      { category_id: 'b', before: 300, after: 400, version: 5 },
    ])
    await expect(undo(m.db)).rejects.toMatchObject({ code: 'EE409' })
    expect(m.callsTo('assign').map((c) => [c.args.p_category, c.args.p_amount, c.args.p_version])).toEqual([
      ['b', 300, 5], ['a', 100, 2], ['b', 400, 9],
    ])
  })
})
