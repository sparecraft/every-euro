// A sheet whose data fails to load says so, instead of a skeleton that never ends or an empty
// state that is not true: the transfer form editing a saved transfer, and "+ Transaction" when
// the accounts did not come.
import { screen, within } from '@testing-library/react'
import { describe, expect, test, vi } from 'vitest'
import { BUDGET, categories, groups } from '../test/fixtureA'
import { mockDb } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { QuickAdd } from './QuickAdd'
import { TransferForm } from './TransferForm'

const down = { error: { code: '08006', message: 'connection failure' } }

describe('a sheet that cannot load', () => {
  test('the transfer form says the saved transfer did not load', async () => {
    const m = mockDb({}, { transactions: down })
    renderWithDb(<TransferForm budgetId={BUDGET} accountId="current" transferId="x1" accounts={[]} categories={categories}
                               groups={groups} today="2027-02-28" onClose={vi.fn()} />, m)
    const sheet = await screen.findByRole('dialog', { name: 'Transfer' })
    expect((await within(sheet).findByRole('alert')).textContent).toContain('The transfer did not load')
  })

  test('"+ Transaction" says the accounts did not load rather than "Open an account first"', async () => {
    const m = mockDb({ account_balances: down }, {
      categories: { data: categories }, category_groups: { data: groups }, payees: { data: [] }, budgets: { data: [] },
    })
    renderWithDb(<QuickAdd budgetId={BUDGET} today="2027-02-28" onClose={vi.fn()} />, m)
    const sheet = await screen.findByRole('dialog', { name: 'Add transaction' })
    expect((await within(sheet).findByRole('alert')).textContent).toContain('Your accounts did not load')
    expect(within(sheet).queryByText(/Open an account first/)).toBe(null)
  })
})
