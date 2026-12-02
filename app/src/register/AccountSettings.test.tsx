// The account settings sheet: update_account with the name, note and opening date; rows held
// before the opening date (v_review held_row/before_opening) offer the earliest date and, once
// the date lets them in, apply_account_held_rows with or without taking them out of the starting
// balance (offered only for the rows dated before it); a migrated account's rows from before its
// cutover point to the review list instead; closing starts from here; an off-budget investment account links Trading 212 by
// inserting its own broker_links row, shows the last read and error, and unlinks through
// delete_broker_link.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test, vi } from 'vitest'
import type { AccountDetails } from '../api/accounts'
import type { AccountBalance } from '../api/types'
import { BUDGET, categories, groups } from '../test/fixtureA'
import { mockDb, type Responder } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { AccountSettingsSheet } from './AccountSettings'
import { RegisterView } from './RegisterView'

const balance: AccountBalance = {
  account_id: 'current', account_name: 'Current', on_budget: true, currency: 'EUR', closed: false,
  balance_native: 100000, balance_budget: 100000, cleared_balance: 100000, working_balance: 100000,
}
const details = (patch: Partial<AccountDetails> = {}): AccountDetails => ({
  id: 'current', name: 'Current', kind: 'checking', on_budget: true, currency: 'EUR', note: null, opened_on: '2027-03-01',
  closed_at: null, cutover_on: null, ...patch,
})
const saved = { account_id: 'current', name: 'Current', note: null, opened_on: '2027-03-01', cutover_on: null, held_ready: 0,
  held_ready_from: null, held_waiting: 0, held_waiting_from: null, held_review: 0, held_review_from: null }
const applied = (patch: Record<string, unknown> = {}) => ({ data: { applied: 2, new: 2, duplicate: 0, matched: 0, held: 0, sum: 7500,
  rebase: null, held_waiting: 0, held_waiting_from: null, held_review: 0, held_review_from: null, ...patch } })

function setup(d: AccountDetails, held: { ref_id: string; date: string; amount: number }[] = [],
               tables: Record<string, Responder> = {}, rpc: Record<string, Responder> = {}) {
  const m = mockDb({ update_account: { data: saved }, ...rpc }, { accounts: { data: [d] }, v_review: { data: held }, ...tables })
  const onCloseAccount = vi.fn()
  const onReview = vi.fn()
  renderWithDb(<AccountSettingsSheet budgetId={BUDGET} account={{ ...balance, account_id: d.id, on_budget: d.on_budget }}
                                     today="2027-03-20" onClose={vi.fn()} onCloseAccount={onCloseAccount} onReview={onReview} />, m)
  return { m, user: userEvent.setup(), onCloseAccount, onReview }
}

describe('AccountSettingsSheet', () => {
  test('saves the name, note and opening date through update_account', async () => {
    const { m, user } = setup(details())
    const dialog = await screen.findByRole('dialog', { name: 'Account settings' })
    const name = await within(dialog).findByRole('textbox', { name: 'Name' })
    await user.clear(name)
    await user.type(name, 'AIB Current ')
    await user.type(within(dialog).getByRole('textbox', { name: 'Note' }), 'Salary lands here')
    await user.click(within(dialog).getByRole('button', { name: 'Save settings' }))
    await waitFor(() => expect(m.callsTo('update_account')).toHaveLength(1))
    expect(m.callsTo('update_account')[0]!.args).toEqual({
      p_account: 'current', p_name: 'AIB Current', p_note: 'Salary lands here', p_opened_on: '2027-03-01',
    })
    expect(m.callsTo('accounts')[0]!.args).toMatchObject({ id: 'current' })
    expect(m.callsTo('v_review')[0]!.args).toMatchObject({ budget_id: BUDGET, item: 'held_row', account_id: 'current', detail: 'before_opening' })
  })

  test('rows held before the opening date offer the earliest date as the new one', async () => {
    const { m, user } = setup(details(), [
      { ref_id: 'h1', date: '2027-02-20', amount: -2500 }, { ref_id: 'h2', date: '2027-02-25', amount: 10000 },
    ])
    const waiting = await screen.findByTestId('held-waiting')
    expect(waiting.textContent).toMatch(/2 imported rows are dated before/)
    await user.click(within(waiting).getByRole('button', { name: /as the opening date/ }))
    expect((screen.getByLabelText('Opened on') as HTMLInputElement).value).toBe('2027-02-20')
    expect(screen.queryByTestId('held-ready')).toBe(null)
    await user.click(screen.getByRole('button', { name: 'Save settings' }))
    await waitFor(() => expect(m.callsTo('update_account')).toHaveLength(1))
    expect(m.callsTo('update_account')[0]!.args).toMatchObject({ p_opened_on: '2027-02-20' })
  })

  test('held rows the date now lets in import through apply_account_held_rows, rebased by default', async () => {
    const { m, user } = setup(details({ opened_on: '2027-02-20' }), [
      { ref_id: 'h1', date: '2027-02-20', amount: -2500 }, { ref_id: 'h2', date: '2027-02-25', amount: 10000 },
    ], {}, { apply_account_held_rows: { data: { applied: 2, new: 2, duplicate: 0, matched: 0, held: 0, sum: 7500,
      rebase: { starting_balance_id: 's', from: 100000, to: 92500, date: '2027-02-20' }, held_waiting: 0, held_waiting_from: null } } })
    const ready = await screen.findByTestId('held-ready')
    expect(ready.textContent).toContain('€75.00')
    await user.click(within(ready).getByRole('button', { name: 'Import 2 rows' }))
    await waitFor(() => expect(m.callsTo('apply_account_held_rows')).toHaveLength(1))
    expect(m.callsTo('apply_account_held_rows')[0]!.args).toEqual({ p_account: 'current', p_rebase: true })
    expect(await screen.findByText('Imported 2 rows; the starting balance was adjusted.')).toBeTruthy()
    await user.click(within(ready).getByRole('checkbox', { name: /Take them out of the starting balance/ }))
    await user.click(within(ready).getByRole('button', { name: 'Import 2 rows' }))
    await waitFor(() => expect(m.callsTo('apply_account_held_rows')).toHaveLength(2))
    expect(m.callsTo('apply_account_held_rows')[1]!.args).toEqual({ p_account: 'current', p_rebase: false })
  })

  test('a starting balance older than the rows never counted them: no re-base is offered, they add', async () => {
    const { m, user } = setup(details({ opened_on: '2027-02-20' }), [
      { ref_id: 'h1', date: '2027-02-20', amount: -2500 }, { ref_id: 'h2', date: '2027-02-25', amount: 10000 },
    ], { transactions: { data: [{ date: '2022-11-18', amount: -23597 }] } }, { apply_account_held_rows: applied() })
    const ready = await screen.findByTestId('held-ready')
    expect(within(ready).queryByRole('checkbox')).toBe(null)
    expect(within(ready).getByTestId('held-adds').textContent).toMatch(/starting balance of .*2022 comes before them/)
    await user.click(within(ready).getByRole('button', { name: 'Import 2 rows' }))
    await waitFor(() => expect(m.callsTo('apply_account_held_rows')).toHaveLength(1))
    expect(m.callsTo('apply_account_held_rows')[0]!.args).toEqual({ p_account: 'current', p_rebase: false })
    expect(m.callsTo('transactions')[0]!.args).toMatchObject({ account_id: 'current', kind: 'starting_balance', deleted_at: null })
  })

  test('a starting balance between the rows offers to take out only those before it', async () => {
    const { m, user } = setup(details({ opened_on: '2027-02-20' }), [
      { ref_id: 'h1', date: '2027-02-20', amount: -2500 }, { ref_id: 'h2', date: '2027-02-25', amount: 10000 },
    ], { transactions: { data: [{ date: '2027-02-22', amount: 50000 }] } }, { apply_account_held_rows: applied() })
    const ready = await screen.findByTestId('held-ready')
    expect(within(ready).getByRole('checkbox', { name: /Take the 1 row dated before 22 Feb 2027 out of the starting balance/ })).toBeTruthy()
    await user.click(within(ready).getByRole('button', { name: 'Import 2 rows' }))
    await waitFor(() => expect(m.callsTo('apply_account_held_rows')).toHaveLength(1))
    expect(m.callsTo('apply_account_held_rows')[0]!.args).toEqual({ p_account: 'current', p_rebase: true })
  })

  test('a migrated account\'s rows from before its cutover go to the review list: no date to offer, nothing to import', async () => {
    const { user, onReview } = setup(details({ opened_on: '2025-11-18', cutover_on: '2027-02-28' }), [
      { ref_id: 'h1', date: '2026-06-04', amount: -200000 }, { ref_id: 'h2', date: '2027-02-25', amount: -76486 },
    ])
    const review = await screen.findByTestId('held-review')
    expect(review.textContent).toMatch(/2 bank rows are dated before .*2027, when this account came over from YNAB/)
    expect(screen.getByText('Held back: dated before the move from YNAB')).toBeTruthy()
    expect(screen.queryByTestId('held-ready')).toBe(null)
    expect(screen.queryByTestId('held-waiting')).toBe(null)
    expect(screen.queryByRole('button', { name: /as the opening date/ })).toBe(null)
    await user.click(within(review).getByRole('button', { name: 'Go to Review' }))
    expect(onReview).toHaveBeenCalledOnce()
  })

  test('a refused opening date shows the database\'s reason', async () => {
    const { user } = setup(details(), [], {}, {
      update_account: { error: { code: '22023', message: 'this account has rows from 2027-03-02; it can open on 2027-03-02 at the latest' } },
    })
    const date = await screen.findByLabelText('Opened on')
    await user.clear(date)
    await user.type(date, '2027-03-10')
    await user.click(screen.getByRole('button', { name: 'Save settings' }))
    expect(await screen.findByText(/it can open on 2027-03-02 at the latest/)).toBeTruthy()
  })

  test('Close account starts from the settings sheet', async () => {
    const m = mockDb({ account_balances: { data: [balance] } }, {
      budgets: { data: [] }, v_transactions: { data: [] }, categories: { data: categories }, category_groups: { data: groups },
      payees: { data: [] }, accounts: { data: [details()] }, v_review: { data: [] },
    })
    renderWithDb(<RegisterView budgetId={BUDGET} accountId="current" today="2027-03-20" onAccountClosed={vi.fn()} />, m)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Settings' }))
    await user.click(await screen.findByRole('button', { name: 'Close account…' }))
    expect(await screen.findByRole('dialog', { name: 'Close Current' })).toBeTruthy()
    expect(screen.queryByRole('dialog', { name: 'Account settings' })).toBe(null)
  })
})

const isa = details({ id: 'isa', name: 'Trading 212 ISA', kind: 'investment', on_budget: false })

describe('Trading 212 link', () => {
  test('an off-budget investment account links by inserting its own broker_links row', async () => {
    const { m, user } = setup(isa, [], { broker_links: { data: [] }, 'insert:broker_links': { data: [{ id: 'link-1' }] } })
    const select = await screen.findByRole('combobox', { name: 'Whose Trading 212' })
    await user.selectOptions(select, 'T212_2')
    await user.click(screen.getByRole('button', { name: 'Link Trading 212' }))
    await waitFor(() => expect(m.callsTo('broker_links', 'insert')).toHaveLength(1))
    expect(m.callsTo('broker_links', 'insert')[0]!.args.values).toEqual({ account_id: 'isa', provider: 'trading212', secret_prefix: 'T212_2' })
    expect(await screen.findByText(/Trading 212 linked/)).toBeTruthy()
  })

  test('a member with a household slot is offered their own slot\'s keys only', async () => {
    const { m, user } = setup(isa, [], { broker_links: { data: [] }, 'insert:broker_links': { data: [{ id: 'link-3' }] } },
      { my_profile: { data: [{ display_name: 'Carol', member_slot: 3 }] } })
    await waitFor(() => expect(m.callsTo('my_profile')).not.toHaveLength(0))
    const select = await screen.findByRole('combobox', { name: 'Whose Trading 212' }) as HTMLSelectElement
    await waitFor(() => expect([...select.options].map((o) => o.textContent)).toEqual(['Carol’s Trading 212 (T212_3)']))
    await user.click(screen.getByRole('button', { name: 'Link Trading 212' }))
    await waitFor(() => expect(m.callsTo('broker_links', 'insert')).toHaveLength(1))
    expect(m.callsTo('broker_links', 'insert')[0]!.args.values).toMatchObject({ secret_prefix: 'T212_3' })
  })

  test('a link another member already made is explained', async () => {
    const { user } = setup(isa, [], {
      broker_links: { data: [] },
      'insert:broker_links': { error: { code: '23505', message: 'duplicate key value violates unique constraint "broker_links_account"' } },
    })
    await user.click(await screen.findByRole('button', { name: 'Link Trading 212' }))
    expect(await screen.findByText(/already has a Trading 212 link; perhaps another member made it/)).toBeTruthy()
  })

  test('a linked account shows the last read and error, and unlinks with two taps', async () => {
    const { m, user } = setup(isa, [], {
      broker_links: { data: [{ id: 'link-1', secret_prefix: 'T212_1', last_balance_at: '2027-03-20T06:30:05Z', last_error_code: 't212_rate_limited' }] },
    }, { delete_broker_link: { data: true } })
    const linked = await screen.findByTestId('broker-linked')
    expect(linked.textContent).toContain('T212_1')
    expect(linked.textContent).toMatch(/Last value read 20 Mar 2027/)
    expect(within(linked).getByRole('alert').textContent).toMatch(/asked to slow down/)
    await user.click(within(linked).getByRole('button', { name: 'Unlink Trading 212' }))
    expect(m.callsTo('delete_broker_link')).toEqual([])
    await user.click(within(linked).getByRole('button', { name: 'Tap again to unlink' }))
    await waitFor(() => expect(m.callsTo('delete_broker_link')).toHaveLength(1))
    expect(m.callsTo('delete_broker_link')[0]!.args).toEqual({ p_link: 'link-1' })
  })

  test('an on-budget account has no Trading 212 card', async () => {
    const { m } = setup(details({ kind: 'investment' }))
    await screen.findByRole('textbox', { name: 'Name' })
    expect(screen.queryByText('Trading 212')).toBe(null)
    expect(m.callsTo('broker_links')).toEqual([])
  })
})
