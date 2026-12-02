// Currency views (budget-rules.md §12, Fixture B's rates): the net worth report's accounts today
// on v_net_worth with native, budget-currency and latest-rate values and the totals (here before
// the live database has the monthly view, so the total is today's); a foreign-currency register
// shows each row's EUR amount and rate, marks rows set by hand, and "Override EUR amount" sends
// update_transaction's p_amount_budget (signed like the row) while an EUR account offers none.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test, vi } from 'vitest'
import type { NetWorthRow } from '../api/accounts'
import type { AccountBalance, RegisterRow } from '../api/types'
import { BUDGET, categories, groups } from '../test/fixtureA'
import { mockDb } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { ReportsPage } from '../reports/ReportsPage'
import { RegisterView } from './RegisterView'

const budgets = { data: [{ id: BUDGET, name: 'Alice', currency: 'EUR', is_staging: false }] }
const missing = { error: { code: 'PGRST205', message: "Could not find the table 'public.v_net_worth_monthly'" } }
const netWorth = () => (
  <ReportsPage budgetId={BUDGET} report="net-worth" search={{}} current="2027-02" onReport={vi.fn()} onSearch={vi.fn()} onBack={vi.fn()} />
)

const nw = (patch: Partial<NetWorthRow>): NetWorthRow => ({
  account_id: 'current', account_name: 'Current', kind: 'checking', on_budget: true, currency: 'EUR',
  balance_native: 100000, balance_budget: 100000, rate_micro: null, rate_date: null, indicative: 100000, unrealised: 0, ...patch,
})

describe('net worth today', () => {
  test('per account native and EUR balances, the latest-rate value and unrealised difference, and totals', async () => {
    const m = mockDb({}, {
      budgets, v_net_worth_monthly: missing,
      v_net_worth: { data: [
        nw({}),
        // Example 28: 2,000.00 USD at 1.0500 is €1,904.76; at today's 1.0800 it is €1,851.85
        nw({ account_id: 'usd', account_name: 'USD Pocket', currency: 'USD', balance_native: 200000, balance_budget: 190476,
          rate_micro: 1080000, rate_date: '2027-02-10', indicative: 185185, unrealised: -5291 }),
        nw({ account_id: 'isa', account_name: 'ISA', kind: 'investment', on_budget: false, balance_native: 1523457,
          balance_budget: 1523457, indicative: 1523457 }),
      ] },
    })
    renderWithDb(netWorth(), m)
    const total = await screen.findByTestId('nw-total')
    expect(total.textContent).toContain('€18,139.33')
    expect(screen.getByTestId('nw-latest').textContent).toContain('€18,086.42')
    expect(screen.getByTestId('nw-unrealised').textContent).toContain('-€52.91')
    const usd = screen.getByTestId('nw-usd')
    expect(usd.textContent).toContain('US$2,000.00')
    expect(usd.textContent).toContain('€1,904.76')
    expect(usd.textContent).toContain('1 EUR = 1.0800 USD')
    expect(usd.textContent).toContain('€1,851.85')
    expect(within(screen.getByTestId('nw-current')).queryByText(/Unrealised/)).toBe(null)
    expect(m.callsTo('v_net_worth')[0]!.args).toMatchObject({ budget_id: BUDGET, closed: false })
  })

  test('a foreign account without a rate counts at its historical value and says so', async () => {
    const m = mockDb({}, {
      budgets, v_net_worth_monthly: missing,
      v_net_worth: { data: [nw({ account_id: 'usd', account_name: 'USD Pocket', currency: 'USD', balance_native: 5000,
        balance_budget: 4762, indicative: null, unrealised: null })] },
    })
    renderWithDb(netWorth(), m)
    expect((await screen.findByTestId('nw-latest')).textContent).toContain('€47.62')
    expect(screen.getByText('No ECB rate for USD yet.')).toBeTruthy()
    expect(screen.getByText(/USD Pocket count at their historical value/)).toBeTruthy()
  })
})

const usdAccount: AccountBalance = {
  account_id: 'usd', account_name: 'USD Pocket', on_budget: true, currency: 'USD', closed: false,
  balance_native: 194600, balance_budget: 185476, cleared_balance: 194600, working_balance: 194600,
}
const usdRow = (patch: Partial<RegisterRow>): RegisterRow => ({
  id: 'u1', date: '2027-02-03', account_id: 'usd', account_name: 'USD Pocket', on_budget: true, account_currency: 'USD',
  payee_id: 'p1', payee_name: 'Bookshop', category_id: 'fun', category_name: 'Fun', role: 'activity', transfer_id: null,
  transfer_account_id: null, transfer_account_name: null, amount: -5400, amount_budget: -5000, fx_rate_micro: 1080000,
  memo: null, cleared: 'cleared', approved: true, kind: 'normal', is_split: false, lines: null, version: 3, ...patch,
})

function setupUsd() {
  const m = mockDb(
    { account_balances: { data: [usdAccount] }, update_transaction: { data: 4 } },
    {
      budgets,
      v_transactions: { data: [
        usdRow({}),
        usdRow({ id: 'u2', payee_name: 'Cafe', amount: -1000, amount_budget: -950, fx_rate_micro: 1052632, version: 1 }),
        usdRow({ id: 'u3', payee_name: null, amount: -10000, amount_budget: -9259, transfer_id: 't1', role: 'transfer',
          transfer_account_id: 'current', transfer_account_name: 'Current', category_id: null, category_name: null }),
      ] },
      transactions: { data: [{ id: 'u2' }] },
      categories: { data: categories }, category_groups: { data: groups }, payees: { data: [{ id: 'p1', name: 'Bookshop' }] },
    },
  )
  renderWithDb(<RegisterView budgetId={BUDGET} accountId="usd" today="2027-02-15" onAccountClosed={vi.fn()} />, m)
  return { m, user: userEvent.setup() }
}

describe('a foreign-currency register', () => {
  test('each row shows its EUR amount with the rate; rows set by hand say so; the balance shows in EUR', async () => {
    const { m } = setupUsd()
    const first = await screen.findByTestId('fx-u1')
    expect(first.textContent).toContain('1 EUR = 1.0800 USD')
    expect(first.textContent).toContain('-€50.00')
    expect(first.textContent).not.toContain('set by hand')
    await waitFor(() => expect(screen.getByTestId('fx-u2').textContent).toContain('set by hand'))
    expect(screen.getByTestId('fx-u2').textContent).toContain('-€9.50')
    expect(screen.getByText('-US$54.00')).toBeTruthy()
    expect(screen.getByTestId('balance-budget').textContent).toContain('€1,854.76')
    expect(m.callsTo('transactions')[0]!.args).toMatchObject({ account_id: 'usd', amount_budget_overridden: true })
  })

  test('"Override EUR amount" sends p_amount_budget with the row\'s sign', async () => {
    const { m, user } = setupUsd()
    await user.click(await screen.findByRole('button', { name: /Edit Bookshop/ }))
    const dialog = screen.getByRole('dialog', { name: 'Edit transaction' })
    expect(within(dialog).getByTestId('fx-detail').textContent).toContain('1 EUR = 1.0800 USD')
    await user.click(within(dialog).getByRole('button', { name: 'Override EUR amount' }))
    const eur = within(dialog).getByRole('textbox', { name: 'EUR amount' })
    expect((eur as HTMLInputElement).value).toBe('50.00')
    await user.clear(eur)
    await user.type(eur, '49.62')
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('update_transaction')).toHaveLength(1))
    expect(m.callsTo('update_transaction')[0]!.args).toEqual({
      p_txn: 'u1', p_version: 3, p_account: 'usd', p_date: '2027-02-03', p_amount: -5400, p_payee: 'Bookshop',
      p_category: 'fun', p_memo: null, p_cleared: 'cleared', p_approved: true, p_amount_budget: -4962,
    })
  })

  test('without the override the edit leaves the EUR amount to the server; a transfer side offers none', async () => {
    const { m, user } = setupUsd()
    await user.click(await screen.findByRole('button', { name: /Edit Cafe/ }))
    let dialog = screen.getByRole('dialog', { name: 'Edit transaction' })
    expect(within(dialog).getByTestId('fx-detail').textContent).toContain('set by hand')
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('update_transaction')).toHaveLength(1))
    expect(m.callsTo('update_transaction')[0]!.args).not.toHaveProperty('p_amount_budget')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
    await user.click(screen.getByRole('button', { name: /Edit Transfer (to|from) Current on 2027-02-03/ }))
    dialog = screen.getByRole('dialog', { name: 'Edit transaction' })
    expect(within(dialog).getByTestId('fx-detail')).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: 'Override EUR amount' })).toBe(null)
  })

  test('an EUR account shows no EUR line and offers no override', async () => {
    const m = mockDb(
      { account_balances: { data: [{ ...usdAccount, account_id: 'current', account_name: 'Current', currency: 'EUR' }] } },
      {
        budgets,
        v_transactions: { data: [usdRow({ account_id: 'current', account_currency: 'EUR', amount: -5000, fx_rate_micro: null })] },
        categories: { data: categories }, category_groups: { data: groups }, payees: { data: [] },
      },
    )
    renderWithDb(<RegisterView budgetId={BUDGET} accountId="current" today="2027-02-15" onAccountClosed={vi.fn()} />, m)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /Edit Bookshop/ }))
    expect(screen.queryByTestId('fx-u1')).toBe(null)
    expect(screen.queryByTestId('fx-detail')).toBe(null)
    expect(m.callsTo('transactions')).toEqual([])
  })
})
