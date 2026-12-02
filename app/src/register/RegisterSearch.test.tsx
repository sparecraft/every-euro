// The register's search in an account's register: on the phone a page of its own (the balances
// and tiles step aside, and come back on Close), quick filters with their counts and the empty
// ones left out, chips that find rows in the whole history (not only the rows loaded) of this
// account only, the summary's money, recent searches, a tap that opens the search choosing
// nothing, the page turning on the tap's click and staying after the field lets go; on a desktop
// the token field's keys.
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { AccountBalance, RegisterRow } from '../api/types'
import { BUDGET, categories, groups } from '../test/fixtureA'
import { mockDb } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { resetViewport, setViewportWidth } from '../test/viewport'
import { RegisterView } from './RegisterView'

const current: AccountBalance = {
  account_id: 'current', account_name: 'Current', on_budget: true, currency: 'EUR', closed: false,
  balance_native: 307450, balance_budget: 307450, cleared_balance: 307450, working_balance: 306450,
}
const row = (patch: Partial<RegisterRow>): RegisterRow => ({
  id: 'r1', date: '2027-01-05', account_id: 'current', account_name: 'Current', on_budget: true, account_currency: 'EUR',
  payee_id: 'p1', payee_name: 'SuperValu', category_id: 'groceries', category_name: 'Groceries', role: 'activity',
  transfer_id: null, transfer_account_id: null, transfer_account_name: null, amount: -4550, amount_budget: -4550,
  memo: null, cleared: 'cleared', approved: true, kind: 'normal', is_split: false, lines: null, version: 2, ...patch,
})
const recent = [
  row({ id: 'r2', payee_id: 'p2', payee_name: 'Coffee', amount: -1000, amount_budget: -1000, cleared: 'uncleared', category_id: 'fun',
    category_name: 'Fun', date: '2027-02-14' }),
  row({}),
]
// older than the register loads, and a row of another account
const history = [
  ...recent,
  row({ id: 'r-old', payee_id: 'p3', payee_name: 'Electric Ireland', amount: -8640, amount_budget: -8640, cleared: 'reconciled',
    category_id: 'rent', category_name: 'Rent', date: '2025-12-01' }),
  row({ id: 's1', account_id: 'savings', account_name: 'Savings', payee_name: 'Electric Ireland', payee_id: 'p3', amount: -500,
    amount_budget: -500, date: '2026-06-01' }),
]

function setup() {
  const m = mockDb(
    { account_balances: { data: [current] } },
    {
      // the register asks for its account's newest rows; the search for the budget's history
      v_transactions: (args) => ({ data: args.account_id ? recent : history }),
      transactions: { data: [{ updated_at: '2027-02-28T09:00:00Z' }] },
      categories: { data: categories }, category_groups: { data: groups },
      payees: { data: [{ id: 'p1', name: 'SuperValu' }, { id: 'p2', name: 'Coffee' }, { id: 'p3', name: 'Electric Ireland' }] },
    },
  )
  renderWithDb(<RegisterView budgetId={BUDGET} accountId="current" today="2027-02-28" onAccountClosed={vi.fn()} />, m)
  return { m, user: userEvent.setup() }
}
const field = () => screen.findByRole('combobox', { name: 'Search this account' })
const option = (name: RegExp) => within(screen.getByRole('listbox', { name: 'Search suggestions' })).queryByRole('option', { name })

afterEach(() => localStorage.clear())

describe('on the phone', () => {
  test('the search is a page of its own: the balances and tiles step aside; quick filters count, empty ones go', async () => {
    const { m, user } = setup()
    await user.click(await field())
    expect(screen.queryByText('€3,064.50')).toBe(null)
    expect(screen.queryByTestId('account-tiles')).toBe(null)
    // the whole history is read once the search opens
    await waitFor(() => expect(option(/^Uncleared, 1 row$/)).toBeTruthy())
    expect(m.callsTo('v_transactions').some((c) => c.args.account_id === undefined && c.args.limit === 1000)).toBe(true)
    expect(option(/^Reconciled, 1 row$/)).toBeTruthy()
    expect(option(/^Cleared, 1 row$/)).toBeTruthy()
    expect(option(/^Pending/)).toBe(null)
    expect(option(/^Split/)).toBe(null)
  })

  test('the page turns to the search when the tap on the field lands, not on its press', async () => {
    setup()
    const input = await field()
    fireEvent.pointerDown(input)
    act(() => input.focus())
    // the press took the focus; the header waits
    expect(screen.getByText('€3,064.50')).toBeTruthy()
    fireEvent.click(input)
    expect(screen.queryByText('€3,064.50')).toBe(null)
  })

  test('letting go of the field keeps the search page; the suggestions stay until the tap that let go lands', async () => {
    const { user } = setup()
    await user.click(await field())
    await waitFor(() => expect(option(/^Uncleared, 1 row$/)).toBeTruthy())
    // a press on a row takes the focus: nothing moves before its click
    act(() => screen.getByRole('combobox').blur())
    expect(screen.getByRole('listbox', { name: 'Search suggestions' })).toBeTruthy()
    fireEvent.click(screen.getByTestId('row-r1'))
    await waitFor(() => expect(screen.queryByRole('listbox')).toBe(null))
    // still the search page, until Close
    expect(screen.queryByText('€3,064.50')).toBe(null)
    expect(screen.getByRole('button', { name: 'Close the search' })).toBeTruthy()
  })

  test('the tap that opens the search does not choose the suggestion that slides under the finger', async () => {
    const { user } = setup()
    await user.click(await field())
    await waitFor(() => expect(option(/^Uncleared, 1 row$/)).toBeTruthy())
    fireEvent.pointerDown(await field())
    fireEvent.click(option(/^Uncleared/)!)
    expect(screen.queryByRole('button', { name: 'Remove Uncleared' })).toBe(null)
    // a press of its own does
    await user.click(option(/^Uncleared/)!)
    expect(screen.getByRole('button', { name: 'Remove Uncleared' })).toBeTruthy()
  })

  test('a chip finds rows in the whole history of this account; the summary adds them up; Close brings the account back', async () => {
    const { user } = setup()
    await user.click(await field())
    await user.type(await field(), 'electric')
    await waitFor(() => expect(option(/^Payee is: Electric Ireland/)).toBeTruthy())
    await user.click(option(/^Payee is: Electric Ireland/)!)
    expect(screen.getByRole('button', { name: 'Remove Payee: Electric Ireland' })).toBeTruthy()
    expect(await screen.findByTestId('row-r-old')).toBeTruthy()
    // the savings account's row is not this account's
    expect(screen.queryByTestId('row-s1')).toBe(null)
    expect(screen.queryByTestId('row-r1')).toBe(null)
    expect(screen.getByTestId('search-summary').textContent).toBe('1 row· out €86.40')
    await user.click(screen.getByRole('button', { name: 'Close the search' }))
    expect(screen.getByText('€3,064.50')).toBeTruthy()
    expect(screen.queryByTestId('row-r-old')).toBe(null)
    expect(screen.getByTestId('row-r1')).toBeTruthy()
  })

  test('typed words filter at once; a number is an amount; a closed search is among the recent ones', async () => {
    const { user } = setup()
    await user.click(await field())
    await user.type(await field(), '10')
    expect(await screen.findByTestId('row-r2')).toBeTruthy()
    expect(screen.queryByTestId('row-r1')).toBe(null)
    await waitFor(() => expect(option(/^Outflow is: €10\.00/)).toBeTruthy())
    expect(option(/^Inflow is: €10\.00/)).toBe(null)
    await user.click(option(/^Outflow is: €10\.00/)!)
    await user.click(screen.getByRole('button', { name: 'Close the search' }))
    await user.click(await field())
    expect(within(screen.getByRole('listbox')).getByText('Recent')).toBeTruthy()
    await user.click(option(/Outflow is €10\.00/)!)
    expect(screen.getByRole('button', { name: 'Remove Outflow is €10.00' })).toBeTruthy()
    expect(screen.getByTestId('row-r2')).toBeTruthy()
  })
})

describe('on a desktop', () => {
  afterEach(resetViewport)

  test('Enter adds the marked suggestion, ↓ marks the next; Backspace marks the last chip, then takes it off', async () => {
    setViewportWidth(1280)
    const { user } = setup()
    await user.click(await field())
    await waitFor(() => expect(option(/^Uncleared, 1 row$/)).toBeTruthy())
    await user.type(await field(), 'uncl')
    await user.keyboard('{ArrowDown}{Enter}')
    expect(screen.getByRole('button', { name: 'Remove Uncleared' })).toBeTruthy()
    expect(await screen.findByTestId('row-r2')).toBeTruthy()
    expect(screen.queryByTestId('row-r1')).toBe(null)
    // nothing marked by hand: Enter takes the top one, "Anything contains"…
    await user.type(await field(), 'coff{Enter}')
    expect(screen.getByRole('button', { name: 'Remove “coff”' })).toBeTruthy()
    // …or what the text names exactly
    await user.type(await field(), 'coffee{Enter}')
    expect(screen.getByRole('button', { name: 'Remove Payee: Coffee' })).toBeTruthy()
    await user.keyboard('{Backspace}')
    expect(screen.getByRole('button', { name: 'Remove Payee: Coffee' }).parentElement!.dataset.armed).toBe('true')
    await user.keyboard('{Backspace}')
    expect(screen.queryByRole('button', { name: 'Remove Payee: Coffee' })).toBe(null)
    expect(screen.getByRole('button', { name: 'Remove “coff”' }).parentElement!.dataset.armed).toBe(undefined)
    expect(screen.getByRole('button', { name: 'Remove Uncleared' })).toBeTruthy()
    // the balances stay on a desktop
    expect(screen.getByText('€3,064.50')).toBeTruthy()
  })
})
