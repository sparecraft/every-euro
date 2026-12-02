// Ticking rows in a register to categorise or approve them together, against a mocked client that
// keeps each row's version (update_transaction returns the next one, the bulk check reads them):
//   desktop  "Select" adds a checkbox column; a click, Space or Shift-click ticks; the header ticks
//            every row shown; Categorise opens the category popover; every row is written with its
//            version and the rest of the row as it was, and Undo puts each category back with the
//            version the write returned; a split is left out and the notice says so
//   refusals a row changed since it was read refuses the whole write before anything is written;
//            a write refused halfway puts back the rows already written; either way the notice
//            says nothing changed and the ticks stay
//   approve  one approve() for the unapproved rows; a flagged row waits for Review
//   phone    "Select" makes each row a checkbox and hides the cleared circles; the bar counts,
//            Cancel stops selecting; another scope starts with no ticks
import { screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { AccountScope } from '../api/register'
import type { AccountBalance, RegisterRow } from '../api/types'
import { BUDGET, categories, groups } from '../test/fixtureA'
import { mockDb, type MockDb } from '../test/mockDb'
import { pick } from '../test/picker'
import { renderWithDb } from '../test/render'
import { resetViewport, setViewportWidth } from '../test/viewport'
import { CombinedRegisterView } from './CombinedRegisterView'
import { RegisterView } from './RegisterView'

afterEach(() => { resetViewport(); localStorage.clear() })

const account = (patch: Partial<AccountBalance>): AccountBalance => ({
  account_id: 'current', account_name: 'Current', on_budget: true, currency: 'EUR', closed: false,
  balance_native: 300000, balance_budget: 300000, cleared_balance: 300000, working_balance: 300000, ...patch,
})
const accounts = [account({}), account({ account_id: 'isa', account_name: 'ISA', on_budget: false })]

const row = (patch: Partial<RegisterRow>): RegisterRow => ({
  id: 'r1', date: '2027-02-14', account_id: 'current', account_name: 'Current', on_budget: true, account_currency: 'EUR',
  payee_id: 'p1', payee_name: 'SuperValu', category_id: 'groceries', category_name: 'Groceries', role: 'activity',
  transfer_id: null, transfer_account_id: null, transfer_account_name: null, amount: -4550, amount_budget: -4550,
  memo: 'weekly shop', cleared: 'cleared', approved: true, kind: 'normal', is_split: false, lines: null, version: 2, ...patch,
})
const rows: RegisterRow[] = [
  row({}),
  row({ id: 'r2', date: '2027-02-12', payee_name: 'Coffee', category_id: null, category_name: null, role: 'uncategorised',
    amount: -1000, amount_budget: -1000, memo: null, approved: false, version: 5 }),
  row({ id: 'r3', date: '2027-02-10', payee_name: 'Dunnes', category_id: null, category_name: null, role: null, is_split: true,
    amount: -3000, amount_budget: -3000, memo: null, version: 1, lines: [
      { id: 'l1', amount: -2000, amount_budget: -2000, category_id: 'groceries', category_name: 'Groceries', transfer_id: null,
        transfer_account_name: null, memo: null },
      { id: 'l2', amount: -1000, amount_budget: -1000, category_id: 'fun', category_name: 'Fun', transfer_id: null,
        transfer_account_name: null, memo: null },
    ] }),
  row({ id: 'r4', date: '2027-02-08', payee_name: 'Cinema', category_id: 'fun', category_name: 'Fun', amount: -1500,
    amount_budget: -1500, memo: null, approved: false, version: 3 }),
  row({ id: 'r5', date: '2027-02-05', account_id: 'isa', account_name: 'ISA', on_budget: false, payee_name: 'Market value',
    category_id: null, category_name: null, role: 'off_budget', amount: 2000, amount_budget: 2000, memo: null, version: 1 }),
]

/**
 * The client: each row's version lives in `versions`; update_transaction checks and bumps it (EE409
 * when stale, or for the rows in `refuse`), the bulk check reads it, approve() approves.
 */
function client({ refuse = new Set<string>(), flagged = new Set<string>(), stale = new Map<string, number>() } = {}) {
  const versions = new Map(rows.map((r) => [r.id, r.version]))
  const m: MockDb = mockDb(
    {
      account_balances: { data: accounts },
      update_transaction: (args) => {
        const id = args.p_txn as string
        if (refuse.has(id) || versions.get(id) !== args.p_version) {
          return { error: { code: 'EE409', message: 'this transaction changed since it was read' } }
        }
        versions.set(id, versions.get(id)! + 1)
        return { data: versions.get(id) }
      },
      approve: (args) => ({ data: (args.p_ids as string[]).length }),
    },
    {
      budgets: { data: [{ id: BUDGET, name: 'Alice', currency: 'EUR', is_staging: false }] },
      v_transactions: (args) => {
        if (args.id) {
          return { data: (args.id as string[]).map((id) => ({
            id, version: stale.get(id) ?? versions.get(id), needs_review: flagged.has(id) ? 'possible_duplicate' : null,
          })) }
        }
        const ids = Array.isArray(args.account_id) ? args.account_id as string[] : [args.account_id as string]
        return { data: rows.filter((r) => ids.includes(r.account_id)).map((r) => ({ ...r, version: versions.get(r.id)! })) }
      },
      transactions: { data: [] },
      categories: { data: categories }, category_groups: { data: groups }, payees: { data: [{ id: 'p1', name: 'SuperValu' }] },
    },
  )
  return m
}

function single(opts: Parameters<typeof client>[0] = {}) {
  const m = client(opts)
  renderWithDb(<RegisterView budgetId={BUDGET} accountId="current" today="2027-02-28" onAccountClosed={vi.fn()} />, m)
  return { m, user: userEvent.setup() }
}

const tick = (payee: string, date: string) => screen.getByRole('checkbox', { name: `Select ${payee} on ${date}` })
const bar = () => screen.getByRole('region', { name: 'Selected rows' })
const writes = (m: MockDb) => m.callsTo('update_transaction').map((c) => [c.args.p_txn, c.args.p_version, c.args.p_category])

describe('selecting on a desktop', () => {
  test('"Select" adds a checkbox column; Categorise writes every ticked row with its version; Undo puts each back', async () => {
    setViewportWidth(1280)
    const { m, user } = single()
    await user.click(await screen.findByRole('button', { name: 'Select' }))
    expect(screen.getByRole('button', { name: 'Done' }).getAttribute('aria-pressed')).toBe('true')
    expect(within(bar()).getByText('Tick the rows to change')).toBeTruthy()
    await user.click(tick('SuperValu', '2027-02-14'))
    await user.click(tick('Coffee', '2027-02-12'))
    expect(within(bar()).getByText('2 selected')).toBeTruthy()
    // while selecting, a click on a row ticks it rather than opening it
    await user.click(screen.getByTestId('row-r4'))
    expect(within(bar()).getByText('3 selected')).toBeTruthy()
    await user.click(screen.getByTestId('row-r4'))
    expect(screen.queryByRole('dialog')).toBe(null)

    await pick(user, within(bar()).getByRole('combobox', { name: 'Categorise 2 rows' }), 'fun')
    expect(await screen.findByText('Categorised 2 rows as Fun.')).toBeTruthy()
    // the versions were read again first, in one limited read of just these rows
    expect(m.callsTo('v_transactions').find((c) => c.args.id)!.args).toEqual({ budget_id: BUDGET, id: ['r1', 'r2'], limit: 2 })
    expect(writes(m)).toEqual([['r1', 2, 'fun'], ['r2', 5, 'fun']])
    // the rest of each row as it was
    expect(m.callsTo('update_transaction')[1]!.args).toEqual({
      p_txn: 'r2', p_version: 5, p_account: 'current', p_date: '2027-02-12', p_amount: -1000, p_payee: 'Coffee',
      p_category: 'fun', p_memo: null, p_cleared: 'cleared', p_approved: false,
    })
    // the ticks went; still selecting
    await waitFor(() => expect(within(bar()).getByText('Tick the rows to change')).toBeTruthy())

    await user.click(screen.getByRole('button', { name: 'Undo: 2 rows to Fun' }))
    expect(await screen.findByText('Undone: 2 rows to Fun.')).toBeTruthy()
    expect(writes(m).slice(2)).toEqual([['r1', 3, 'groceries'], ['r2', 6, null]])
  })

  test('a split is left out and the notice says so; a row already in the category is not written', async () => {
    setViewportWidth(1280)
    const { m, user } = single()
    await user.click(await screen.findByRole('button', { name: 'Select' }))
    await user.click(tick('Dunnes', '2027-02-10'))
    await user.click(tick('Cinema', '2027-02-08'))
    await user.click(tick('SuperValu', '2027-02-14'))
    await pick(user, within(bar()).getByRole('combobox', { name: 'Categorise 3 rows' }), 'fun')
    expect(await screen.findByText('Categorised 2 rows as Fun. Left out 1 split: a split is categorised line by line in the split.'))
      .toBeTruthy()
    expect(writes(m)).toEqual([['r1', 2, 'fun']])
  })

  test('Shift-click ticks every row from the last one; the header box ticks every row shown, then none', async () => {
    setViewportWidth(1280)
    const { user } = single()
    await user.click(await screen.findByRole('button', { name: 'Select' }))
    await user.click(tick('SuperValu', '2027-02-14'))
    await user.keyboard('{Shift>}')
    await user.click(tick('Cinema', '2027-02-08'))
    await user.keyboard('{/Shift}')
    expect(within(bar()).getByText('4 selected')).toBeTruthy()
    const all = screen.getByRole('checkbox', { name: 'Untick every row' })
    await user.click(all)
    expect(within(bar()).getByText('Tick the rows to change')).toBeTruthy()
    await user.click(screen.getByRole('checkbox', { name: 'Tick every row shown' }))
    expect(within(bar()).getByText('4 selected')).toBeTruthy()
    // Space on the focused row ticks it too
    screen.getByTestId('row-r1').focus()
    await user.keyboard(' ')
    expect(within(bar()).getByText('3 selected')).toBeTruthy()
  })

  test('a row changed since it was read refuses the whole write: nothing is written, the ticks stay', async () => {
    setViewportWidth(1280)
    const { m, user } = single({ stale: new Map([['r2', 6]]) })
    await user.click(await screen.findByRole('button', { name: 'Select' }))
    await user.click(tick('SuperValu', '2027-02-14'))
    await user.click(tick('Coffee', '2027-02-12'))
    await pick(user, within(bar()).getByRole('combobox', { name: 'Categorise 2 rows' }), 'fun')
    expect(await screen.findByText(/Some of these rows changed a moment ago, so none of them was changed/)).toBeTruthy()
    expect(m.callsTo('update_transaction')).toEqual([])
    expect(within(bar()).getByText('2 selected')).toBeTruthy()
  })

  test('a write refused halfway puts back the rows already written, with the versions they got', async () => {
    setViewportWidth(1280)
    const { m, user } = single({ refuse: new Set(['r4']) })
    await user.click(await screen.findByRole('button', { name: 'Select' }))
    await user.click(tick('SuperValu', '2027-02-14'))
    await user.click(tick('Coffee', '2027-02-12'))
    await user.click(tick('Cinema', '2027-02-08'))
    await pick(user, within(bar()).getByRole('combobox', { name: 'Categorise 3 rows' }), 'eating-out')
    expect(await screen.findByText(/none of them was changed/)).toBeTruthy()
    const all = writes(m)
    expect(all.slice(0, 3)).toEqual([['r1', 2, 'eating-out'], ['r2', 5, 'eating-out'], ['r4', 3, 'eating-out']])
    // r1 and r2 back to what they had, with their new versions
    expect(all.slice(3).sort()).toEqual([['r1', 3, 'groceries'], ['r2', 6, null]])
    expect(screen.queryByRole('button', { name: /^Undo/ })).toBe(null)
  })

  test('Approve sends one approve() for the unapproved rows; a flagged one waits for Review', async () => {
    setViewportWidth(1280)
    const { m, user } = single({ flagged: new Set(['r4']) })
    await user.click(await screen.findByRole('button', { name: 'Select' }))
    await user.click(tick('SuperValu', '2027-02-14'))
    // only approved rows ticked: nothing to approve
    expect((within(bar()).getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(true)
    await user.click(tick('Coffee', '2027-02-12'))
    await user.click(tick('Cinema', '2027-02-08'))
    await user.click(within(bar()).getByRole('button', { name: 'Approve' }))
    expect(await screen.findByText('Approved 1 row. 1 flagged row waits in Review for a look.')).toBeTruthy()
    expect(m.callsTo('approve').map((c) => c.args)).toEqual([{ p_ids: ['r2'] }])
    expect(m.callsTo('v_transactions').find((c) => c.args.id)!.args).toEqual({ budget_id: BUDGET, id: ['r2', 'r4'], limit: 2 })
  })

  test('Done stops selecting: the checkboxes go and a row opens its editor again', async () => {
    setViewportWidth(1280)
    const { user } = single()
    await user.click(await screen.findByRole('button', { name: 'Select' }))
    await user.click(tick('SuperValu', '2027-02-14'))
    await user.click(within(bar()).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('region', { name: 'Selected rows' })).toBe(null)
    expect(screen.queryByRole('checkbox', { name: /^Select / })).toBe(null)
    await user.click(screen.getByRole('button', { name: 'Edit Coffee on 2027-02-12' }))
    expect(await screen.findByRole('dialog', { name: 'Edit transaction' })).toBeTruthy()
  })
})

describe('selecting on the phone (the combined register)', () => {
  function combined() {
    const m = client()
    function Host() {
      const [scope, setScope] = useState<AccountScope>('all')
      return <CombinedRegisterView budgetId={BUDGET} scope={scope} today="2027-02-28" onScope={setScope} />
    }
    renderWithDb(<Host />, m)
    return { m, user: userEvent.setup() }
  }

  test('each row becomes a checkbox, the cleared circles step aside; the bar counts and categorises across accounts', async () => {
    const { m, user } = combined()
    await user.click(await screen.findByRole('button', { name: 'Select' }))
    expect(screen.queryByRole('button', { name: /mark as/ })).toBe(null)
    const coffee = tick('Coffee', '2027-02-12')
    expect(coffee.getAttribute('aria-checked')).toBe('false')
    await user.click(coffee)
    expect(coffee.getAttribute('aria-checked')).toBe('true')
    await user.click(tick('Market value', '2027-02-05'))
    expect(within(bar()).getByText('2 selected')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Select all' }))
    expect(within(bar()).getByText('5 selected')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Select none' }))
    await user.click(tick('Coffee', '2027-02-12'))
    await user.click(tick('Market value', '2027-02-05'))
    // the phone's picker is a sheet named for what it does
    await pick(user, within(bar()).getByRole('combobox', { name: 'Categorise 2 rows' }), 'rent')
    expect(await screen.findByText('Categorised 1 row as Rent. Left out 1 tracking-account row, which can\'t be categorised together.'))
      .toBeTruthy()
    expect(writes(m)).toEqual([['r2', 5, 'rent']])
  })

  test('Cancel stops selecting; another scope starts with no ticks', async () => {
    const { user } = combined()
    await user.click(await screen.findByRole('button', { name: 'Select' }))
    await user.click(tick('Coffee', '2027-02-12'))
    await user.click(within(bar()).getByRole('button', { name: 'Cancel selection' }))
    expect(screen.queryByRole('region', { name: 'Selected rows' })).toBe(null)
    expect(screen.getAllByRole('button', { name: /mark as/ }).length).toBeGreaterThan(0)
    await user.click(screen.getByRole('button', { name: 'Select' }))
    await user.click(tick('Coffee', '2027-02-12'))
    expect(within(bar()).getByText('1 selected')).toBeTruthy()
    const control = screen.getByRole('group', { name: 'Accounts shown' })
    await user.click(within(control).getByRole('button', { name: 'Cash' }))
    await screen.findByRole('heading', { name: 'Cash accounts' })
    expect(screen.queryByRole('region', { name: 'Selected rows' })).toBe(null)
    await user.click(within(control).getByRole('button', { name: 'All' }))
    await screen.findByRole('heading', { name: 'All accounts' })
    expect(screen.queryByRole('region', { name: 'Selected rows' })).toBe(null)
  })
})
