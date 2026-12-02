// Linking a bank account against a mocked client: a new account through open_account() in the
// feed's currency with the offered opening balance and date, or an existing account of that
// currency; then map_bank_account() and apply_held_rows() until nothing waits.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test, vi } from 'vitest'
import type { BankAccount, BankAccountSummary } from '../api/connections'
import type { AccountBalance } from '../api/types'
import { mockDb, type Responder } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { MapSheet } from './MapSheet'

const feed: BankAccount = {
  id: 'ba1', connection_id: 'c1', name: 'Current Account', iban_masked: 'IE00…0001', currency: 'EUR', account_id: null,
  balance_amount: 304590, balance_type: 'CLBD', balance_date: '2026-10-21', accounts: null,
}
const summary: BankAccountSummary = {
  bank_account_id: 'ba1', name: 'Current Account', currency: 'EUR', balance_amount: 304590, balance_type: 'CLBD',
  balance_date: '2026-10-21', held_rows: 1100, booked_rows: 1098, earliest: '2026-06-15', latest: '2026-10-21',
  opening_balance: 133500, opened_on: '2026-06-15',
}
const balance = (patch: Partial<AccountBalance>): AccountBalance => ({
  account_id: 'a-eur', account_name: 'Old Current', on_budget: true, currency: 'EUR', closed: false, balance_native: 0,
  balance_budget: 0, cleared_balance: 0, working_balance: 0, ...patch,
})

function setup(rpc: Record<string, Responder> = {}) {
  let round = 0
  const m = mockDb({
    bank_account_summary: { data: summary },
    account_balances: { data: [balance({}), balance({ account_id: 'a-usd', account_name: 'Dollars', currency: 'USD' }),
                               balance({ account_id: 'a-old', account_name: 'Closed One', closed: true })] },
    open_account: { data: 'new-acct' },
    map_bank_account: { data: { bank_account_id: 'ba1', account_id: 'new-acct', applied: 500, remaining: 600, new: 500 } },
    apply_held_rows: () => {
      round += 1
      return { data: { accounts: [{ bank_account_id: 'ba1', applied: round === 1 ? 500 : 100, remaining: round === 1 ? 100 : 0 }],
                       remaining: round === 1 ? 100 : 0 } }
    },
    ...rpc,
  }, { budgets: { data: [{ id: 'bW', name: 'Alice', currency: 'EUR', is_staging: false }, { id: 'bH', name: 'Household', currency: 'EUR', is_staging: false }] } })
  const onClose = vi.fn()
  renderWithDb(<MapSheet bankAccount={feed} onClose={onClose} today="2026-10-22" />, m)
  return { m, onClose, user: userEvent.setup() }
}

/** The sheet once the summary and budgets are in. */
async function form() {
  await screen.findByRole('button', { name: 'Link and import' })
  return screen.getByRole('dialog', { name: 'Link Current Account' })
}

describe('MapSheet', () => {
  test('a new account in the feed\'s currency, with the offered opening balance and date; every waiting row imported', async () => {
    const { m, user } = setup()
    const dialog = await form()
    expect(within(dialog).getByText(/1100 rows wait from 2026-06-15 to 2026-10-21 in EUR/)).toBeTruthy()
    expect((within(dialog).getByRole('textbox', { name: 'Opening balance' }) as HTMLInputElement).value).toBe('1335.00')
    expect((within(dialog).getByLabelText('Opened on') as HTMLInputElement).value).toBe('2026-06-15')
    expect((within(dialog).getByRole('textbox', { name: 'Account name' }) as HTMLInputElement).value).toBe('Current Account')
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Budget' }), 'bH')
    await user.click(within(dialog).getByRole('button', { name: 'Link and import' }))
    expect(await within(dialog).findByText('Linked. 1100 rows imported.')).toBeTruthy()
    expect(m.callsTo('open_account')[0]!.args).toEqual({
      p_budget: 'bH', p_name: 'Current Account', p_kind: 'checking', p_on_budget: true, p_opened_on: '2026-06-15',
      p_balance: 133500, p_currency: 'EUR',
    })
    expect(m.callsTo('map_bank_account')[0]!.args).toEqual({ p_bank_account: 'ba1', p_account: 'new-acct' })
    expect(m.callsTo('apply_held_rows').map((c) => c.args)).toEqual([{ p_connection: 'c1' }, { p_connection: 'c1' }])
  })

  test('an existing account: only open ones in the feed\'s currency are offered; nothing is opened', async () => {
    const { m, user } = setup({ map_bank_account: { data: { applied: 3, remaining: 0 } } })
    const dialog = await form()
    await user.click(within(dialog).getByRole('button', { name: 'An existing one' }))
    const select = await within(dialog).findByRole('combobox', { name: 'Existing account' })
    await waitFor(() => expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['Choose…', 'Old Current']))
    await user.click(within(dialog).getByRole('button', { name: 'Link and import' }))
    expect(await within(dialog).findByText('Choose the account this bank account feeds.')).toBeTruthy()
    await user.selectOptions(select, 'a-eur')
    await user.click(within(dialog).getByRole('button', { name: 'Link and import' }))
    expect(await within(dialog).findByText('Linked. 3 rows imported.')).toBeTruthy()
    expect(m.callsTo('open_account')).toEqual([])
    expect(m.callsTo('map_bank_account')[0]!.args).toEqual({ p_bank_account: 'ba1', p_account: 'a-eur' })
    expect(m.callsTo('apply_held_rows')).toEqual([])
  })

  test('the database\'s refusal is shown; rows that cannot import yet are reported', async () => {
    const { user } = setup({ map_bank_account: { error: { code: '22023', message: 'another bank account is already linked to Old Current' } } })
    const dialog = await form()
    await user.click(within(dialog).getByRole('button', { name: 'Link and import' }))
    expect(await within(dialog).findByText('Another bank account is already linked to Old Current')).toBeTruthy()
  })

  test('a link whose rows wait for a rate says so', async () => {
    const { m, user } = setup({ map_bank_account: { data: { applied: 0, remaining: 4, error: 'no USD rate on or before 2026-01-05' } } })
    const dialog = await form()
    await user.click(within(dialog).getByRole('button', { name: 'Link and import' }))
    expect(await within(dialog).findByText('Linked. 0 rows imported; the rest wait: no USD rate on or before 2026-01-05')).toBeTruthy()
    expect(m.callsTo('apply_held_rows')).toEqual([])
  })

  test('trying again after a failed link links the account already opened, never a second one', async () => {
    let attempt = 0
    const { m, user } = setup({
      map_bank_account: () => {
        attempt += 1
        return attempt === 1 ? { error: { message: 'Failed to fetch' } } : { data: { applied: 1100, remaining: 0 } }
      },
    })
    const dialog = await form()
    await user.click(within(dialog).getByRole('button', { name: 'Link and import' }))
    expect(await within(dialog).findByText(/The new account is open; linking again uses it/)).toBeTruthy()
    expect((within(dialog).getByRole('combobox', { name: 'Budget' }) as HTMLSelectElement).disabled).toBe(true)
    await user.click(within(dialog).getByRole('button', { name: 'Link and import' }))
    expect(await within(dialog).findByText('Linked. 1100 rows imported.')).toBeTruthy()
    expect(m.callsTo('open_account')).toHaveLength(1)
    expect(m.callsTo('map_bank_account').map((c) => c.args.p_account)).toEqual(['new-acct', 'new-acct'])
  })
})

