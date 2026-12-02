// "Upcoming" at the top of the registers (data-model.md §4 "Scheduled transactions"): the next 30
// days of the account's schedules as greyed rows, a transfer from each account's own side, three
// on the phone then "Show n more", the next occurrence with Enter now and Skip this one, a later
// one leading only to its schedule, and nothing at all when the database has no schedules yet.
// On a desktop the rows sit in the register table's own columns, with the actions under ⋯. The
// combined register names each row's account.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { Scheduled } from '../api/scheduled'
import type { RegisterRow } from '../api/types'
import { CombinedRegisterView } from '../register/CombinedRegisterView'
import { RegisterView } from '../register/RegisterView'
import { BUDGET, categories, groups } from '../test/fixtureA'
import { mockDb, type Responder } from '../test/mockDb'
import { resetViewport, setViewportWidth } from '../test/viewport'
import { current, renderRouted, savings, schedule, toSavings } from './testing'

afterEach(() => { resetViewport(); localStorage.clear() })

const TODAY = '2027-02-10'
const coffee: RegisterRow = {
  id: 'r1', date: '2027-02-09', account_id: 'current', account_name: 'Current', on_budget: true, account_currency: 'EUR',
  payee_id: 'p1', payee_name: 'Coffee', category_id: 'fun', category_name: 'Fun', role: 'activity', transfer_id: null,
  transfer_account_id: null, transfer_account_name: null, amount: -450, amount_budget: -450, memo: null, cleared: 'cleared',
  approved: true, kind: 'normal', is_split: false, lines: null, version: 1,
}
const gym = schedule({ id: 's-gym', payee_name: 'Gym', category_id: 'fun', category_name: 'Fun', amount: -4000, frequency: 'weekly',
  day_of_month: null, next_date: '2027-02-12' })
const LIST: Scheduled[] = [schedule(), gym, toSavings(), schedule({ id: 's-far', payee_name: 'Insurance', next_date: '2027-03-20' })]

function setup({ list = LIST, scheduled, account = 'current' }: { list?: Scheduled[]; scheduled?: Responder; account?: string } = {}) {
  const m = mockDb(
    {
      account_balances: { data: [current, savings] },
      enter_scheduled_now: { data: { transaction_id: 't1', transfer_id: null, date: TODAY, occurrence: '2027-02-12', next_date: '2027-02-19', ended: false } },
      skip_scheduled_once: { data: { skipped: '2027-02-12', next_date: '2027-02-19', ended: false } },
    },
    {
      v_scheduled: scheduled ?? { data: list }, v_transactions: { data: [coffee] }, categories: { data: categories },
      category_groups: { data: groups }, payees: { data: [] },
    },
  )
  renderRouted(<RegisterView budgetId={BUDGET} accountId={account} today={TODAY} onAccountClosed={vi.fn()} />, m)
  return { m, user: userEvent.setup() }
}

const section = () => screen.findByRole('region', { name: 'Upcoming' })

describe('on the phone', () => {
  test('the next 30 days, soonest first, three then the rest on request; the rows below as before', async () => {
    const { user } = setup()
    const up = await section()
    const names = () => within(up).getAllByRole('button', { name: /^Upcoming:/ }).map((b) => b.getAttribute('aria-label'))
    expect(names()).toEqual(['Upcoming: Gym on 2027-02-12', 'Upcoming: To Savings on 2027-02-15', 'Upcoming: Gym on 2027-02-19'])
    expect(within(up).getByText('In 2 days · Fun')).toBeTruthy()
    await user.click(within(up).getByRole('button', { name: 'Show 4 more' }))
    expect(names()).toEqual([
      'Upcoming: Gym on 2027-02-12', 'Upcoming: To Savings on 2027-02-15', 'Upcoming: Gym on 2027-02-19', 'Upcoming: Gym on 2027-02-26',
      'Upcoming: Landlord on 2027-03-01', 'Upcoming: Gym on 2027-03-05', 'Upcoming: Gym on 2027-03-12',
    ])
    // 20 March is beyond the 30 days (through 12 March)
    expect(within(up).queryByText(/Insurance/)).toBe(null)
    expect(within(up).getByRole('link', { name: /All scheduled/ }).getAttribute('href')).toBe(`/b/${BUDGET}/scheduled`)
    expect(screen.getByRole('button', { name: /Edit Coffee/ })).toBeTruthy()
  })

  test('the next occurrence: Enter now and Skip this one, with the occurrence read', async () => {
    const { m, user } = setup()
    await user.click(within(await section()).getByRole('button', { name: 'Upcoming: Gym on 2027-02-12' }))
    let sheet = screen.getByRole('dialog', { name: 'Upcoming' })
    expect(within(sheet).getByText('-€40.00')).toBeTruthy()
    expect(within(sheet).getByText('Every week on Friday')).toBeTruthy()
    await user.click(within(sheet).getByRole('button', { name: 'Enter now' }))
    await waitFor(() => expect(m.callsTo('enter_scheduled_now')).toHaveLength(1))
    expect(m.callsTo('enter_scheduled_now')[0]!.args).toEqual({ p_id: 's-gym', p_next_date: '2027-02-12' })
    expect(await screen.findByText('Entered Gym, dated today. Next: 19 Feb.')).toBeTruthy()
    // the register reloads with the budget
    await waitFor(() => expect(m.callsTo('v_transactions').length).toBeGreaterThanOrEqual(2))
    await user.click(within(await section()).getByRole('button', { name: 'Upcoming: Gym on 2027-02-12' }))
    sheet = screen.getByRole('dialog', { name: 'Upcoming' })
    await user.click(within(sheet).getByRole('button', { name: 'Skip this one' }))
    await waitFor(() => expect(m.callsTo('skip_scheduled_once')).toHaveLength(1))
    expect(m.callsTo('skip_scheduled_once')[0]!.args).toEqual({ p_id: 's-gym', p_next_date: '2027-02-12' })
  })

  test('a later occurrence only leads to its schedule', async () => {
    const { user } = setup()
    await user.click(within(await section()).getByRole('button', { name: 'Upcoming: Gym on 2027-02-19' }))
    const sheet = screen.getByRole('dialog', { name: 'Upcoming' })
    expect(within(sheet).queryByRole('button', { name: 'Enter now' })).toBe(null)
    expect(within(sheet).getByText(/the one on 12 Feb comes first/)).toBeTruthy()
    await user.click(within(sheet).getByRole('button', { name: 'Edit schedule' }))
    expect(screen.getByRole('dialog', { name: 'Edit scheduled transaction' })).toBeTruthy()
  })

  test('a transfer shows in the other account from its own side', async () => {
    setup({ account: 'savings' })
    const up = await section()
    expect(within(up).getAllByRole('button', { name: /^Upcoming:/ }).map((b) => b.getAttribute('aria-label')))
      .toEqual(['Upcoming: From Current on 2027-02-15'])
    expect(within(up).getByText('+€200.00')).toBeTruthy()
  })

  test('nothing when none is due in 30 days, and nothing on a database without schedules', async () => {
    setup({ list: [schedule({ next_date: '2027-04-01' }), schedule({ id: 'p', paused: true, next_date: '2027-02-11' })] })
    expect(await screen.findByRole('button', { name: /Edit Coffee/ })).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'Upcoming' })).toBe(null)
  })

  test('a missing table (42P01) leaves the register as it was', async () => {
    const { m } = setup({ scheduled: { error: { code: '42P01', message: 'relation "public.v_scheduled" does not exist' } } })
    expect(await screen.findByRole('button', { name: /Edit Coffee/ })).toBeTruthy()
    await waitFor(() => expect(m.callsTo('v_scheduled')).toHaveLength(1))
    expect(screen.queryByRole('region', { name: 'Upcoming' })).toBe(null)
    expect(screen.queryByText(/does not exist/)).toBe(null)
  })
})

describe('on a desktop', () => {
  test('in the register\'s columns: date, payee, category, outflow, inflow; ⋯ enters the next one', async () => {
    setViewportWidth(1440)
    const { m, user } = setup()
    const table = await screen.findByRole('table', { name: 'Upcoming scheduled transactions' })
    const first = within(table).getByTestId('upcoming-s-gym:current:2027-02-12')
    expect([...first.querySelectorAll('td')].map((td) => td.textContent)).toEqual(['12 Feb', 'Gym', 'Fun', '', '€40.00', '', ''])
    expect(within(table).getAllByRole('row')).toHaveLength(5)
    await user.click(within(first).getByRole('button', { name: 'Actions for Gym on 2027-02-12' }))
    await user.click(screen.getByRole('menuitem', { name: 'Enter now' }))
    await waitFor(() => expect(m.callsTo('enter_scheduled_now')).toHaveLength(1))
    const later = within(table).getByTestId('upcoming-s-gym:current:2027-02-19')
    await user.click(within(later).getByRole('button', { name: 'Actions for Gym on 2027-02-19' }))
    expect(screen.getByRole('menuitem', { name: /Enter now/ }).getAttribute('aria-disabled')).toBe('true')
  })
})

describe('the combined register', () => {
  test('both accounts\' rows, each naming its account', async () => {
    const m = mockDb(
      { account_balances: { data: [current, savings] } },
      { v_scheduled: { data: [toSavings()] }, v_transactions: { data: [coffee] }, categories: { data: categories },
        category_groups: { data: groups }, payees: { data: [] } },
    )
    renderRouted(<CombinedRegisterView budgetId={BUDGET} scope="cash" today={TODAY} onScope={vi.fn()} />, m)
    const up = await section()
    expect(within(up).getAllByRole('button', { name: /^Upcoming:/ }).map((b) => b.getAttribute('aria-label')))
      .toEqual(['Upcoming: From Current on 2027-02-15', 'Upcoming: To Savings on 2027-02-15'])
    expect(within(up).getByText('In 5 days · Savings · Transfer')).toBeTruthy()
  })
})
