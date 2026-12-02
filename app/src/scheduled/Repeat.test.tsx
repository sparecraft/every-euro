// Repeat in the add forms (scheduled/parts.tsx): a new transaction or transfer may repeat; the row
// is added first, then a schedule from its next occurrence after the row's date and today, with
// the day of the month it aims for. A refused schedule leaves the row saved and says so. No Repeat
// when editing, while splitting, or on a database without scheduled transactions.
// Also here: the category detail's "Upcoming:" line and the schedules' own Realtime channel.
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { RegisterRow } from '../api/types'
import { RegisterView } from '../register/RegisterView'
import { BUDGET, categories, groups } from '../test/fixtureA'
import { mockDb, type Responder } from '../test/mockDb'
import { pick } from '../test/picker'
import { renderWithDb } from '../test/render'
import { BudgetMonth } from '../budget/BudgetMonth'
import { assignments, categoryMonths, february } from '../test/fixtureA'
import { CategoryUpcoming } from './CategoryUpcoming'
import { current, pension, renderRouted, savings, schedule, toSavings } from './testing'
import { subscribeToScheduled } from './useScheduled'

afterEach(() => { vi.useRealTimers(); localStorage.clear() })

const TODAY = '2027-02-28'
const row: RegisterRow = {
  id: 'r1', date: '2027-02-05', account_id: 'current', account_name: 'Current', on_budget: true, account_currency: 'EUR',
  payee_id: 'p1', payee_name: 'SuperValu', category_id: 'groceries', category_name: 'Groceries', role: 'activity',
  transfer_id: null, transfer_account_id: null, transfer_account_name: null, amount: -4550, amount_budget: -4550, memo: null,
  cleared: 'cleared', approved: true, kind: 'normal', is_split: false, lines: null, version: 2,
}

function setup({ scheduled = { data: [] } as Responder, save = { data: schedule() } as Responder } = {}) {
  const m = mockDb(
    { account_balances: { data: [current, savings, pension] }, add_transaction: { data: 'new-id' }, save_scheduled: save,
      save_transfer: { data: 'tr-1' } },
    { v_scheduled: scheduled, v_transactions: { data: [row] }, categories: { data: categories }, category_groups: { data: groups },
      payees: { data: [] } },
  )
  renderRouted(<RegisterView budgetId={BUDGET} accountId="current" today={TODAY} onAccountClosed={vi.fn()} />, m)
  return { m, user: userEvent.setup() }
}

async function addForm(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Add' }))
  const dialog = screen.getByRole('dialog', { name: 'Add transaction' })
  await user.type(within(dialog).getByRole('textbox', { name: 'Amount' }), '1100')
  await user.type(within(dialog).getByRole('combobox', { name: 'Payee' }), 'Landlord')
  await pick(user, within(dialog).getByRole('combobox', { name: 'Category' }), 'rent')
  return dialog
}

describe('Repeat in the add-transaction form', () => {
  test('Never by default: only the row is added', async () => {
    const { m, user } = setup()
    const dialog = await addForm(user)
    expect((within(dialog).getByRole('combobox', { name: 'Repeat' }) as HTMLSelectElement).value).toBe('')
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(m.callsTo('add_transaction')).toHaveLength(1))
    expect(m.callsTo('save_scheduled')).toHaveLength(0)
  })

  test('monthly from today (the 28th): the row today, the schedule from 28 March, aiming for the 28th', async () => {
    const { m, user } = setup()
    const dialog = await addForm(user)
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Repeat' }), 'monthly')
    expect(within(dialog).getByText('Next: Sun 28 Mar, then every month on the 28th.')).toBeTruthy()
    // a schedule repeats; once is not a repeat
    expect([...within(dialog).getByRole('combobox', { name: 'Repeat' }).querySelectorAll('option')].map((o) => o.value))
      .toEqual(['', 'weekly', 'every_2_weeks', 'every_4_weeks', 'monthly', 'every_2_months', 'every_3_months', 'every_6_months', 'yearly'])
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(m.callsTo('save_scheduled')).toHaveLength(1))
    expect(m.calls.filter((c) => c.kind === 'rpc' && /add_transaction|save_scheduled/.test(c.name)).map((c) => c.name))
      .toEqual(['add_transaction', 'save_scheduled'])
    expect(m.callsTo('save_scheduled')[0]!.args).toEqual({
      p_budget: BUDGET, p_id: null, p_version: null, p_account: 'current', p_next_date: '2027-03-28', p_frequency: 'monthly',
      p_amount: -110000, p_payee: 'Landlord', p_category: 'rent', p_memo: null, p_transfer_account: null, p_transfer_amount: null,
      p_paused: false, p_day_of_month: 28,
    })
    expect(await screen.findByText('Saved. It repeats every month; next on 28 Mar.')).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
  })

  test('a past row repeats from its first occurrence after today: nothing to catch up', async () => {
    const { m, user } = setup()
    const dialog = await addForm(user)
    const date = within(dialog).getByLabelText('Date')
    await user.clear(date)
    await user.type(date, '2027-01-31')
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Repeat' }), 'monthly')
    expect(within(dialog).getByText('Next: Wed 31 Mar, then every month on the 31st (the last day in shorter months).')).toBeTruthy()
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(m.callsTo('save_scheduled')).toHaveLength(1))
    expect(m.callsTo('save_scheduled')[0]!.args).toMatchObject({ p_next_date: '2027-03-31', p_day_of_month: 31 })
  })

  test('a refused schedule: the row stays saved, and the notice says why and where to add it', async () => {
    const { m, user } = setup({ save: { error: { code: '22023', message: 'the account is closed' } } })
    const dialog = await addForm(user)
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Repeat' }), 'weekly')
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))
    expect(await screen.findByText(/Saved, but it does not repeat: .*Add it on the Scheduled page\./)).toBeTruthy()
    expect(m.callsTo('add_transaction')).toHaveLength(1)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
  })

  test('no Repeat while splitting, when editing, or on a database without schedules', async () => {
    const { user } = setup()
    const dialog = await addForm(user)
    expect(within(dialog).getByRole('combobox', { name: 'Repeat' })).toBeTruthy()
    await user.click(within(dialog).getByRole('button', { name: 'Split across categories' }))
    expect(within(dialog).queryByRole('combobox', { name: 'Repeat' })).toBe(null)
    await user.click(within(dialog).getByRole('button', { name: 'Close' }))
    await user.click(screen.getByRole('button', { name: /Edit SuperValu/ }))
    expect(within(screen.getByRole('dialog', { name: 'Edit transaction' })).queryByRole('combobox', { name: 'Repeat' })).toBe(null)
  })

  test('a missing table (PGRST205): the form as before', async () => {
    const { user } = setup({ scheduled: { error: { code: 'PGRST205', message: 'Could not find the table' } } })
    const dialog = await addForm(user)
    expect(within(dialog).queryByRole('combobox', { name: 'Repeat' })).toBe(null)
  })
})

describe('Repeat in the transfer form', () => {
  test('a new transfer repeats from its next occurrence, from the account it leaves', async () => {
    const { m, user } = setup()
    await user.click(await screen.findByRole('button', { name: 'Transfer' }))
    const dialog = await screen.findByRole('dialog', { name: 'Transfer' })
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'To account' }), 'savings')
    await user.type(within(dialog).getByRole('textbox', { name: 'Transfer amount' }), '200')
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Repeat' }), 'every_2_weeks')
    expect(within(dialog).getByText('Next: Sun 14 Mar, then every 2 weeks on Sunday.')).toBeTruthy()
    await user.click(within(dialog).getByRole('button', { name: 'Save transfer' }))
    await waitFor(() => expect(m.callsTo('save_scheduled')).toHaveLength(1))
    expect(m.callsTo('save_transfer')).toHaveLength(1)
    expect(m.callsTo('save_transfer')[0]!.args).not.toHaveProperty('repeats')
    expect(m.callsTo('save_scheduled')[0]!.args).toMatchObject({
      p_account: 'current', p_amount: -20000, p_payee: null, p_transfer_account: 'savings', p_transfer_amount: null,
      p_next_date: '2027-03-14', p_frequency: 'every_2_weeks', p_day_of_month: null,
    })
  })
})

describe('the category detail\'s line', () => {
  test('"Upcoming: -€1,100.00 on 1 Mar (Landlord)", in the month on screen, at most three', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2027-02-10T12:00:00Z'))
    const m = mockDb({}, { v_scheduled: { data: [
      schedule(), schedule({ id: 'w', payee_name: 'Cleaner', amount: -3000, frequency: 'weekly', day_of_month: null, next_date: '2027-03-03' }),
      toSavings({ category_id: 'rent', category_name: 'Rent', transfer_account_id: 'pension', transfer_account_name: 'Pension',
        transfer_on_budget: false, next_date: '2027-03-20', day_of_month: 20 }),
    ] } })
    renderWithDb(<CategoryUpcoming budgetId={BUDGET} categoryId="rent" month="2027-03" />, m)
    const box = await screen.findByTestId('category-upcoming')
    expect([...box.querySelectorAll('p')].map((p) => p.textContent)).toEqual([
      'Upcoming: -€1,100.00 on 1 Mar (Landlord)', 'Upcoming: -€30.00 on 3 Mar (Cleaner)', 'Upcoming: -€30.00 on 10 Mar (Cleaner)',
      'and 4 more this month',
    ])
  })

  test('in the category detail, under its figures, which stay as they are', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2027-02-10T12:00:00Z'))
    const m = mockDb(
      { budget_months: { data: [february] }, category_months: { data: categoryMonths } },
      { categories: { data: categories }, category_groups: { data: groups }, assignments: { data: assignments }, targets: { data: [] },
        v_transactions: { data: [] }, target_snoozes: { data: [] }, v_scheduled: { data: [schedule({ next_date: '2027-02-28', day_of_month: 28 })] } },
    )
    renderWithDb(<BudgetMonth budgetId={BUDGET} month="2027-02" currentMonth="2027-02" onMonthChange={vi.fn()} onUnderfunded={vi.fn()} />, m)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Rent: details' }))
    const detail = screen.getByRole('dialog', { name: 'Rent' })
    expect((await within(detail).findByTestId('category-upcoming')).textContent).toBe('Upcoming: -€1,100.00 on 28 Feb (Landlord)')
    expect(within(detail).getByText('Activity').nextElementSibling?.textContent).toBe('€0.00')
  })

  test('nothing in a month without any, or on a database without schedules', async () => {
    const m = mockDb({}, { v_scheduled: { error: { code: '42P01', message: 'missing' } } })
    renderWithDb(<CategoryUpcoming budgetId={BUDGET} categoryId="rent" month="2027-03" />, m)
    await waitFor(() => expect(m.callsTo('v_scheduled')).toHaveLength(1))
    await act(() => new Promise((r) => setTimeout(r, 20)))
    expect(screen.queryByTestId('category-upcoming')).toBe(null)
  })
})

describe('Realtime', () => {
  test('the schedules of one budget on a channel of their own, coalesced', () => {
    vi.useFakeTimers()
    const m = mockDb()
    const onChange = vi.fn()
    const stop = subscribeToScheduled(m.db, 'b1', onChange)
    const [channel] = m.channels
    expect(channel!.name).toBe('scheduled:b1')
    expect(channel!.handlers.map((h) => [h.table, h.filter])).toEqual([['scheduled_transactions', 'budget_id=eq.b1']])
    channel!.handlers[0]!.fire()
    channel!.handlers[0]!.fire()
    vi.advanceTimersByTime(1000)
    expect(onChange).toHaveBeenCalledTimes(1)
    stop()
    expect(channel!.removed).toBe(true)
  })
})
