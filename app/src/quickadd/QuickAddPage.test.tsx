// The quick-add screen (QuickAddPage): the add-transaction sheet filled in from the link, what
// could not be used said in a notice, adding goes on to the account's register, closing to Accounts.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { AccountBalance } from '../api/types'
import { categories, groups } from '../test/fixtureA'
import { mockDb } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { sectionOf } from '../pages/AppShell'
import { QuickAddPage } from './QuickAddPage'

afterEach(() => localStorage.clear())

const acct = (account_id: string, account_name: string, on_budget = true): AccountBalance => ({
  account_id, account_name, on_budget, currency: 'EUR', closed: false, balance_native: 0, balance_budget: 0, cleared_balance: 0,
  working_balance: 0,
})

/** The sheet once the budget is in (until then it shows placeholder rows under the same title). */
async function form() {
  await screen.findByRole('textbox', { name: 'Amount' })
  return screen.getByRole('dialog', { name: 'Add transaction' })
}

function renderPage(search: Record<string, unknown>) {
  const m = mockDb(
    { account_balances: { data: [acct('current', 'Current'), acct('revolut', 'Revolut')] }, add_transaction: { data: 'new-id' } },
    {
      budgets: { data: [{ id: 'bW', name: 'Alice', currency: 'EUR', is_staging: false }] },
      categories: { data: categories }, category_groups: { data: groups }, payees: { data: [{ id: 'p1', name: 'Tesco' }] },
    },
  )
  const onAdded = vi.fn()
  const onCancel = vi.fn()
  renderWithDb(<QuickAddPage budgetId="bW" search={search} today="2026-10-23" onAdded={onAdded} onCancel={onCancel} />, m)
  return Object.assign(m, { onAdded, onCancel })
}

describe('a quick-add link', () => {
  test('opens the form filled in; adding goes on to that account', async () => {
    const m = renderPage({ amount: '12.40', payee: 'Tesco', category: 'groceries', account: 'revolut', memo: 'Lunch', date: '2026-10-20' })
    const dialog = await form()
    const field = (name: string) => within(dialog).getByLabelText(name) as HTMLInputElement
    expect((within(dialog).getByRole('combobox', { name: 'Account' }) as HTMLSelectElement).value).toBe('revolut')
    expect(field('Amount').value).toBe('12.40')
    expect(field('Payee').value).toBe('Tesco')
    expect(field('Memo').value).toBe('Lunch')
    expect(field('Date').value).toBe('2026-10-20')
    expect(within(dialog).getByRole('button', { name: 'Outflow' }).getAttribute('aria-pressed')).toBe('true')
    expect(within(dialog).getAllByText('Groceries').length).toBeGreaterThan(0)
    await userEvent.setup().click(within(dialog).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(m.callsTo('add_transaction')).toHaveLength(1))
    expect(m.callsTo('add_transaction')[0]!.args).toMatchObject({
      p_account: 'revolut', p_date: '2026-10-20', p_amount: -1240, p_payee: 'Tesco', p_category: 'groceries', p_memo: 'Lunch',
    })
    await waitFor(() => expect(m.onAdded).toHaveBeenCalledWith('revolut'))
    expect(m.onCancel).not.toHaveBeenCalled()
  })

  test('an inflow, to the account chosen in the form instead of the one the link named', async () => {
    const m = renderPage({ amount: '20', inflow: 1, account: 'current' })
    const dialog = await form()
    expect(within(dialog).getByRole('button', { name: 'Inflow' }).getAttribute('aria-pressed')).toBe('true')
    const user = userEvent.setup()
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Account' }), 'revolut')
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(m.onAdded).toHaveBeenCalledWith('revolut'))
    expect(m.callsTo('add_transaction')[0]!.args).toMatchObject({ p_account: 'revolut', p_amount: 2000, p_date: '2026-10-23' })
  })

  test('what the link gave that does not fit is said; closing without adding goes to Accounts', async () => {
    const m = renderPage({ amount: '4.50', category: 'Groceriez', account: 'Nowhere' })
    const dialog = await form()
    expect(await screen.findByText('No category is called “Groceriez”, so it is Uncategorised.')).toBeTruthy()
    expect(screen.getByText('No open account is called “Nowhere”, so it goes to Current.')).toBeTruthy()
    expect((within(dialog).getByRole('combobox', { name: 'Account' }) as HTMLSelectElement).value).toBe('current')
    await userEvent.setup().click(within(dialog).getByRole('button', { name: 'Close' }))
    expect(m.onCancel).toHaveBeenCalledTimes(1)
    expect(m.onAdded).not.toHaveBeenCalled()
    expect(m.callsTo('add_transaction')).toHaveLength(0)
  })

  test('a failed add keeps the form open; closing it then is a cancel', async () => {
    const m = renderPage({ amount: '4.50' })
    m.rpc.add_transaction = { error: { message: 'The account is closed.', code: 'EE422' } }
    const dialog = await form()
    const user = userEvent.setup()
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))
    expect(await screen.findByText('The account is closed.')).toBeTruthy()
    expect(screen.getByRole('dialog', { name: 'Add transaction' })).toBeTruthy()
    await user.click(within(dialog).getByRole('button', { name: 'Close' }))
    expect(m.onCancel).toHaveBeenCalledTimes(1)
    expect(m.onAdded).not.toHaveBeenCalled()
  })
})

describe('in the shell', () => {
  test('a quick-add link belongs to the Accounts tab', () => {
    expect(sectionOf('/b/x/add')).toBe('accounts')
  })
})
