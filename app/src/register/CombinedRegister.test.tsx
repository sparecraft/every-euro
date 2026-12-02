// The combined register against a mocked client: the rows of a scope's open accounts in one
// filtered and limited read, each row naming its account (the phone's subtitle, the desktop's
// Account column), the scope's totals in the budget currency (a USD account's cleared amount
// converted row by row), the scope control, the per-account actions left out, a New row of any
// account approved where it is, "Load more", and the other phone's change arriving by Realtime.
// A cell's text leaves out the category cell's picker; splitting is tested in Split.test.tsx.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { scopeTotals, type AccountScope } from '../api/register'
import type { AccountBalance, RegisterRow } from '../api/types'
import { useDb } from '../api/db'
import { useBudgetRealtime } from '../realtime/useBudgetRealtime'
import { BUDGET, categories, groups } from '../test/fixtureA'
import { mockDb } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { pick } from '../test/picker'
import { resetViewport, setViewportWidth } from '../test/viewport'
import { CombinedRegisterView } from './CombinedRegisterView'

afterEach(() => { resetViewport(); localStorage.clear() })

const account = (patch: Partial<AccountBalance>): AccountBalance => ({
  account_id: 'current', account_name: 'Current', on_budget: true, currency: 'EUR', closed: false,
  balance_native: 306450, balance_budget: 306450, cleared_balance: 310000, working_balance: 306450, ...patch,
})
const accounts: AccountBalance[] = [
  account({}),
  account({ account_id: 'wallet', account_name: 'Wallet', balance_native: 5000, balance_budget: 5000, cleared_balance: 5000,
    working_balance: 5000 }),
  // 1,946.00 USD worth €1,854.76 at each row's rate; one uncleared row of -54.00 USD is -€50.00
  account({ account_id: 'usd', account_name: 'USD Pocket', currency: 'USD', balance_native: 194600, balance_budget: 185476,
    cleared_balance: 200000, working_balance: 194600 }),
  account({ account_id: 'isa', account_name: 'ISA', on_budget: false, balance_native: 1523457, balance_budget: 1523457,
    cleared_balance: 1523457, working_balance: 1523457 }),
  account({ account_id: 'old', account_name: 'Old Account', closed: true, balance_native: 0, balance_budget: 0, cleared_balance: 0,
    working_balance: 0 }),
]

/** What a cell shows: a category cell's picker (a transparent select over the text) left out. */
const shown = (cell: HTMLElement) => {
  const copy = cell.cloneNode(true) as HTMLElement
  copy.querySelectorAll('select').forEach((s) => s.remove())
  return copy.textContent
}

const row = (patch: Partial<RegisterRow>): RegisterRow => ({
  id: 'r1', date: '2027-02-20', account_id: 'current', account_name: 'Current', on_budget: true, account_currency: 'EUR',
  payee_id: 'p1', payee_name: 'Tesco', category_id: 'groceries', category_name: 'Groceries', role: 'activity',
  transfer_id: null, transfer_account_id: null, transfer_account_name: null, amount: -3550, amount_budget: -3550,
  memo: null, cleared: 'uncleared', approved: false, kind: 'normal', is_split: false, lines: null, version: 2, ...patch,
})
const rows: RegisterRow[] = [
  row({}),
  row({ id: 'r2', date: '2027-02-19', account_id: 'usd', account_name: 'USD Pocket', account_currency: 'USD', payee_name: 'Bookshop',
    category_id: null, category_name: null, role: 'uncategorised', amount: -5400, amount_budget: -5000, fx_rate_micro: 1080000,
    version: 7 }),
  row({ id: 'r3', date: '2027-02-18', account_id: 'wallet', account_name: 'Wallet', payee_name: 'Market', amount: -1500,
    amount_budget: -1500, cleared: 'cleared', approved: true, version: 1 }),
  row({ id: 'r4', date: '2027-02-10', account_id: 'isa', account_name: 'ISA', on_budget: false, payee_name: 'Market value',
    category_id: null, category_name: null, role: 'off_budget', amount: 2000, amount_budget: 2000, cleared: 'cleared',
    approved: true, version: 1 }),
]

/** v_transactions answers for the accounts asked about, at most `limit` rows. */
const registerOf = (list: RegisterRow[]) => (args: Record<string, unknown>) => {
  const ids = args.account_id as string[]
  return { data: list.filter((r) => ids.includes(r.account_id)).slice(0, args.limit as number) }
}

function setup(scope: AccountScope = 'all', { list = rows, onScope = vi.fn(), realtime = false } = {}) {
  const m = mockDb(
    { account_balances: { data: accounts }, update_transaction: { data: 8 }, add_transaction: { data: 'new-id' } },
    {
      budgets: { data: [{ id: BUDGET, name: 'Alice', currency: 'EUR', is_staging: false }] },
      v_transactions: registerOf(list),
      // the USD account's uncleared rows (amount_budget), and its rows set by hand (none)
      transactions: (args) => ({ data: args.cleared === 'uncleared' ? [{ account_id: 'usd', amount_budget: -5000 }] : [] }),
      categories: { data: categories }, category_groups: { data: groups }, payees: { data: [{ id: 'p1', name: 'Tesco' }] },
    },
  )
  function WithRealtime() {
    useBudgetRealtime(useDb(), BUDGET)
    return <CombinedRegisterView budgetId={BUDGET} scope={scope} today="2027-02-28" onScope={onScope} />
  }
  renderWithDb(realtime ? <WithRealtime /> : <CombinedRegisterView budgetId={BUDGET} scope={scope} today="2027-02-28" onScope={onScope} />, m)
  return { m, onScope, user: userEvent.setup() }
}

describe('the combined register on the phone', () => {
  test('the rows of every open account in one filtered, limited read; each row names its account', async () => {
    const { m } = setup()
    expect(await screen.findByRole('heading', { name: 'All accounts' })).toBeTruthy()
    expect(await screen.findByTestId('subtitle-r1')).toBeTruthy()
    expect(screen.getByTestId('subtitle-r1').textContent).toBe('Current · Groceries')
    expect(screen.getByTestId('subtitle-r2').textContent).toBe('USD Pocket · Uncategorised')
    expect(screen.getByTestId('subtitle-r4').textContent).toBe('ISA')
    // the closed account is left out
    expect(m.callsTo('v_transactions')[0]!.args).toMatchObject({
      budget_id: BUDGET, account_id: ['current', 'wallet', 'usd', 'isa'], limit: 100,
    })
    expect(within(screen.getByTestId('row-r1')).getByText('New')).toBeTruthy()
    expect(within(screen.getByTestId('row-r2')).getByText('New')).toBeTruthy()
    // the USD row carries its EUR amount, as in its own register
    expect(screen.getByTestId('fx-r2').textContent).toContain('-€50.00')
  })

  test('the balance cards are the scope\'s totals in EUR; the USD account\'s cleared amount is converted row by row', async () => {
    const { m } = setup()
    const cards = await screen.findByText('Balance')
    const dl = cards.closest('dl')!
    // 3,064.50 + 50.00 + 1,854.76 + 15,234.57, as the sidebar sums balance_budget
    expect(dl.textContent).toContain('Balance€20,203.83')
    // EUR accounts' cleared balances, and the USD account's €1,854.76 less its uncleared -€50.00
    expect(dl.textContent).toContain('Cleared€20,289.33')
    expect(dl.textContent).toContain('Uncleared-€85.50')
    expect(m.callsTo('transactions').find((c) => c.args.cleared === 'uncleared')!.args)
      .toMatchObject({ account_id: ['usd'], cleared: 'uncleared', deleted_at: null })
    expect(scopeTotals(accounts.slice(0, 2), 'EUR', new Map())).toEqual({ balance: 311450, cleared: 315000, uncleared: -3550 })
  })

  test('Cash: the on-budget accounts only; the scope control shows it and switches', async () => {
    const { m, onScope, user } = setup('cash')
    expect(await screen.findByRole('heading', { name: 'Cash accounts' })).toBeTruthy()
    await screen.findByTestId('row-r1')
    expect(m.callsTo('v_transactions')[0]!.args).toMatchObject({ account_id: ['current', 'wallet', 'usd'] })
    expect(screen.queryByTestId('row-r4')).toBe(null)
    expect(screen.getByText('Balance').closest('dl')!.textContent).toContain('Balance€4,969.26')
    const control = screen.getByRole('group', { name: 'Accounts shown' })
    expect(within(control).getByRole('button', { name: 'Cash' }).getAttribute('aria-pressed')).toBe('true')
    await user.click(within(control).getByRole('button', { name: 'Tracking' }))
    expect(onScope).toHaveBeenCalledWith('tracking')
  })

  test('Tracking: the off-budget accounts only', async () => {
    const { m } = setup('tracking')
    expect(await screen.findByRole('heading', { name: 'Tracking accounts' })).toBeTruthy()
    await screen.findByTestId('row-r4')
    expect(m.callsTo('v_transactions')[0]!.args).toMatchObject({ account_id: ['isa'] })
    expect(screen.queryByTestId('row-r1')).toBe(null)
  })

  test('a scope without accounts says so and reads nothing', async () => {
    const m = mockDb({ account_balances: { data: accounts.filter((a) => a.on_budget) } },
      { categories: { data: categories }, category_groups: { data: groups }, payees: { data: [] } })
    renderWithDb(<CombinedRegisterView budgetId={BUDGET} scope="tracking" today="2027-02-28" onScope={vi.fn()} />, m)
    expect(await screen.findByText('No tracking accounts')).toBeTruthy()
    expect(m.callsTo('v_transactions')).toEqual([])
    expect(screen.queryByRole('button', { name: 'Add' })).toBe(null)
  })

  test('Add and Transfer stay; Import, Reconcile, Update value and Settings belong to one account', async () => {
    setup()
    await screen.findByTestId('row-r1')
    expect(screen.getByRole('button', { name: 'Add' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Transfer' })).toBeTruthy()
    for (const name of ['Import', 'Reconcile', 'Update value', 'Settings', 'Import a statement']) {
      expect(screen.queryByRole('button', { name })).toBe(null)
    }
  })

  test('a New row of another account is approved where it is: Save sends its own account, its version and approved', async () => {
    const { m, user } = setup()
    await user.click(await screen.findByRole('button', { name: /Edit Bookshop on 2027-02-19/ }))
    const dialog = screen.getByRole('dialog', { name: 'Edit transaction' })
    // the row's own account, a USD one: its EUR amount and rate as in its register
    expect((within(dialog).getByRole('combobox', { name: 'Account' }) as HTMLSelectElement).value).toBe('usd')
    expect(within(dialog).getByTestId('fx-detail').textContent).toContain('1 EUR = 1.0800 USD')
    await pick(user, within(dialog).getByRole('combobox', { name: 'Category' }), 'fun')
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('update_transaction')).toHaveLength(1))
    expect(m.callsTo('update_transaction')[0]!.args).toEqual({
      p_txn: 'r2', p_version: 7, p_account: 'usd', p_date: '2027-02-19', p_amount: -5400, p_payee: 'Bookshop',
      p_category: 'fun', p_memo: null, p_cleared: 'uncleared', p_approved: true,
    })
    // the budget reloads, the combined register with it
    await waitFor(() => expect(m.callsTo('v_transactions').length).toBeGreaterThanOrEqual(2))
  })

  test('the cleared toggle changes only the cleared state of that row, in its own account', async () => {
    const { m, user } = setup()
    const tesco = await screen.findByTestId('row-r1')
    await user.click(within(tesco).getByRole('button', { name: /Not cleared; mark as cleared/ }))
    await waitFor(() => expect(m.callsTo('update_transaction')).toHaveLength(1))
    expect(m.callsTo('update_transaction')[0]!.args).toMatchObject({
      p_txn: 'r1', p_version: 2, p_account: 'current', p_cleared: 'cleared', p_approved: false,
    })
  })

  test('Add opens the sheet with the account picker on the account last used here, within the scope', async () => {
    localStorage.setItem(`every-euro:last-account:${BUDGET}`, 'wallet')
    const { m, user } = setup()
    await user.click(await screen.findByRole('button', { name: 'Add' }))
    const dialog = screen.getByRole('dialog', { name: 'Add transaction' })
    expect((within(dialog).getByRole('combobox', { name: 'Account' }) as HTMLSelectElement).value).toBe('wallet')
    await user.type(within(dialog).getByRole('textbox', { name: 'Amount' }), '2.50')
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(m.callsTo('add_transaction')).toHaveLength(1))
    expect(m.callsTo('add_transaction')[0]!.args).toMatchObject({ p_account: 'wallet', p_amount: -250 })
  })

  test('in Tracking, Add starts on a tracking account even when a cash one was used last', async () => {
    localStorage.setItem(`every-euro:last-account:${BUDGET}`, 'wallet')
    const { user } = setup('tracking')
    await user.click(await screen.findByRole('button', { name: 'Add' }))
    const dialog = screen.getByRole('dialog', { name: 'Add transaction' })
    expect((within(dialog).getByRole('combobox', { name: 'Account' }) as HTMLSelectElement).value).toBe('isa')
  })

  test('the search covers the account\'s name too', async () => {
    const { user } = setup()
    await user.type(await screen.findByRole('combobox', { name: 'Search these accounts' }), 'wallet')
    expect(screen.getByTestId('row-r3')).toBeTruthy()
    expect(screen.queryByTestId('row-r1')).toBe(null)
  })

  test('"Load more" asks for the next page; the rows on screen stay meanwhile', async () => {
    const many = Array.from({ length: 150 }, (_, i) => row({
      id: `m${i}`, payee_name: `Shop ${i}`, date: `2027-0${i < 75 ? 2 : 1}-${String(28 - (i % 28)).padStart(2, '0')}`,
    }))
    const { m, user } = setup('all', { list: many })
    expect(await screen.findByText('Showing the newest 100 rows. Search finds the older ones.')).toBeTruthy()
    expect(screen.queryByTestId('row-m100')).toBe(null)
    await user.click(screen.getByRole('button', { name: 'Load more' }))
    expect(await screen.findByTestId('row-m149')).toBeTruthy()
    expect(m.callsTo('v_transactions').map((c) => c.args.limit)).toEqual([100, 200])
    // fewer than asked for: the end
    expect(screen.queryByRole('button', { name: 'Load more' })).toBe(null)
  })

  test('a change on the other phone reloads the combined register (Realtime on the budget)', async () => {
    const { m } = setup('all', { realtime: true })
    await screen.findByTestId('row-r1')
    const channel = m.channels.find((c) => c.name === `budget:${BUDGET}`)!
    expect(channel.handlers.map((h) => h.table)).toEqual(['assignments', 'transactions'])
    // the other phone approves Tesco
    m.tables.v_transactions = registerOf([{ ...rows[0]!, approved: true, version: 3 }, ...rows.slice(1)])
    channel.handlers[1]!.fire()
    await waitFor(() => expect(within(screen.getByTestId('row-r1')).queryByText('New')).toBe(null), { timeout: 3000 })
    expect(m.callsTo('v_transactions')).toHaveLength(2)
  })
})

describe('the combined register on a desktop', () => {
  test('an Account column between Date and Payee; the keyboard works across accounts', async () => {
    setViewportWidth(1280)
    const { m, user } = setup()
    const table = await screen.findByRole('table', { name: 'Transactions' })
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent))
      .toEqual(['Date', 'Account', 'Payee', 'Category', 'Memo', 'Outflow', 'Inflow', 'Cleared'])
    const cells = (id: string) => within(screen.getByTestId(`row-${id}`)).getAllByRole('cell').map(shown)
    // the payee cell names the account too, for below 1280 px, where the Account column is left out
    expect(cells('r1').slice(0, 4)).toEqual(['20 Feb', 'Current', 'TescoNewCurrent', 'Groceries'])
    expect(cells('r2').slice(0, 2)).toEqual(['19 Feb', 'USD Pocket'])
    expect(cells('r2')[5]).toContain('US$54.00')
    // the scope control and the actions sit in the header
    expect(screen.getByRole('group', { name: 'Accounts shown' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Reconcile' })).toBe(null)

    await user.click(within(screen.getByTestId('row-r1')).getAllByRole('cell')[0]!)
    await user.keyboard('{ArrowDown}')
    expect(screen.getByTestId('row-r2').getAttribute('aria-selected')).toBe('true')
    await user.keyboard('c')
    await waitFor(() => expect(m.callsTo('update_transaction')).toHaveLength(1))
    expect(m.callsTo('update_transaction')[0]!.args).toMatchObject({ p_txn: 'r2', p_account: 'usd', p_cleared: 'cleared' })
    await user.keyboard('{Enter}')
    const dialog = screen.getByRole('dialog', { name: 'Edit transaction' })
    expect((within(dialog).getByRole('combobox', { name: 'Payee' }) as HTMLInputElement).value).toBe('Bookshop')
  })

  test('below 1280 px the account goes under the payee and its column is left out, so names get the width', async () => {
    setViewportWidth(1024)
    setup()
    const table = await screen.findByRole('table', { name: 'Transactions' })
    // jsdom applies no CSS: what is there, and which width shows it
    const account = within(table).getByRole('columnheader', { name: 'Account' })
    expect(account.className).toMatch(/(^| )hidden( |$)/)
    expect(account.className).toContain('xl:table-cell')
    const under = within(screen.getByTestId('row-r2')).getByText('USD Pocket', { selector: 'td:nth-child(3) span' })
    expect(under.className).toContain('xl:hidden')
  })

  test('one account in the scope: no Account column and no account under the payee', async () => {
    setViewportWidth(1280)
    setup('tracking')
    const table = await screen.findByRole('table', { name: 'Transactions' })
    await screen.findByTestId('row-r4')
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent))
      .toEqual(['Date', 'Payee', 'Category', 'Memo', 'Outflow', 'Inflow', 'Cleared'])
    expect(within(screen.getByTestId('row-r4')).queryByText('ISA')).toBe(null)
  })
})
