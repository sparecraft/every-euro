// The register at desktop width: a dense table with outflow and inflow columns, a click selects a
// row, the arrow keys move the selection, C clears or unclears the selected row (update_transaction
// with only the cleared state changed) and Enter opens it in the side sheet. A cell's text is
// what it shows: the category cell's picker (a transparent select over the text) is left out;
// the cell itself is tested with the splits (Split.test.tsx).
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { AccountBalance, RegisterRow } from '../api/types'
import { BUDGET, categories, groups } from '../test/fixtureA'
import { mockDb } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { resetViewport, setViewportWidth } from '../test/viewport'
import { RegisterView } from './RegisterView'

beforeEach(() => setViewportWidth(1280))
afterEach(() => resetViewport())

const current: AccountBalance = {
  account_id: 'current', account_name: 'Current', on_budget: true, currency: 'EUR', closed: false,
  balance_native: 307450, balance_budget: 307450, cleared_balance: 307450, working_balance: 306450,
}
/** What a cell shows: a category cell's picker (a transparent select over the text) left out. */
const shown = (cell: HTMLElement) => {
  const copy = cell.cloneNode(true) as HTMLElement
  copy.querySelectorAll('select').forEach((s) => s.remove())
  return copy.textContent
}

const row = (patch: Partial<RegisterRow>): RegisterRow => ({
  id: 'r1', date: '2027-02-14', account_id: 'current', account_name: 'Current', on_budget: true, account_currency: 'EUR',
  payee_id: 'p1', payee_name: 'SuperValu', category_id: 'groceries', category_name: 'Groceries', role: 'activity',
  transfer_id: null, transfer_account_id: null, transfer_account_name: null, amount: -4550, amount_budget: -4550,
  memo: 'weekly shop', cleared: 'cleared', approved: true, kind: 'normal', is_split: false, lines: null, version: 2, ...patch,
})

function setup() {
  const m = mockDb(
    { account_balances: { data: [current] }, update_transaction: { data: 3 } },
    {
      v_transactions: { data: [
        row({}),
        row({ id: 'r2', payee_name: 'Coffee', amount: -1000, amount_budget: -1000, cleared: 'uncleared', memo: null, version: 1 }),
        row({ id: 'r4', payee_name: 'Hotel', amount: -15000, amount_budget: -15000, cleared: 'uncleared', memo: null,
          approved: false, bank_status: 'pending', date: '2027-02-20' }),
        row({ id: 'r3', payee_name: 'Salary', amount: 250000, amount_budget: 250000, role: 'income', category_id: 'inflow',
          category_name: 'Inflow: Ready to Assign', memo: null, version: 5, date: '2027-02-01' }),
      ] },
      categories: { data: categories }, category_groups: { data: groups }, payees: { data: [{ id: 'p1', name: 'SuperValu' }] },
    },
  )
  renderWithDb(<RegisterView budgetId={BUDGET} accountId="current" today="2027-02-28" onAccountClosed={vi.fn()} />, m)
  return { m, user: userEvent.setup() }
}

describe('the register on a desktop', () => {
  test('a table with date, payee, category, memo, outflow, inflow and cleared columns', async () => {
    setup()
    const table = await screen.findByRole('table', { name: 'Transactions' })
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent))
      .toEqual(['Date', 'Payee', 'Category', 'Memo', 'Outflow', 'Inflow', 'Cleared'])
    const cells = (id: string) => within(screen.getByTestId(`row-${id}`)).getAllByRole('cell').map(shown)
    expect(cells('r1').slice(0, 6)).toEqual(['14 Feb', 'SuperValu', 'Groceries', 'weekly shop', '€45.50', ''])
    expect(cells('r3').slice(4, 6)).toEqual(['', '€2,500.00'])
  })

  test('a row the bank has not booked says Pending, and New until approved; a booked one says neither', async () => {
    setup()
    const hotel = within(await screen.findByTestId('row-r4')).getAllByRole('cell')[1]!
    expect(within(hotel).getByText('Pending').className).toMatch(/caution/)
    expect(within(hotel).getByText('New')).toBeTruthy()
    const coffee = within(screen.getByTestId('row-r2')).getAllByRole('cell')[1]!
    expect(within(coffee).queryByText('Pending')).toBe(null)
    expect(within(coffee).queryByText('New')).toBe(null)
  })

  test('click selects, the arrow keys move, C toggles cleared, Enter edits in the side sheet', async () => {
    const { m, user } = setup()
    const first = await screen.findByTestId('row-r1')
    expect(first.tabIndex).toBe(0)
    await user.click(within(first).getAllByRole('cell')[3]!)
    expect(first.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(first)

    await user.keyboard('{ArrowDown}')
    const coffee = screen.getByTestId('row-r2')
    expect(coffee.getAttribute('aria-selected')).toBe('true')
    expect(first.getAttribute('aria-selected')).toBe('false')
    expect(document.activeElement).toBe(coffee)

    await user.keyboard('c')
    await waitFor(() => expect(m.callsTo('update_transaction')).toHaveLength(1))
    expect(m.callsTo('update_transaction')[0]!.args).toMatchObject({
      p_txn: 'r2', p_version: 1, p_amount: -1000, p_category: 'groceries', p_payee: 'Coffee', p_cleared: 'cleared',
    })

    await user.keyboard('{Enter}')
    const dialog = screen.getByRole('dialog', { name: 'Edit transaction' })
    expect((within(dialog).getByRole('combobox', { name: 'Payee' }) as HTMLInputElement).value).toBe('Coffee')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))

    await user.click(within(coffee).getAllByRole('cell')[0]!)
    await user.keyboard('{End}')
    expect(screen.getByTestId('row-r3').getAttribute('aria-selected')).toBe('true')
    await user.keyboard('{Escape}')
    expect(screen.getByTestId('row-r3').getAttribute('aria-selected')).toBe('false')
  })
})
