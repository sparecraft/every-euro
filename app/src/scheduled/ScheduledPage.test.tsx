// The Scheduled page against a mocked client (data-model.md §4 "Scheduled transactions"): the
// budget's schedules by next date (due ones first, paused ones last) with the next 30 days summed
// up; a tap opens the schedule's sheet: an edit goes through save_scheduled with the version read
// and the day of the month it aims for, Enter now and Skip this one carry the occurrence read
// (EE409 when the other phone was first), Pause and Resume, Delete after a second tap. New adds a
// transaction or a transfer. A database without scheduled transactions says so.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test } from 'vitest'
import type { Scheduled } from '../api/scheduled'
import { BUDGET, categories, groups } from '../test/fixtureA'
import { mockDb, type Responder } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { pick } from '../test/picker'
import { resetViewport, setViewportWidth } from '../test/viewport'
import { ScheduledPage } from './ScheduledPage'
import { current, pension, savings, schedule, toSavings } from './testing'

afterEach(() => resetViewport())

const TODAY = '2027-02-10'
const salary = schedule({ id: 's-pay', payee_name: 'Employer', category_id: 'inflow', category_name: 'Inflow: Ready to Assign',
  amount: 250000, next_date: '2027-02-25', day_of_month: 25 })
const gym = schedule({ id: 's-gym', payee_name: 'Gym', category_id: 'fun', category_name: 'Fun', amount: -4000, next_date: '2027-02-08',
  frequency: 'every_4_weeks', day_of_month: null })
const paused = schedule({ id: 's-tv', payee_name: 'Streaming', category_id: 'fun', category_name: 'Fun', amount: -1299, paused: true,
  next_date: '2027-02-20', day_of_month: 20 })
const rent = schedule({ next_date: '2027-02-28', day_of_month: 31 })

function setup({ list = [rent, salary, gym, paused, toSavings()] as Scheduled[], scheduled, rpc = {} }: {
  list?: Scheduled[]; scheduled?: Responder; rpc?: Record<string, Responder>
} = {}) {
  const sorted = [...list].sort((a, b) => a.next_date.localeCompare(b.next_date))
  const m = mockDb(
    {
      account_balances: { data: [current, savings, pension] }, save_scheduled: { data: rent }, delete_scheduled: { data: true },
      enter_scheduled_now: { data: { transaction_id: 't1', transfer_id: null, date: TODAY, occurrence: '2027-02-28', next_date: '2027-03-31', ended: false } },
      skip_scheduled_once: { data: { skipped: '2027-02-28', next_date: '2027-03-31', ended: false } },
      ...rpc,
    },
    { v_scheduled: scheduled ?? { data: sorted }, categories: { data: categories }, category_groups: { data: groups },
      payees: { data: [{ id: 'p-landlord', name: 'Landlord' }] } },
  )
  renderWithDb(<ScheduledPage budgetId={BUDGET} today={TODAY} />, m)
  return { m, user: userEvent.setup() }
}

const open = async (user: ReturnType<typeof userEvent.setup>, name: RegExp) => {
  await user.click(await screen.findByRole('button', { name }))
  return screen.getByRole('dialog', { name: 'Edit scheduled transaction' })
}

describe('the list', () => {
  test('by next date: due first, then each month, paused last; the next 30 days summed up', async () => {
    const { m } = setup()
    expect(await screen.findByRole('heading', { name: 'Scheduled' })).toBeTruthy()
    expect(m.callsTo('v_scheduled')[0]!.args).toMatchObject({ budget_id: BUDGET, limit: 500 })
    const sections = screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'))
    expect(sections).toEqual(['Due', 'February 2027', 'Paused'])
    const feb = screen.getByRole('region', { name: 'February 2027' })
    expect(within(feb).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual([
      'Edit To Savings, next on 2027-02-15', 'Edit Employer, next on 2027-02-25', 'Edit Landlord, next on 2027-02-28',
    ])
    expect(within(feb).getByText('Every month · Rent · Current')).toBeTruthy()
    expect(within(screen.getByRole('region', { name: 'Due' })).getByText('Every 4 weeks · Fun · Current')).toBeTruthy()
    // 30 days from 10 Feb: rent twice (28 Feb, 12 Mar is not), gym on 8 Feb (due) and 8 Mar, salary on 25 Feb; transfers apart
    const soon = screen.getByLabelText('The next 30 days')
    expect(within(soon).getByText('-€1,180.00')).toBeTruthy()
    expect(within(soon).getByText('+€2,500.00')).toBeTruthy()
    expect(within(soon).getByText(/1 of them a transfer/)).toBeTruthy()
  })

  test('nothing yet: says what scheduling is for and offers the first one', async () => {
    setup({ list: [] })
    expect(await screen.findByText('Nothing scheduled yet')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'New scheduled transaction' })).toBeTruthy()
  })

  for (const code of ['42P01', 'PGRST205']) {
    test(`a database without scheduled transactions (${code}) says so`, async () => {
      setup({ scheduled: { error: { code, message: 'relation "public.v_scheduled" does not exist' } } })
      expect(await screen.findByText('Coming with the next database update')).toBeTruthy()
      expect(screen.queryByRole('button', { name: /New/ })).toBe(null)
    })
  }
})

describe('a schedule\'s sheet', () => {
  test('an edit sends the whole state with the version read; the 31st stays the aim while the date stays', async () => {
    const { m, user } = setup()
    const dialog = await open(user, /Edit Landlord/)
    const amount = within(dialog).getByRole('textbox', { name: 'Amount' })
    await user.clear(amount)
    await user.type(amount, '1150')
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('save_scheduled')).toHaveLength(1))
    expect(m.callsTo('save_scheduled')[0]!.args).toEqual({
      p_budget: BUDGET, p_id: 's-rent', p_version: 1, p_account: 'current', p_next_date: '2027-02-28', p_frequency: 'monthly',
      p_amount: -115000, p_payee: 'Landlord', p_category: 'rent', p_memo: null, p_transfer_account: null, p_transfer_amount: null,
      p_paused: false, p_day_of_month: 31,
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
  })

  test('a new date aims for its own day; the hint says what comes next', async () => {
    const { m, user } = setup()
    const dialog = await open(user, /Edit Landlord/)
    const date = within(dialog).getByLabelText('Next date')
    await user.clear(date)
    await user.type(date, '2027-03-05')
    expect(within(dialog).getByTestId('repeat-hint').textContent).toBe('Next: Fri 5 Mar, then every month on the 5th.')
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('save_scheduled')).toHaveLength(1))
    expect(m.callsTo('save_scheduled')[0]!.args).toMatchObject({ p_next_date: '2027-03-05', p_day_of_month: 5 })
  })

  test('Enter now carries the occurrence read and says when the next one is', async () => {
    const { m, user } = setup()
    const dialog = await open(user, /Edit Landlord/)
    await user.click(within(dialog).getByRole('button', { name: 'Enter now' }))
    await waitFor(() => expect(m.callsTo('enter_scheduled_now')).toHaveLength(1))
    expect(m.callsTo('enter_scheduled_now')[0]!.args).toEqual({ p_id: 's-rent', p_next_date: '2027-02-28' })
    expect(await screen.findByText('Entered Landlord, dated today. Next: 31 Mar.')).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
    // the budget reloads (the row moves its numbers), the list with it
    await waitFor(() => expect(m.callsTo('v_scheduled').length).toBeGreaterThanOrEqual(2))
  })

  test('the other phone was first (EE409): said, and the list reloads', async () => {
    const { m, user } = setup({ rpc: { enter_scheduled_now: { error: { code: 'EE409', message: 'the schedule moved on' } } } })
    const dialog = await open(user, /Edit Landlord/)
    await user.click(within(dialog).getByRole('button', { name: 'Enter now' }))
    expect(await screen.findByText(/changed on the other phone a moment ago/)).toBeTruthy()
    await waitFor(() => expect(m.callsTo('v_scheduled').length).toBeGreaterThanOrEqual(2))
  })

  test('Skip this one moves past the occurrence read without a row', async () => {
    const { m, user } = setup()
    const dialog = await open(user, /Edit Landlord/)
    await user.click(within(dialog).getByRole('button', { name: 'Skip this one' }))
    await waitFor(() => expect(m.callsTo('skip_scheduled_once')).toHaveLength(1))
    expect(m.callsTo('skip_scheduled_once')[0]!.args).toEqual({ p_id: 's-rent', p_next_date: '2027-02-28' })
    expect(await screen.findByText('Skipped Landlord on 28 Feb. Next: 31 Mar.')).toBeTruthy()
  })

  test('Pause and Resume save the schedule as it is, paused or not', async () => {
    const { m, user } = setup({ rpc: { save_scheduled: (a) => ({ data: { ...paused, paused: a.p_paused, next_date: '2027-02-20' } }) } })
    let dialog = await open(user, /Edit Landlord/)
    await user.click(within(dialog).getByRole('button', { name: 'Pause' }))
    await waitFor(() => expect(m.callsTo('save_scheduled')).toHaveLength(1))
    expect(m.callsTo('save_scheduled')[0]!.args).toMatchObject({ p_id: 's-rent', p_version: 1, p_paused: true, p_amount: -110000, p_day_of_month: 31 })
    expect(await screen.findByText('Landlord is paused; nothing is entered until you resume it.')).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
    dialog = await open(user, /Edit Streaming/)
    expect(within(dialog).getByText('Nothing is entered until you resume it.')).toBeTruthy()
    await user.click(within(dialog).getByRole('button', { name: 'Resume' }))
    await waitFor(() => expect(m.callsTo('save_scheduled')).toHaveLength(2))
    expect(m.callsTo('save_scheduled')[1]!.args).toMatchObject({ p_id: 's-tv', p_paused: false })
    expect(await screen.findByText('Streaming is back on; next on 20 Feb.')).toBeTruthy()
  })

  test('Delete asks for a second tap', async () => {
    const { m, user } = setup()
    const dialog = await open(user, /Edit Landlord/)
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }))
    expect(m.callsTo('delete_scheduled')).toHaveLength(0)
    await user.click(within(dialog).getByRole('button', { name: 'Tap again to delete' }))
    await waitFor(() => expect(m.callsTo('delete_scheduled')).toHaveLength(1))
    expect(m.callsTo('delete_scheduled')[0]!.args).toEqual({ p_id: 's-rent' })
    expect(await screen.findByText('Deleted Landlord. The rows it entered stay.')).toBeTruthy()
  })
})

describe('New', () => {
  test('a transaction: from tomorrow, monthly on that day, on the account last used or the first', async () => {
    const { m, user } = setup()
    await user.click(await screen.findByRole('button', { name: 'New' }))
    const dialog = screen.getByRole('dialog', { name: 'New scheduled transaction' })
    await user.type(within(dialog).getByRole('textbox', { name: 'Amount' }), '39.99')
    await user.type(within(dialog).getByRole('combobox', { name: 'Payee' }), 'Phone')
    await pick(user, within(dialog).getByRole('combobox', { name: 'Category' }), 'fun')
    expect(within(dialog).getByTestId('repeat-hint').textContent).toBe('Next: Tomorrow, then every month on the 11th.')
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(m.callsTo('save_scheduled')).toHaveLength(1))
    expect(m.callsTo('save_scheduled')[0]!.args).toEqual({
      p_budget: BUDGET, p_id: null, p_version: null, p_account: 'current', p_next_date: '2027-02-11', p_frequency: 'monthly',
      p_amount: -3999, p_payee: 'Phone', p_category: 'fun', p_memo: null, p_transfer_account: null, p_transfer_amount: null,
      p_paused: false, p_day_of_month: 11,
    })
  })

  test('a transfer: no payee, the other account, every 2 weeks (no day of the month)', async () => {
    const { m, user } = setup()
    await user.click(await screen.findByRole('button', { name: 'New' }))
    const dialog = screen.getByRole('dialog', { name: 'New scheduled transaction' })
    await user.click(within(dialog).getByRole('button', { name: 'Transfer' }))
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'To account' }), 'savings')
    await user.type(within(dialog).getByRole('textbox', { name: 'Amount' }), '50')
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Repeats' }), 'every_2_weeks')
    expect(within(dialog).queryByRole('combobox', { name: 'Payee' })).toBe(null)
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(m.callsTo('save_scheduled')).toHaveLength(1))
    expect(m.callsTo('save_scheduled')[0]!.args).toMatchObject({
      p_account: 'current', p_amount: -5000, p_payee: null, p_transfer_account: 'savings', p_transfer_amount: null,
      p_frequency: 'every_2_weeks', p_day_of_month: null, p_category: null,
    })
  })

  test('a date before today is refused before it is sent', async () => {
    const { m, user } = setup()
    await user.click(await screen.findByRole('button', { name: 'New' }))
    const dialog = screen.getByRole('dialog', { name: 'New scheduled transaction' })
    await user.type(within(dialog).getByRole('textbox', { name: 'Amount' }), '10')
    const date = within(dialog).getByLabelText('Next date')
    await user.clear(date)
    await user.type(date, '2027-02-01')
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))
    expect(within(dialog).getByText(/Choose today or a later day/)).toBeTruthy()
    expect(m.callsTo('save_scheduled')).toHaveLength(0)
  })
})

describe('on a desktop', () => {
  test('one table with the next date, payee, category, account, how it repeats and the amount; ⋯ has the actions', async () => {
    setViewportWidth(1440)
    const { m, user } = setup()
    const table = await screen.findByRole('table', { name: 'Scheduled transactions' })
    expect([...table.querySelectorAll('thead th')].map((h) => h.textContent)).toEqual(['Next', 'Payee', 'Category', 'Account', 'Repeats', 'Amount', 'Actions'])
    const row = within(table).getByTestId('schedule-s-rent')
    expect(within(row).getByText('In 18 days')).toBeTruthy()
    expect(within(within(table).getByTestId('schedule-s-gym')).getByText('2 days late')).toBeTruthy()
    await user.click(within(row).getByRole('button', { name: 'Actions for Landlord' }))
    await user.click(screen.getByRole('menuitem', { name: 'Skip this one' }))
    await waitFor(() => expect(m.callsTo('skip_scheduled_once')).toHaveLength(1))
    await user.click(row)
    expect(screen.getByRole('dialog', { name: 'Edit scheduled transaction' })).toBeTruthy()
  })
})
