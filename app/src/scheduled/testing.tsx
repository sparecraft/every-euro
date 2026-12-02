// Test helpers for the scheduled screens: synthetic schedules as v_scheduled sends them, and a
// memory router around a screen, since the Upcoming section links to the Scheduled page.
import { RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from '@tanstack/react-router'
import type { ReactElement } from 'react'
import type { Scheduled } from '../api/scheduled'
import type { AccountBalance } from '../api/types'
import { BUDGET } from '../test/fixtureA'
import type { MockDb } from '../test/mockDb'
import { renderWithDb } from '../test/render'

export const current: AccountBalance = {
  account_id: 'current', account_name: 'Current', on_budget: true, currency: 'EUR', closed: false,
  balance_native: 307450, balance_budget: 307450, cleared_balance: 307450, working_balance: 306450,
}
export const savings: AccountBalance = {
  ...current, account_id: 'savings', account_name: 'Savings', balance_native: 0, balance_budget: 0, cleared_balance: 0,
  working_balance: 0,
}
export const pension: AccountBalance = { ...savings, account_id: 'pension', account_name: 'Pension', on_budget: false }

/** Rent, monthly on the 1st, from Current, as v_scheduled sends it. */
export function schedule(patch: Partial<Scheduled> = {}): Scheduled {
  return {
    id: 's-rent', budget_id: BUDGET, account_id: 'current', account_name: 'Current', account_currency: 'EUR', on_budget: true,
    account_closed: false, payee_id: 'p-landlord', payee_name: 'Landlord', transfer_account_id: null, transfer_account_name: null,
    transfer_account_currency: null, transfer_on_budget: null, category_id: 'rent', category_name: 'Rent', amount: -110000,
    transfer_amount: null, memo: null, frequency: 'monthly', next_date: '2027-03-01', day_of_month: 1, paused: false, version: 1,
    ...patch,
  }
}

/** A monthly transfer of 200.00 from Current to Savings on the 15th. */
export const toSavings = (patch: Partial<Scheduled> = {}) => schedule({
  id: 's-save', payee_id: null, payee_name: null, transfer_account_id: 'savings', transfer_account_name: 'Savings',
  transfer_account_currency: 'EUR', transfer_on_budget: true, category_id: null, category_name: null, amount: -20000,
  next_date: '2027-02-15', day_of_month: 15, ...patch,
})

/** Renders `ui` at /b/<budget>/here, with the Scheduled page's address known to the router. */
export function renderRouted(ui: ReactElement, m: MockDb) {
  const root = createRootRoute()
  const here = createRoute({ getParentRoute: () => root, path: 'b/$budgetId/here', component: () => ui })
  const scheduled = createRoute({ getParentRoute: () => root, path: 'b/$budgetId/scheduled', component: () => <h1>Scheduled page</h1> })
  const router = createRouter({
    routeTree: root.addChildren([here, scheduled]),
    history: createMemoryHistory({ initialEntries: [`/b/${BUDGET}/here`] }),
  })
  return renderWithDb(<RouterProvider router={router} />, m)
}
