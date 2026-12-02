// The frame around every signed-in screen: which section a path belongs to, the phone's five-tab
// bar (settings and the CSV import sit in the shell under More), from 768 px the sidebar with the
// budget's accounts and their balances instead (with "All accounts" and the Cash and Tracking
// headings opening the combined register), and the floating "+ Transaction" of the budget and
// accounts screens.
import { Outlet, RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from '@tanstack/react-router'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test } from 'vitest'
import type { AccountBalance } from '../api/types'
import { mockDb } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { resetViewport, setViewportWidth } from '../test/viewport'
import { startAccount } from '../register/QuickAdd'
import { scopeSearch } from '../api/register'
import { AppShell, combinedScope, hasQuickAdd, sectionOf } from './AppShell'
import { MorePage } from './MorePage'

afterEach(() => { resetViewport(); localStorage.clear() })

const current: AccountBalance = {
  account_id: 'current', account_name: 'Current', on_budget: true, currency: 'EUR', closed: false,
  balance_native: 306450, balance_budget: 306450, cleared_balance: 306450, working_balance: 306450,
}

const savings: AccountBalance = { ...current, account_id: 'savings', account_name: 'Savings' }
const pension: AccountBalance = {
  ...current, account_id: 'pension', account_name: 'Pension', on_budget: false, balance_native: 1500000, balance_budget: 1500000,
  cleared_balance: 1500000, working_balance: 1500000,
}

function renderAt(path: string) {
  const root = createRootRoute({ component: AppShell })
  const settings = createRoute({ getParentRoute: () => root, path: 'settings', component: () => <h1>Settings</h1> })
  const more = createRoute({ getParentRoute: () => root, path: 'more', component: MorePage })
  const budget = createRoute({ getParentRoute: () => root, path: 'b/$budgetId', component: Outlet })
  const register = createRoute({ getParentRoute: () => budget, path: 'accounts/$accountId', component: () => <h1>Register</h1> })
  const combined = createRoute({
    getParentRoute: () => budget, path: 'accounts/all', validateSearch: scopeSearch,
    component: function Combined() {
      const { scope } = combined.useSearch()
      return <h1>Combined {scope ?? 'all'}</h1>
    },
  })
  const accounts = createRoute({ getParentRoute: () => budget, path: 'accounts', component: () => <h1>Accounts</h1> })
  const importer = createRoute({ getParentRoute: () => budget, path: 'import', component: () => <h1>Import</h1> })
  const router = createRouter({
    routeTree: root.addChildren([settings, more, budget.addChildren([combined, register, accounts, importer])]),
    history: createMemoryHistory({ initialEntries: [path] }),
  })
  const m = mockDb({ account_balances: { data: [current, savings, pension] }, add_transaction: { data: 'new-id' } },
    { budgets: { data: [{ id: 'bW', name: 'Alice', currency: 'EUR', is_staging: false }] },
      categories: { data: [] }, category_groups: { data: [] }, payees: { data: [] } })
  const { unmount } = renderWithDb(<RouterProvider router={router} />, m)
  return Object.assign(m, { unmount })
}

describe('the shell', () => {
  test('each path belongs to one section', () => {
    expect(sectionOf('/b/x/budget/2026-10')).toBe('budget')
    expect(sectionOf('/b/x/underfunded/2026-10')).toBe('budget')
    expect(sectionOf('/b/x/accounts')).toBe('accounts')
    expect(sectionOf('/b/x/accounts/a1')).toBe('accounts')
    expect(sectionOf('/b/x/accounts/all')).toBe('accounts')
    expect(sectionOf('/b/x/accounts/a1/import')).toBe('more')
    expect(sectionOf('/b/x/import')).toBe('more')
    expect(sectionOf('/b/x/review')).toBe('review')
    expect(sectionOf('/b/x/rules')).toBe('more')
    expect(sectionOf('/b/x/scheduled')).toBe('more')
    expect(sectionOf('/b/x/reports')).toBe('reports')
    expect(sectionOf('/b/x/reports/income-expense')).toBe('reports')
    expect(sectionOf('/b/x/net-worth')).toBe('reports')
    expect(sectionOf('/settings')).toBe('more')
    expect(sectionOf('/connections')).toBe('more')
    expect(sectionOf('/')).toBe(null)
  })

  test('on the phone, settings is inside the shell with the tab bar, More marked', async () => {
    renderAt('/settings')
    expect(await screen.findByRole('heading', { name: 'Settings' })).toBeTruthy()
    const tabs = await screen.findByRole('navigation', { name: 'Sections' })
    expect(within(tabs).getAllByRole('link').map((l) => l.textContent)).toEqual(['Budget', 'Accounts', 'Review', 'Reports', 'More'])
    expect(within(tabs).getByRole('link', { name: 'More' }).getAttribute('aria-current')).toBe('page')
    expect(within(tabs).getByRole('link', { name: 'Budget' }).getAttribute('aria-current')).toBe(null)
    expect(within(tabs).getByRole('link', { name: 'Budget' }).getAttribute('href')).toMatch(/^\/b\/bW\/budget\/\d{4}-\d{2}$/)
    expect((screen.getByRole('combobox', { name: 'Budget' }) as HTMLSelectElement).value).toBe('bW')
  })

  test('on the phone, More lists only what is not a tab: Scheduled, Rules, Import, Export, Bank connections, Settings', async () => {
    renderAt('/more')
    await screen.findByRole('link', { name: /Import/ })
    const main = screen.getByRole('main')
    expect(within(main).getAllByRole('link').map((l) => l.querySelector('.font-semibold')?.textContent))
      .toEqual(['Scheduled', 'Rules', 'Import', 'Export', 'Bank connections', 'Settings'])
    expect(within(main).queryByRole('link', { name: /Reports/ })).toBe(null)
  })

  test('on the phone, Import is a row of More, and the import screen marks the More tab', async () => {
    renderAt('/more')
    const link = await screen.findByRole('link', { name: /Import.*Bring in a bank CSV/ })
    expect(link.getAttribute('href')).toBe('/b/bW/import')
    const user = userEvent.setup()
    await user.click(link)
    expect(await screen.findByRole('heading', { name: 'Import' })).toBeTruthy()
    const tabs = screen.getByRole('navigation', { name: 'Sections' })
    expect(within(tabs).queryByRole('link', { name: 'Import' })).toBe(null)
    expect(within(tabs).getByRole('link', { name: 'More' }).getAttribute('aria-current')).toBe('page')
  })

  test('on a desktop, Import sits in the sidebar\'s More links with the connections and settings', async () => {
    setViewportWidth(1280)
    renderAt('/b/bW/import')
    expect(await screen.findByRole('heading', { name: 'Import' })).toBeTruthy()
    const sections = screen.getByRole('navigation', { name: 'Sections' })
    expect(within(sections).getAllByRole('link').map((l) => l.textContent)).toEqual(['Budget', 'Review', 'Reports'])
    const more = screen.getByRole('navigation', { name: 'More' })
    expect(within(more).getAllByRole('link').map((l) => l.textContent))
      .toEqual(['Scheduled', 'Rules', 'Import', 'Export', 'Bank connections', 'Settings'])
    expect(within(more).getByRole('link', { name: 'Import' }).getAttribute('aria-current')).toBe('page')
    expect(within(more).getByRole('link', { name: 'Rules' }).getAttribute('aria-current')).toBe(null)
  })

  test('on a desktop, a sidebar with the budget\'s accounts and balances replaces the tab bar', async () => {
    setViewportWidth(1280)
    renderAt('/b/bW/accounts/current')
    expect(await screen.findByRole('heading', { name: 'Register' })).toBeTruthy()
    const accounts = screen.getByRole('region', { name: 'Accounts' })
    const link = await within(accounts).findByRole('link', { name: /Current/ })
    expect(link.textContent).toContain('€3,064.50')
    expect(link.getAttribute('aria-current')).toBe('page')
    expect(screen.queryByRole('link', { name: 'More' })).toBe(null)
    expect(screen.getByRole('link', { name: 'Bank connections' })).toBeTruthy()
  })

  test('on a desktop, "All accounts" and the Cash and Tracking headings open the combined register, each marked while open', async () => {
    expect(combinedScope('/b/x/accounts/all', {})).toBe('all')
    expect(combinedScope('/b/x/accounts/all', { scope: 'cash' })).toBe('cash')
    expect(combinedScope('/b/x/accounts/all', { scope: 'nonsense' })).toBe('all')
    expect(combinedScope('/b/x/accounts/a1', { scope: 'cash' })).toBe(null)

    setViewportWidth(1280)
    renderAt('/b/bW/accounts/all')
    expect(await screen.findByRole('heading', { name: 'Combined all' })).toBeTruthy()
    const accounts = screen.getByRole('region', { name: 'Accounts' })
    const all = await within(accounts).findByRole('link', { name: /All accounts/ })
    // every open account in the budget currency, as the accounts page sums them
    expect(all.textContent).toContain('€21,129.00')
    expect(all.getAttribute('href')).toBe('/b/bW/accounts/all')
    expect(all.getAttribute('aria-current')).toBe('page')
    const cash = within(accounts).getByRole('link', { name: /^Cash/ })
    expect(cash.textContent).toContain('€6,129.00')
    expect(cash.getAttribute('href')).toBe('/b/bW/accounts/all?scope=cash')
    expect(cash.getAttribute('aria-current')).toBe(null)
    const tracking = within(accounts).getByRole('link', { name: /^Tracking/ })
    expect(tracking.getAttribute('href')).toBe('/b/bW/accounts/all?scope=tracking')
    // the per-account rows stay
    expect(within(accounts).getByRole('link', { name: /Savings/ }).getAttribute('href')).toBe('/b/bW/accounts/savings')

    const user = userEvent.setup()
    await user.click(cash)
    expect(await screen.findByRole('heading', { name: 'Combined cash' })).toBeTruthy()
    await waitFor(() => expect(within(accounts).getByRole('link', { name: /^Cash/ }).getAttribute('aria-current')).toBe('page'))
    expect(within(accounts).getByRole('link', { name: /All accounts/ }).getAttribute('aria-current')).toBe(null)
    await user.click(within(accounts).getByRole('link', { name: /^Tracking/ }))
    expect(await screen.findByRole('heading', { name: 'Combined tracking' })).toBeTruthy()
    expect(within(accounts).getByRole('link', { name: /^Tracking/ }).getAttribute('aria-current')).toBe('page')
  })

  test('on the phone the combined register belongs to the Accounts tab and has no floating "+ Transaction"', async () => {
    expect(hasQuickAdd('/b/x/accounts/all')).toBe(false)
    renderAt('/b/bW/accounts/all?scope=tracking')
    expect(await screen.findByRole('heading', { name: 'Combined tracking' })).toBeTruthy()
    const tabs = screen.getByRole('navigation', { name: 'Sections' })
    expect(within(tabs).getByRole('link', { name: 'Accounts' }).getAttribute('aria-current')).toBe('page')
    expect(within(tabs).getByRole('link', { name: 'More' }).getAttribute('aria-current')).toBe(null)
    expect(screen.queryByRole('button', { name: 'Add transaction' })).toBe(null)
  })

  test('the budget and accounts screens have "+ Transaction"; it opens on the account last added to', async () => {
    expect(hasQuickAdd('/b/x/budget/2026-10')).toBe(true)
    expect(hasQuickAdd('/b/x/accounts')).toBe(true)
    expect(hasQuickAdd('/b/x/accounts/a1')).toBe(false)
    expect(hasQuickAdd('/b/x/underfunded/2026-10')).toBe(false)
    expect(hasQuickAdd('/b/x/review')).toBe(false)
    expect(hasQuickAdd('/settings')).toBe(false)

    localStorage.setItem('every-euro:last-account:bW', 'savings')
    const m = renderAt('/b/bW/accounts')
    expect(await screen.findByRole('heading', { name: 'Accounts' })).toBeTruthy()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Add transaction' }))
    // the sheet shows placeholder rows until the accounts, categories and payees are in
    const account = await screen.findByRole('combobox', { name: 'Account' }) as HTMLSelectElement
    const dialog = screen.getByRole('dialog', { name: 'Add transaction' })
    expect(account.value).toBe('savings')
    await user.selectOptions(account, 'current')
    await user.type(within(dialog).getByRole('textbox', { name: 'Amount' }), '4.50')
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(m.callsTo('add_transaction')).toHaveLength(1))
    expect(m.callsTo('add_transaction')[0]!.args).toMatchObject({ p_account: 'current', p_amount: -450 })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
    expect(localStorage.getItem('every-euro:last-account:bW')).toBe('current')
  })

  test('on a desktop the shell floats no "+ Transaction" (the screens put it in their header)', async () => {
    setViewportWidth(1280)
    renderAt('/b/bW/accounts')
    expect(await screen.findByRole('heading', { name: 'Accounts' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add transaction' })).toBe(null)
  })

  test('a tablet still has the floating "+ Transaction"', async () => {
    setViewportWidth(900)
    renderAt('/b/bW/accounts')
    expect(await screen.findByRole('button', { name: 'Add transaction' })).toBeTruthy()
  })

  test('while "+ Transaction" floats the page is marked has-fab, so notices (an Undo) sit above it', async () => {
    const fab = () => document.documentElement.classList.contains('has-fab')
    const phone = renderAt('/b/bW/accounts')
    expect(await screen.findByRole('button', { name: 'Add transaction' })).toBeTruthy()
    expect(fab()).toBe(true)
    phone.unmount()
    expect(fab()).toBe(false)
    renderAt('/settings')
    expect(await screen.findByRole('heading', { name: 'Settings' })).toBeTruthy()
    expect(fab()).toBe(false)
  })

  test('with nothing remembered (or a closed account) it starts on the first open cash account; none on a register', async () => {
    const brokerage = { ...current, account_id: 'brokerage', account_name: 'Brokerage', on_budget: false }
    const closed = { ...current, closed: true }
    expect(startAccount([brokerage, closed, savings], null)?.account_id).toBe('savings')
    expect(startAccount([brokerage, closed, savings], 'current')?.account_id).toBe('savings')
    expect(startAccount([brokerage, savings], 'brokerage')?.account_id).toBe('brokerage')
    expect(startAccount([closed], null)).toBe(undefined)
    renderAt('/b/bW/accounts/current')
    expect(await screen.findByRole('heading', { name: 'Register' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add transaction' })).toBe(null)
  })
})
