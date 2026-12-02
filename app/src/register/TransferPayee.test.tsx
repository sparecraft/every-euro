// Transfers in the payee field (docs/bank-sync.md §7) against a mocked client: the register names a
// transfer side "Transfer to/from <account>"; the edit form's payee list offers a transfer to each
// other open account; choosing one for a saved row lists transfer_partners(), the closest chosen,
// and saves through set_transfer() (the row's own changes first, through update_transaction());
// "Create the other side" sends no partner; the category follows the other account; an ordinary
// payee for a transfer side ends it (undo_transfer(), then update_transaction() with the version
// and date it returned, without the "(dated …)" note); a new row with a transfer payee goes through
// save_transfer(). The rows offered follow a changed amount; a failed link retries from the saved
// version; the focus stays on the field; a kept offline add offers no transfers.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test, vi } from 'vitest'
import type { TransferPartner } from '../api/register'
import type { AccountBalance, RegisterRow } from '../api/types'
import { BUDGET, categories, groups } from '../test/fixtureA'
import { mockDb, type Responder } from '../test/mockDb'
import { pick } from '../test/picker'
import { renderWithDb } from '../test/render'
import { resetViewport, setViewportWidth } from '../test/viewport'
import { PayeeField } from './PayeeField'
import { RegisterView } from './RegisterView'

const current: AccountBalance = {
  account_id: 'current', account_name: 'Current', on_budget: true, currency: 'EUR', closed: false,
  balance_native: 307450, balance_budget: 307450, cleared_balance: 307450, working_balance: 306450,
}
const savings: AccountBalance = { ...current, account_id: 'savings', account_name: 'Savings', balance_native: 0, balance_budget: 0,
  cleared_balance: 0, working_balance: 0 }
const pension: AccountBalance = { ...savings, account_id: 'pension', account_name: 'Pension', on_budget: false }

const row = (patch: Partial<RegisterRow>): RegisterRow => ({
  id: 'r1', date: '2027-01-05', account_id: 'current', account_name: 'Current', on_budget: true, account_currency: 'EUR',
  payee_id: 'p1', payee_name: 'Revolut', category_id: null, category_name: null, role: 'activity',
  transfer_id: null, transfer_account_id: null, transfer_account_name: null, amount: -4550, amount_budget: -4550,
  memo: null, cleared: 'cleared', approved: false, kind: 'normal', is_split: false, lines: null, version: 2, ...patch,
})
const partner = (patch: Partial<TransferPartner>): TransferPartner => ({
  id: 's1', date: '2027-01-05', bank_date: '2027-01-05', account_id: 'savings', account_name: 'Savings', payee_name: 'From Current',
  bank_payee_raw: 'TRANSFER FROM CURRENT', amount: 4550, amount_budget: 4550, memo: null, category_id: null, category_name: null,
  pending: false, from_bank: true, ...patch,
})
const sideOf = row({ id: 't1', payee_name: 'Revolut', transfer_id: 'x1', transfer_account_id: 'savings', transfer_account_name: 'Savings',
  approved: true, version: 5 })

function setup(rows: RegisterRow[] = [row({})], rpc: Record<string, Responder> = {}) {
  const m = mockDb(
    {
      account_balances: { data: [current, savings, pension] }, update_transaction: { data: 3 },
      transfer_partners: { data: [partner({}), partner({ id: 's2', date: '2027-01-08', bank_date: '2027-01-08', payee_name: 'Top-up',
        category_id: 'fun', category_name: 'Fun', pending: true })] },
      set_transfer: { data: { transfer_id: 'x9', partner_id: 's1', created: false, version: 4 } },
      undo_transfer: { data: { version: 6, date: '2027-01-04', partner_id: 's1', partner_deleted: false } },
      save_transfer: { data: 'x10' }, ...rpc,
    },
    {
      v_transactions: { data: rows }, categories: { data: categories }, category_groups: { data: groups },
      payees: { data: [{ id: 'p1', name: 'Revolut' }, { id: 'p2', name: 'Dad' }] },
    },
  )
  renderWithDb(<RegisterView budgetId={BUDGET} accountId="current" today="2027-02-28" onAccountClosed={vi.fn()} />, m)
  return { m, user: userEvent.setup() }
}

const open = async (user: ReturnType<typeof userEvent.setup>, name: RegExp) => {
  await user.click(await screen.findByRole('button', { name }))
  return screen.getByRole('dialog', { name: 'Edit transaction' })
}
const choosePayee = async (user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement, option: string) => {
  await user.click(within(dialog).getByRole('combobox', { name: 'Payee' }))
  await user.click(await within(dialog).findByRole('option', { name: new RegExp(`^${option}`) }))
}

describe('transfers in the payee field', () => {
  test('the register names a transfer side by its other account; its category cell is empty', async () => {
    setup([sideOf])
    expect(await screen.findByRole('button', { name: 'Edit Transfer to Savings on 2027-01-05' })).toBeTruthy()
    expect(screen.getByText('Transfer to Savings')).toBeTruthy()
  })

  test('the payee list offers a transfer to each other open account, tracking ones marked, then saved payees', async () => {
    const { user } = setup()
    const dialog = await open(user, /Edit Revolut/)
    await user.click(within(dialog).getByRole('combobox', { name: 'Payee' }))
    const transfers = await within(dialog).findByRole('group', { name: 'Payments and Transfers' })
    expect(within(transfers).getAllByRole('option').map((o) => o.textContent)).toEqual(['Transfer to Savings', 'Transfer to Pensiontracking'])
    expect(within(within(dialog).getByRole('group', { name: 'Saved payees' })).getAllByRole('option').map((o) => o.textContent))
      .toEqual(['Dad', 'Revolut'])
  })

  test('a saved row linked to the closest row there, through set_transfer; no category between two budget accounts', async () => {
    const { m, user } = setup()
    const dialog = await open(user, /Edit Revolut/)
    await choosePayee(user, dialog, 'Transfer to Savings')
    expect(within(dialog).getByRole('combobox', { name: 'Payee' }).textContent).toContain('Transfer to Savings')
    expect(within(dialog).getByTestId('no-category').textContent).toBe('No category needed')
    const choices = await within(dialog).findByRole('group', { name: 'The other side in Savings' })
    await waitFor(() => expect((within(choices).getAllByRole('radio')[0] as HTMLInputElement).checked).toBe(true))
    expect(within(choices).getAllByRole('radio')).toHaveLength(3)
    expect(choices.textContent).toContain('now Fun')
    expect(choices.textContent).toContain('Pending')
    expect(m.callsTo('transfer_partners')[0]!.args).toEqual({ p_txn: 'r1' })
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('set_transfer')).toHaveLength(1))
    expect(m.callsTo('set_transfer')[0]!.args).toEqual({
      p_txn: 'r1', p_version: 2, p_account: 'savings', p_partner: 's1', p_category: null, p_other_amount: null,
    })
    expect(m.callsTo('update_transaction')).toEqual([])
    expect(await screen.findByText('Saved as a transfer with the Savings row.')).toBeTruthy()
  })

  test('"Create the other side" sends no partner; a changed date is saved first, with its version passed on', async () => {
    const { m, user } = setup(undefined, { set_transfer: { data: { transfer_id: 'x9', partner_id: 'n1', created: true, version: 4 } } })
    const dialog = await open(user, /Edit Revolut/)
    await user.clear(within(dialog).getByLabelText('Date'))
    await user.type(within(dialog).getByLabelText('Date'), '2027-01-06')
    await choosePayee(user, dialog, 'Transfer to Savings')
    await user.click(await within(dialog).findByRole('radio', { name: /None of these: create the other side/ }))
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('set_transfer')).toHaveLength(1))
    expect(m.callsTo('update_transaction')[0]!.args).toMatchObject({ p_txn: 'r1', p_version: 2, p_date: '2027-01-06', p_payee: 'Revolut' })
    expect(m.callsTo('set_transfer')[0]!.args).toMatchObject({ p_version: 3, p_partner: null })
    expect(await screen.findByText('Saved as a transfer; its other side was added to Savings.')).toBeTruthy()
  })

  test('a transfer to a tracking account takes a category on the budget side', async () => {
    const { m, user } = setup(undefined, { transfer_partners: { data: [] } })
    const dialog = await open(user, /Edit Revolut/)
    await choosePayee(user, dialog, 'Transfer to Pension')
    expect(within(dialog).queryByTestId('no-category')).toBe(null)
    expect(within(dialog).getByText(/Money leaving the budget is spending/)).toBeTruthy()
    await pick(user, within(dialog).getByRole('combobox', { name: 'Category' }), 'fun')
    // nothing to link there: creating the other side is the only choice, and chosen
    const only = await within(dialog).findByRole('radio', { name: /Create the other side in Pension/ })
    await waitFor(() => expect((only as HTMLInputElement).checked).toBe(true))
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('set_transfer')).toHaveLength(1))
    expect(m.callsTo('set_transfer')[0]!.args).toMatchObject({ p_account: 'pension', p_partner: null, p_category: 'fun' })
  })

  test('an ordinary payee for a transfer side ends the transfer, then saves the row with the version and date returned', async () => {
    const { m, user } = setup([sideOf])
    const dialog = await open(user, /Edit Transfer to Savings/)
    // its accounts, amount and date change in the transfer sheet while it is one
    expect(within(dialog).getByRole('button', { name: 'Edit transfer' })).toBeTruthy()
    await user.click(within(dialog).getByRole('combobox', { name: 'Payee' }))
    await user.type(within(dialog).getByRole('combobox', { name: 'Payee' }), 'Dad')
    expect(within(dialog).queryByRole('button', { name: 'Edit transfer' })).toBe(null)
    expect(within(dialog).getByRole('status').textContent).toMatch(/undoes the transfer with Savings\. Its other side goes too, unless the bank sent it/)
    await pick(user, within(dialog).getByRole('combobox', { name: 'Category' }), 'fun')
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('update_transaction')).toHaveLength(1))
    expect(m.callsTo('undo_transfer')[0]!.args).toEqual({ p_txn: 't1', p_version: 5 })
    expect(m.callsTo('update_transaction')[0]!.args).toEqual({
      p_txn: 't1', p_version: 6, p_account: 'current', p_date: '2027-01-04', p_amount: -4550, p_payee: 'Dad', p_category: 'fun',
      p_memo: null, p_cleared: 'cleared', p_approved: true,
    })
    expect(await screen.findByText('Transfer undone; the Savings row stays as a row of its own.')).toBeTruthy()
  })

  test('when the save after the undo fails, the form says the transfer is undone all the same', async () => {
    const { m, user } = setup([sideOf], {
      undo_transfer: { data: { version: 6, date: '2027-01-05', partner_id: 's1', partner_deleted: true } },
      update_transaction: { error: { code: 'P0001', message: 'the category is hidden' } },
    })
    const dialog = await open(user, /Edit Transfer to Savings/)
    await user.click(within(dialog).getByRole('combobox', { name: 'Payee' }))
    await user.type(within(dialog).getByRole('combobox', { name: 'Payee' }), 'Dad')
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('update_transaction')).toHaveLength(1))
    expect(await screen.findByText('The transfer is undone, but the rest was not saved: The category is hidden.')).toBeTruthy()
  })

  test('deleting a transfer side says the other side goes unless the bank sent it', async () => {
    const { m, user } = setup([sideOf], { delete_transaction: { data: 1 } })
    const dialog = await open(user, /Edit Transfer to Savings/)
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }))
    expect(within(dialog).getByText('Its other side goes too, unless the bank sent it.')).toBeTruthy()
    await user.click(within(dialog).getByRole('button', { name: 'Tap again to delete' }))
    await waitFor(() => expect(m.callsTo('delete_transaction')).toHaveLength(1))
  })

  test('a new row with a transfer payee adds both sides through save_transfer', async () => {
    const { m, user } = setup()
    await user.click(await screen.findByRole('button', { name: 'Add' }))
    const dialog = screen.getByRole('dialog', { name: 'Add transaction' })
    await user.type(within(dialog).getByRole('textbox', { name: 'Amount' }), '120')
    await choosePayee(user, dialog, 'Transfer to Savings')
    expect(within(dialog).getByText('Saving adds the other side in Savings.')).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: 'Split across categories' })).toBe(null)
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(m.callsTo('save_transfer')).toHaveLength(1))
    expect(m.callsTo('save_transfer')[0]!.args).toMatchObject({
      p_budget: BUDGET, p_transfer: null, p_date: '2027-02-28', p_from_account: 'current', p_to_account: 'savings', p_amount: 12000,
      p_to_amount: null, p_category: null,
    })
    expect(m.callsTo('add_transaction')).toEqual([])
  })

  test('a changed amount lists the rows for the new amount, saved first; a failed link is retried from the saved version', async () => {
    let calls = 0
    const { m, user } = setup(undefined, {
      set_transfer: () => (++calls === 1 ? { error: { code: '40001', message: 'could not serialize access' } }
        : { data: { transfer_id: 'x9', partner_id: 's1', created: false, version: 5 } }),
    })
    const dialog = await open(user, /Edit Revolut/)
    const amount = within(dialog).getByRole('textbox', { name: 'Amount' })
    await user.clear(amount)
    await user.type(amount, '50')
    await choosePayee(user, dialog, 'Transfer to Savings')
    await waitFor(() => expect(m.callsTo('transfer_partners').some((c) => c.args.p_amount === -5000)).toBe(true))
    expect(m.callsTo('transfer_partners').at(-1)!.args).toEqual({ p_txn: 'r1', p_amount: -5000 })
    await user.click(await within(dialog).findByRole('radio', { name: /^5 Jan/ }))
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('set_transfer')).toHaveLength(1))
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('set_transfer')).toHaveLength(2))
    // the amount was saved once; the retry starts from the version that save returned
    expect(m.callsTo('update_transaction')).toHaveLength(1)
    expect(m.callsTo('update_transaction')[0]!.args).toMatchObject({ p_version: 2, p_amount: -5000 })
    expect(m.callsTo('set_transfer')[1]!.args).toMatchObject({ p_version: 3, p_partner: 's1' })
  })

  test('ending a transfer saves the memo without the "(dated …)" note linking wrote', async () => {
    const { m, user } = setup([{ ...sideOf, memo: 'top-up (dated 2027-01-07)' }])
    const dialog = await open(user, /Edit Transfer to Savings/)
    await user.click(within(dialog).getByRole('combobox', { name: 'Payee' }))
    await user.type(within(dialog).getByRole('combobox', { name: 'Payee' }), 'Dad')
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('update_transaction')).toHaveLength(1))
    expect(m.callsTo('update_transaction')[0]!.args).toMatchObject({ p_memo: 'top-up', p_date: '2027-01-04' })
  })

  test('from the keyboard on a wide screen, the chosen transfer keeps the focus', async () => {
    setViewportWidth(1024)
    try {
      const { user } = setup()
      const dialog = await open(user, /Edit Revolut/)
      await user.click(within(dialog).getByRole('combobox', { name: 'Payee' }))
      await user.keyboard('{ArrowDown}{Enter}')
      const field = within(dialog).getByRole('combobox', { name: 'Payee' })
      expect(field.tagName).toBe('BUTTON')
      expect(field.textContent).toContain('Transfer to Savings')
      expect(document.activeElement).toBe(field)
    } finally {
      resetViewport()
    }
  })

  test('typing over a chosen transfer makes the row an ordinary one again', async () => {
    const { m, user } = setup()
    const dialog = await open(user, /Edit Revolut/)
    await choosePayee(user, dialog, 'Transfer to Savings')
    await user.click(within(dialog).getByRole('combobox', { name: 'Payee' }))
    await user.type(within(dialog).getByRole('combobox', { name: 'Payee' }), 'Dad')
    expect(within(dialog).queryByRole('group', { name: 'The other side in Savings' })).toBe(null)
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('update_transaction')).toHaveLength(1))
    expect(m.callsTo('update_transaction')[0]!.args).toMatchObject({ p_payee: 'Dad' })
    expect(m.callsTo('set_transfer')).toEqual([])
  })
})

test('without transfers (an add kept offline) the payee list offers payees only', async () => {
  const user = userEvent.setup()
  renderWithDb(<PayeeField value={{ payee: '', transferTo: null }} onChange={vi.fn()} payees={[{ id: 'p1', name: 'Dad' }]}
                           accounts={[current, savings]} ownAccountId="current" outflow transfers={false} />, mockDb())
  await user.click(screen.getByRole('combobox', { name: 'Payee' }))
  expect(screen.queryByRole('group', { name: 'Payments and Transfers' })).toBe(null)
  expect(screen.getByRole('option', { name: 'Dad' })).toBeTruthy()
})
