// Opening an account by hand (rules §7, §12): the currency field sends an ISO code to
// open_account(), or nothing for the budget's own currency. The way into the combined register:
// the "All accounts" card and the Cash and Tracking headings.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { AccountBalance } from '../api/types'
import { mockDb } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { resetViewport, setViewportWidth } from '../test/viewport'
import { AccountsView } from './AccountsView'

afterEach(() => resetViewport())

function setup() {
  const m = mockDb({ account_balances: { data: [] }, open_account: { data: 'new-id' } })
  const onOpen = vi.fn()
  renderWithDb(<AccountsView budgetId="bW" today="2026-10-22" onOpen={onOpen} />, m)
  return { m, onOpen, user: userEvent.setup() }
}

describe('AccountsView: opening an account', () => {
  test('a USD account sends its currency; a bad code is refused', async () => {
    const { m, onOpen, user } = setup()
    await user.click(await screen.findByRole('button', { name: 'Add account' }))
    const dialog = screen.getByRole('dialog', { name: 'Add account' })
    await user.type(within(dialog).getByRole('textbox', { name: 'Account name' }), 'Dollars')
    await user.type(within(dialog).getByRole('textbox', { name: 'Currency' }), 'us')
    await user.click(within(dialog).getByRole('button', { name: 'Add account' }))
    expect(await within(dialog).findByText('The currency is a three-letter code, such as EUR or USD.')).toBeTruthy()
    expect(m.callsTo('open_account')).toEqual([])
    await user.type(within(dialog).getByRole('textbox', { name: 'Currency' }), 'd')
    expect((within(dialog).getByRole('textbox', { name: 'Currency' }) as HTMLInputElement).value).toBe('USD')
    await user.click(within(dialog).getByRole('button', { name: 'Add account' }))
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith('new-id'))
    expect(m.callsTo('open_account')[0]!.args).toMatchObject({ p_name: 'Dollars', p_currency: 'USD', p_balance: 0 })
  })

  test('no currency: the budget\'s own', async () => {
    const { m, user } = setup()
    await user.click(await screen.findByRole('button', { name: 'Add account' }))
    const dialog = screen.getByRole('dialog', { name: 'Add account' })
    await user.type(within(dialog).getByRole('textbox', { name: 'Account name' }), 'Wallet')
    await user.click(within(dialog).getByRole('button', { name: 'Add account' }))
    await waitFor(() => expect(m.callsTo('open_account')).toHaveLength(1))
    expect(m.callsTo('open_account')[0]!.args).toMatchObject({ p_name: 'Wallet', p_currency: null })
  })
})

const acct = (account_id: string, account_name: string, on_budget: boolean, cents: number, closed = false): AccountBalance => ({
  account_id, account_name, on_budget, currency: 'EUR', closed, balance_native: cents, balance_budget: cents,
  cleared_balance: cents, working_balance: cents,
})

describe('AccountsView: the combined register', () => {
  test('"All accounts" at the top with every open account\'s total; the Cash and Tracking headings open theirs', async () => {
    const m = mockDb({ account_balances: { data: [
      acct('current', 'Current', true, 306450), acct('wallet', 'Wallet', true, 5000), acct('isa', 'ISA', false, 1523457),
      acct('old', 'Old', true, 99999, true),
    ] } })
    const onAll = vi.fn()
    renderWithDb(<AccountsView budgetId="bW" today="2026-10-22" onOpen={vi.fn()} onAll={onAll} />, m)
    const user = userEvent.setup()
    const all = await screen.findByRole('button', { name: /^All accounts/ })
    expect(all.textContent).toContain('3 open accounts')
    expect(all.textContent).toContain('€18,349.07')
    await user.click(all)
    expect(onAll).toHaveBeenLastCalledWith('all')
    await user.click(screen.getByRole('button', { name: 'Cash accounts' }))
    expect(onAll).toHaveBeenLastCalledWith('cash')
    await user.click(screen.getByRole('button', { name: 'Tracking accounts' }))
    expect(onAll).toHaveBeenLastCalledWith('tracking')
    // the closed accounts' heading is no way in
    expect(screen.queryByRole('button', { name: 'Closed' })).toBe(null)
  })
})

describe('AccountsView: the header', () => {
  const one: AccountBalance = {
    account_id: 'cur', account_name: 'Current', on_budget: true, currency: 'EUR', closed: false,
    balance_native: 1000, balance_budget: 1000, cleared_balance: 1000, working_balance: 1000,
  }
  const header = () => screen.getByRole('heading', { name: 'Accounts' }).closest('header')!

  test('on the phone Add account is a round + beside the title, named for a screen reader', async () => {
    renderWithDb(<AccountsView budgetId="bW" today="2026-10-22" onOpen={vi.fn()} />, mockDb({ account_balances: { data: [one] } }))
    const add = await within(await waitFor(header)).findByRole('button', { name: 'Add account' })
    expect(add.textContent).toBe('')
    await userEvent.setup().click(add)
    expect(screen.getByRole('dialog', { name: 'Add account' })).toBeTruthy()
  })

  test('on a tablet and a desktop it keeps its words', async () => {
    for (const width of [768, 1280]) {
      setViewportWidth(width)
      const { unmount } = renderWithDb(<AccountsView budgetId="bW" today="2026-10-22" onOpen={vi.fn()} />, mockDb({ account_balances: { data: [one] } }))
      expect((await within(await waitFor(header)).findByRole('button', { name: 'Add account' })).textContent).toBe('Add account')
      unmount()
    }
  })
})
