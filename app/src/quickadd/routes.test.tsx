// The quick-add link through the app's own router (router.tsx): /add goes on to the budget last
// opened here with the search kept, and signed out the login comes first and the form follows at
// the same address. Export has its own address under the budget.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test } from 'vitest'
import type { AccountBalance } from '../api/types'
import { DbContext } from '../api/db'
import { AuthProvider } from '../auth/session'
import { NoticeProvider } from '../components/ui'
import { createAppRouter } from '../router'
import { categories, groups } from '../test/fixtureA'
import { mockDb } from '../test/mockDb'

afterEach(() => {
  localStorage.clear()
  window.history.replaceState(null, '', '/')
})

const acct = (account_id: string, account_name: string): AccountBalance => ({
  account_id, account_name, on_budget: true, currency: 'EUR', closed: false, balance_native: 0, balance_budget: 0, cleared_balance: 0,
  working_balance: 0,
})

function renderApp(url: string, signedIn: boolean) {
  window.history.replaceState(null, '', url)
  const m = mockDb(
    { account_balances: { data: [acct('current', 'Current'), acct('revolut', 'Revolut')] } },
    {
      budgets: { data: [{ id: 'bH', name: 'Household', currency: 'EUR', is_staging: false }, { id: 'bW', name: 'Alice', currency: 'EUR', is_staging: false }] },
      categories: { data: categories }, category_groups: { data: groups }, payees: { data: [] }, targets: { data: [] },
    },
  )
  const session = { user: { email: 'test@example.com', app_metadata: {} } }
  let current = signedIn ? session : null
  let onChange: () => void = () => undefined
  ;(m.db as unknown as { auth: unknown }).auth = {
    getSession: async () => ({ data: { session: current } }),
    onAuthStateChange: (cb: () => void) => { onChange = cb; return { data: { subscription: { unsubscribe: () => undefined } } } },
    signInWithPassword: async () => { current = session; setTimeout(onChange, 0); return { error: null } },
    signOut: async () => ({ error: null }),
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <DbContext.Provider value={m.db}>
      <QueryClientProvider client={client}>
        <AuthProvider>
          <NoticeProvider><RouterProvider router={createAppRouter()} /></NoticeProvider>
        </AuthProvider>
      </QueryClientProvider>
    </DbContext.Provider>,
  )
  return m
}

const amount = async () => (await screen.findByRole('textbox', { name: 'Amount' }, { timeout: 3000 })) as HTMLInputElement

describe('the quick-add routes', () => {
  test('/add opens the form in the budget last opened here, with the link\'s search', async () => {
    localStorage.setItem('every-euro:budget', 'bW')
    renderApp('/add?amount=4.50&payee=Coffee&category=Eating%20out', true)
    expect((await amount()).value).toBe('4.50')
    await waitFor(() => expect(window.location.pathname).toBe('/b/bW/add'))
    expect(new URLSearchParams(window.location.search).get('payee')).toBe('Coffee')
    expect((screen.getByLabelText('Payee') as HTMLInputElement).value).toBe('Coffee')
  })

  test('signed out, the login comes first, then the form at the same address', async () => {
    renderApp('/b/bW/add?amount=12.40&payee=Tesco', false)
    const user = userEvent.setup()
    const login = await screen.findByRole('heading', { name: 'Sign in' })
    const form = login.parentElement!
    await user.type(within(form).getByLabelText('Email'), 'test@example.com')
    await user.type(within(form).getByLabelText('Password'), 'a-long-test-password')
    await user.click(within(form).getByRole('button', { name: 'Sign in' }))
    expect((await amount()).value).toBe('12.40')
    expect(window.location.pathname).toBe('/b/bW/add')
  })

  test('Settings explains it with a working example for the budget open here', async () => {
    localStorage.setItem('every-euro:budget', 'bW')
    renderApp('/settings', true)
    const link = await screen.findByTestId('quick-add-link', {}, { timeout: 3000 })
    expect(link.textContent).toBe(`${window.location.origin}/b/bW/add?amount=4.50&payee=Coffee&category=Eating%20out`)
    expect(screen.getByText('Example for Alice')).toBeTruthy()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Copy link' }))
    expect(await navigator.clipboard.readText()).toBe(link.textContent)
    await user.click(screen.getByRole('link', { name: 'Try it' }))
    expect((await amount()).value).toBe('4.50')
    expect(window.location.pathname).toBe('/b/bW/add')
  })

  test('Export has its own address in the budget', async () => {
    renderApp('/b/bW/export', true)
    expect(await screen.findByRole('heading', { name: 'Export' }, { timeout: 3000 })).toBeTruthy()
    expect(screen.getByText(/^every-euro-alice-transactions-/)).toBeTruthy()
  })
})
