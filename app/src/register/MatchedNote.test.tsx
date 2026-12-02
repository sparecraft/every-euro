// A row the bank's payment joined (docs/bank-sync.md §4 "Rows the app wrote meet the bank's")
// against a mocked client: its edit sheet says what the person entered and what the bank sent,
// and "Not the same payment" calls unmatch_transaction() with the version read on a second tap,
// then closes. A row nothing joined has no such note; a reconciled one keeps its match.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test, vi } from 'vitest'
import type { AccountBalance, BankMatch, RegisterRow } from '../api/types'
import { BUDGET, categories, groups } from '../test/fixtureA'
import { mockDb } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { RegisterView } from './RegisterView'

const current: AccountBalance = {
  account_id: 'current', account_name: 'Current', on_budget: true, currency: 'EUR', closed: false,
  balance_native: 307450, balance_budget: 307450, cleared_balance: 307450, working_balance: 306450,
}
const matched: BankMatch = { amount: -6500, date: '2027-01-03', cleared: 'uncleared', bank_amount: -6515, source: 'enable_banking',
  how: 'pending', at: '2027-01-05T06:00:00Z' }
const row = (patch: Partial<RegisterRow>): RegisterRow => ({
  id: 'r1', date: '2027-01-05', account_id: 'current', account_name: 'Current', on_budget: true, account_currency: 'EUR',
  payee_id: 'p1', payee_name: 'Grocer', category_id: 'fun', category_name: 'Fun', role: 'activity',
  transfer_id: null, transfer_account_id: null, transfer_account_name: null, amount: -6515, amount_budget: -6515,
  memo: 'weekly shop', cleared: 'cleared', approved: true, kind: 'normal', is_split: false, lines: null, version: 4,
  bank_status: 'booked', bank_payee_raw: 'GROCER STORES 3021', matched, ...patch,
})

function setup(rows: RegisterRow[]) {
  const m = mockDb(
    { account_balances: { data: [current] }, unmatch_transaction: { data: { id: 'r1', version: 5, new_id: 'r9' } } },
    { v_transactions: { data: rows }, categories: { data: categories }, category_groups: { data: groups },
      payees: { data: [{ id: 'p1', name: 'Grocer' }] } },
  )
  renderWithDb(<RegisterView budgetId={BUDGET} accountId="current" today="2027-02-28" onAccountClosed={vi.fn()} />, m)
  return { m, user: userEvent.setup() }
}
const open = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen.findByRole('button', { name: /^Edit Grocer/ }))
  return screen.getByRole('dialog', { name: 'Edit transaction' })
}

describe('a row the bank\'s payment joined', () => {
  test('the sheet says what was entered and what the bank sent; Not the same payment separates them on a second tap', async () => {
    const { m, user } = setup([row({})])
    const dialog = await open(user)
    const note = within(dialog).getByTestId('matched-note')
    expect(note.textContent).toMatch(/The bank's payment joined your entry/)
    expect(note.textContent).toMatch(/You entered €65\.00 on 3 Jan; the bank sent €65\.15 on 5 Jan\./)
    await user.click(within(note).getByRole('button', { name: 'Not the same payment' }))
    expect(within(note).getByText(/goes back to how you typed it/)).toBeTruthy()
    expect(m.callsTo('unmatch_transaction')).toEqual([])
    await user.click(within(note).getByRole('button', { name: 'Tap again to separate them' }))
    await waitFor(() => expect(m.callsTo('unmatch_transaction')).toHaveLength(1))
    expect(m.callsTo('unmatch_transaction')[0]!.args).toEqual({ p_txn: 'r1', p_version: 4 })
    expect(await screen.findByText('Separated: the bank\'s payment is a row of its own; approve it on Review.')).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit transaction' })).toBe(null))
  })

  test('a pending one says so, without a second date when the bank kept the entry\'s', async () => {
    const { user } = setup([row({ bank_status: 'pending', date: '2027-01-03' })])
    const dialog = await open(user)
    expect(within(dialog).getByTestId('matched-note').textContent)
      .toMatch(/^The bank's pending payment joined your entryYou entered €65\.00 on 3 Jan; the bank sent €65\.15\.Not the same payment$/)
  })

  test('a reconciled one keeps its match', async () => {
    const { user } = setup([row({ cleared: 'reconciled' })])
    const dialog = await open(user)
    expect(within(dialog).getByText('It is reconciled, so it stays as it is.')).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: 'Not the same payment' })).toBe(null)
  })

  test('a row nothing joined has no note', async () => {
    const { user } = setup([row({ matched: null })])
    const dialog = await open(user)
    expect(within(dialog).queryByTestId('matched-note')).toBe(null)
  })
})
