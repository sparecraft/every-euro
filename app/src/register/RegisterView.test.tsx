// The register against a mocked client: edits go through update_transaction with the version
// read and the whole editable state, a stale version is explained and reloaded, the cleared
// toggle keeps everything else, reconciling sends the bank balance in cents, and a split's
// date changes only with its lines (save_split). M4: a linked feed's bank balance in the
// reconcile sheet, with the difference and "Use the bank balance" (dated the bank's day), and
// "Always rename rows like this" when an imported row's payee is renamed.
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { FeedHealth } from '../api/connections'
import type { AccountBalance, RegisterRow } from '../api/types'
import { BUDGET, categories, groups } from '../test/fixtureA'
import { mockDb, type Responder } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { pick } from '../test/picker'
import { resetViewport, setViewportWidth } from '../test/viewport'
import { RegisterView } from './RegisterView'

const current: AccountBalance = {
  account_id: 'current', account_name: 'Current', on_budget: true, currency: 'EUR', closed: false,
  balance_native: 307450, balance_budget: 307450, cleared_balance: 307450, working_balance: 306450,
}
const savings: AccountBalance = { ...current, account_id: 'savings', account_name: 'Savings', balance_native: 0,
  balance_budget: 0, cleared_balance: 0, working_balance: 0 }

const row = (patch: Partial<RegisterRow>): RegisterRow => ({
  id: 'r1', date: '2027-01-05', account_id: 'current', account_name: 'Current', on_budget: true, account_currency: 'EUR',
  payee_id: 'p1', payee_name: 'SuperValu', category_id: 'groceries', category_name: 'Groceries', role: 'activity',
  transfer_id: null, transfer_account_id: null, transfer_account_name: null, amount: -4550, amount_budget: -4550,
  memo: null, cleared: 'cleared', approved: true, kind: 'normal', is_split: false, lines: null, version: 2, ...patch,
})

function setup(update: Responder = { data: 3 }, rows?: RegisterRow[]) {
  const m = mockDb(
    { account_balances: { data: [current, savings] }, update_transaction: update, reconcile_account: { data: { adjustment_id: 'adj', adjustment: -400, reconciled: 6 } } },
    {
      v_transactions: { data: rows ?? [row({}), row({ id: 'r2', payee_name: 'Coffee', amount: -1000, amount_budget: -1000, cleared: 'uncleared', category_id: 'fun', category_name: 'Fun', version: 1, date: '2027-02-14' })] },
      categories: { data: categories }, category_groups: { data: groups }, payees: { data: [{ id: 'p1', name: 'SuperValu' }] },
    },
  )
  renderWithDb(<RegisterView budgetId={BUDGET} accountId="current" today="2027-02-28" onAccountClosed={vi.fn()} />, m)
  return { m, user: userEvent.setup() }
}

describe('RegisterView', () => {
  test('lists the account\'s rows with balances; the query is filtered and limited', async () => {
    const { m } = setup()
    expect(await screen.findByRole('heading', { name: 'Current' })).toBeTruthy()
    expect(screen.getByText('€3,064.50')).toBeTruthy()
    expect(screen.getByText('-€45.50')).toBeTruthy()
    expect(m.callsTo('v_transactions')[0]!.args).toMatchObject({ budget_id: BUDGET, account_id: 'current' })
  })

  test('an edit sends the whole state with the version read', async () => {
    const { m, user } = setup()
    await user.click(await screen.findByRole('button', { name: /Edit SuperValu/ }))
    const dialog = screen.getByRole('dialog', { name: 'Edit transaction' })
    const amount = within(dialog).getByRole('textbox', { name: 'Amount' })
    await user.clear(amount)
    await user.type(amount, '47.10')
    await user.type(within(dialog).getByRole('textbox', { name: 'Memo' }), 'weekly shop')
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('update_transaction')).toHaveLength(1))
    expect(m.callsTo('update_transaction')[0]!.args).toEqual({
      p_txn: 'r1', p_version: 2, p_account: 'current', p_date: '2027-01-05', p_amount: -4710, p_payee: 'SuperValu',
      p_category: 'groceries', p_memo: 'weekly shop', p_cleared: 'cleared', p_approved: true,
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
  })

  test('EE409 on an edit: explained, the form stays, the register reloads', async () => {
    const { m, user } = setup({ error: { code: 'EE409', message: 'this transaction changed since it was read' } })
    await user.click(await screen.findByRole('button', { name: /Edit SuperValu/ }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/changed on the other phone a moment ago/)).toBeTruthy()
    await waitFor(() => expect(m.callsTo('v_transactions').length).toBeGreaterThanOrEqual(2))
  })

  test('the cleared toggle changes only the cleared state', async () => {
    const { m, user } = setup()
    const coffee = (await screen.findByRole('button', { name: /Edit Coffee/ })).closest('li')!
    await user.click(within(coffee).getByRole('button', { name: /Not cleared; mark as cleared/ }))
    await waitFor(() => expect(m.callsTo('update_transaction')).toHaveLength(1))
    expect(m.callsTo('update_transaction')[0]!.args).toMatchObject({
      p_txn: 'r2', p_version: 1, p_amount: -1000, p_category: 'fun', p_cleared: 'cleared', p_payee: 'Coffee',
    })
  })

  test('reconciling to the bank\'s balance sends cents and today (rules §8, Example 23)', async () => {
    const { m, user } = setup()
    await user.click(await screen.findByRole('button', { name: 'Reconcile' }))
    const dialog = screen.getByRole('dialog', { name: 'Reconcile Current' })
    const input = within(dialog).getByRole('textbox', { name: 'Bank balance' })
    expect((input as HTMLInputElement).value).toBe('3074.50')
    await user.clear(input)
    await user.type(input, '3070.50')
    await user.click(within(dialog).getByRole('button', { name: 'Reconcile to this balance' }))
    await waitFor(() => expect(m.callsTo('reconcile_account')).toHaveLength(1))
    expect(m.callsTo('reconcile_account')[0]!.args).toEqual({ p_account: 'current', p_bank_balance: 307050, p_as_of: '2027-02-28' })
    expect(await screen.findByText(/adjustment of -€4.00/)).toBeTruthy()
  })

  test('a split\'s date is locked in the form and changes in the split editor, through save_split with p_date', async () => {
    const { m, user } = setup()
    const split = row({
      id: 's1', payee_name: 'Market', amount: -3000, amount_budget: -3000, category_id: null, category_name: null,
      is_split: true, version: 4,
      lines: [
        { id: 'l1', amount: -2000, amount_budget: -2000, category_id: 'fun', category_name: 'Fun', transfer_id: null,
          transfer_account_name: null, memo: null },
        { id: 'l2', amount: -1000, amount_budget: -1000, category_id: 'groceries', category_name: 'Groceries',
          transfer_id: null, transfer_account_name: null, memo: null },
      ],
    })
    m.tables.v_transactions = { data: [split] }
    m.tables.transaction_lines = { data: [
      { id: 'l1', amount: -2000, category_id: 'fun', transfer_id: null, memo: null, sort_order: 0 },
      { id: 'l2', amount: -1000, category_id: 'groceries', transfer_id: null, memo: null, sort_order: 1 },
    ] }
    m.rpc.save_split = { data: 's1' }
    await user.click(await screen.findByRole('button', { name: /Edit Market/ }))
    const form = screen.getByRole('dialog', { name: 'Edit transaction' })
    expect((within(form).getByLabelText('Date') as HTMLInputElement).disabled).toBe(true)
    await user.click(within(form).getByRole('button', { name: 'Edit split' }))
    const editor = await screen.findByRole('dialog', { name: 'Split' })
    fireEvent.change(await within(editor).findByLabelText('Split date'), { target: { value: '2027-01-04' } })
    await user.click(within(editor).getByRole('button', { name: 'Save split' }))
    await waitFor(() => expect(m.callsTo('save_split')).toHaveLength(1))
    expect(m.callsTo('save_split')[0]!.args).toEqual({
      p_txn: 's1', p_amount: null, p_date: '2027-01-04', p_lines: [
        { id: 'l1', amount: -2000, category_id: 'fun', transfer_account_id: null, memo: null },
        { id: 'l2', amount: -1000, category_id: 'groceries', transfer_account_id: null, memo: null },
      ],
    })
    expect(m.callsTo('update_transaction')).toEqual([])
  })

  test('a new outflow goes through add_transaction as negative cents', async () => {
    const { m, user } = setup()
    m.rpc.add_transaction = { data: 'new-id' }
    await user.click(await screen.findByRole('button', { name: 'Add' }))
    const dialog = screen.getByRole('dialog', { name: 'Add transaction' })
    await user.type(within(dialog).getByRole('textbox', { name: 'Amount' }), '12.30')
    await user.type(within(dialog).getByRole('combobox', { name: 'Payee' }), 'Corner Shop')
    await pick(user, within(dialog).getByRole('combobox', { name: 'Category' }), 'fun')
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(m.callsTo('add_transaction')).toHaveLength(1))
    expect(m.callsTo('add_transaction')[0]!.args).toEqual({
      p_account: 'current', p_date: '2027-02-28', p_amount: -1230, p_payee: 'Corner Shop', p_category: 'fun', p_memo: null,
      p_cleared: 'uncleared', p_approved: true,
    })
  })

  test('the linked feed\'s booked balance: the difference on the bank\'s day, reconciled today (rules §8)', async () => {
    const { m, user } = setup()
    m.rpc.v_connection_health = { data: [feed({ balance_amount: 306050 })] }
    // through 27 Feb Every Euro has 3,064.50 cleared (10.00 more cleared on the 28th); the bank closed the 27th at 3,060.50
    m.rpc.account_balances = (args) => ({ data: args.p_as_of === '2027-02-27'
      ? [{ ...current, cleared_balance: 306450, working_balance: 306450 }, savings]
      : [current, savings] })
    await user.click(await screen.findByRole('button', { name: 'Reconcile' }))
    const dialog = screen.getByRole('dialog', { name: 'Reconcile Current' })
    const bank = await within(dialog).findByRole('region', { name: 'Bank balance' })
    expect(await within(bank).findByText('Cleared here through 27 Feb')).toBeTruthy()
    expect(bank.textContent).toContain('The bank (CLBD, closing booked) on 27 Feb€3,060.50')
    expect(bank.textContent).toContain('Cleared here through 27 Feb€3,064.50')
    expect(bank.textContent).toContain('Difference-€4.00')
    expect(m.callsTo('account_balances').some((c) => c.args.p_as_of === '2027-02-27')).toBe(true)
    await user.click(within(bank).getByRole('button', { name: 'Use the bank balance' }))
    // today's cleared 3,074.50 with the difference: the adjustment is the −4.00 the bank disagrees by
    expect((within(dialog).getByRole('textbox', { name: 'Bank balance' }) as HTMLInputElement).value).toBe('3070.50')
    await user.click(within(dialog).getByRole('button', { name: 'Reconcile to this balance' }))
    await waitFor(() => expect(m.callsTo('reconcile_account')).toHaveLength(1))
    expect(m.callsTo('reconcile_account')[0]!.args).toEqual({ p_account: 'current', p_bank_balance: 307050, p_as_of: '2027-02-28' })
  })

  test('an available balance counts pending payments: compared with the working balance, used without them', async () => {
    const { m, user } = setup()
    m.rpc.v_connection_health = { data: [feed({ balance_amount: 306450, balance_type: 'CLAV', balance_date: '2027-02-28' })] }
    await user.click(await screen.findByRole('button', { name: 'Reconcile' }))
    const dialog = screen.getByRole('dialog', { name: 'Reconcile Current' })
    const bank = await within(dialog).findByRole('region', { name: 'Bank balance' })
    expect(bank.textContent).toContain('Here through 28 Feb, uncleared rows included€3,064.50')
    expect(bank.textContent).toContain('DifferenceNone')
    expect(bank.textContent).toContain('counts pending payments')
    await user.click(within(bank).getByRole('button', { name: 'Use the bank balance' }))
    expect((within(dialog).getByRole('textbox', { name: 'Bank balance' }) as HTMLInputElement).value).toBe('3074.50')
    // today's balance: no second read
    expect(m.callsTo('account_balances').every((c) => c.args.p_as_of === undefined)).toBe(true)
  })

  test('an opening balance is the day before\'s close', async () => {
    const { m, user } = setup()
    m.rpc.v_connection_health = { data: [feed({ balance_amount: 307450, balance_type: 'OPBD', balance_date: '2027-02-28' })] }
    m.rpc.account_balances = (args) => ({ data: args.p_as_of === '2027-02-27'
      ? [{ ...current, cleared_balance: 307450, working_balance: 307450 }, savings]
      : [current, savings] })
    await user.click(await screen.findByRole('button', { name: 'Reconcile' }))
    const bank = await within(screen.getByRole('dialog')).findByRole('region', { name: 'Bank balance' })
    expect(await within(bank).findByText('Cleared here through 27 Feb')).toBeTruthy()
    expect(bank.textContent).toContain('The bank (OPBD, opening booked) on 28 Feb')
    expect(bank.textContent).toContain('DifferenceNone')
  })

  test('no linked feed (or another account\'s): no bank balance', async () => {
    const { m, user } = setup()
    m.rpc.v_connection_health = { data: [feed({ account_id: 'savings' })] }
    await user.click(await screen.findByRole('button', { name: 'Reconcile' }))
    const dialog = screen.getByRole('dialog', { name: 'Reconcile Current' })
    await waitFor(() => expect(m.callsTo('v_connection_health')).toHaveLength(1))
    expect(within(dialog).queryByRole('region', { name: 'Bank balance' })).toBe(null)
  })

  test('renaming an imported row\'s payee offers a rule for every row like it', async () => {
    const imported = row({ id: 'r7', payee_name: 'Vdp Supervalu', bank_payee_raw: 'VDP-SUPERVALU 1234', approved: false, version: 5 })
    const { m, user } = setup({ data: 6 }, [row({}), imported])
    m.rpc.add_payee_alias = { data: 'al2' }
    m.rpc.apply_rules = { data: 3 }
    // a row typed by hand has no bank text, so no offer
    await user.click(await screen.findByRole('button', { name: /Edit SuperValu on/ }))
    let dialog = screen.getByRole('dialog', { name: 'Edit transaction' })
    await user.type(within(dialog).getByRole('combobox', { name: 'Payee' }), ' Ltd')
    expect(within(dialog).queryByRole('checkbox', { name: 'Always rename rows like this' })).toBe(null)
    await user.click(within(dialog).getByRole('button', { name: 'Close' }))

    await user.click(screen.getByRole('button', { name: /Edit Vdp Supervalu on/ }))
    dialog = screen.getByRole('dialog', { name: 'Edit transaction' })
    expect(within(dialog).getByText('The bank says: VDP-SUPERVALU 1234')).toBeTruthy()
    expect(within(dialog).queryByRole('checkbox', { name: 'Always rename rows like this' })).toBe(null)
    const payee = within(dialog).getByRole('combobox', { name: 'Payee' })
    await user.clear(payee)
    await user.type(payee, 'SuperValu')
    await user.click(within(dialog).getByRole('checkbox', { name: 'Always rename rows like this' }))
    const ruleCategory = within(dialog).getByRole('combobox', { name: 'Rule category' })
    expect(ruleCategory.dataset.value).toBe('groceries')
    // the rule follows the row's category until its own picker is used
    await pick(user, within(dialog).getByRole('combobox', { name: 'Category' }), 'fun')
    expect(ruleCategory.dataset.value).toBe('fun')
    await pick(user, ruleCategory, 'groceries')
    await pick(user, within(dialog).getByRole('combobox', { name: 'Category' }), 'eating-out')
    expect(ruleCategory.dataset.value).toBe('groceries')
    await user.click(within(dialog).getByRole('checkbox', { name: 'Approve them automatically' }))
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('apply_rules')).toHaveLength(1))
    expect(m.callsTo('update_transaction')[0]!.args).toMatchObject({ p_txn: 'r7', p_version: 5, p_payee: 'SuperValu' })
    expect(m.callsTo('add_payee_alias')[0]!.args).toEqual({
      p_budget: BUDGET, p_pattern: 'VDP-SUPERVALU 1234', p_kind: 'exact', p_payee: 'SuperValu', p_category: 'groceries',
      p_auto_approve: true,
    })
    expect(m.callsTo('apply_rules')[0]!.args).toEqual({ p_budget: BUDGET })
    expect(await screen.findByText('Saved; the rule changed 3 waiting rows.')).toBeTruthy()
  })
})

const feed = (patch: Partial<FeedHealth>): FeedHealth => ({
  bank_account_id: 'ba1', connection_id: 'c1', owner_user_id: 'w', owner_name: 'Alice', aspsp_name: 'Mock ASPSP',
  status: 'active', valid_until: '2027-04-20T04:00:00+00:00', days_to_expiry: 51, last_success_at: '2027-02-28T06:01:00+00:00',
  last_error_code: null, feed_name: 'Current Account', iban_masked: 'IE00…0001', currency: 'EUR', last_booked_date: '2027-02-27',
  balance_amount: 307050, balance_type: 'CLBD', balance_date: '2027-02-27', account_id: 'current', account_name: 'Current',
  budget_id: BUDGET, budget_name: 'Budget A', waiting_rows: 0, open_alerts: 0, ...patch,
})

describe('RegisterView: the actions', () => {
  afterEach(() => resetViewport())
  const pension: AccountBalance = { ...current, account_id: 'pension', account_name: 'Pension', on_budget: false }
  const render = () => renderWithDb(
    <RegisterView budgetId={BUDGET} accountId="pension" today="2027-02-28" onAccountClosed={vi.fn()} onImport={vi.fn()} />,
    mockDb({ account_balances: { data: [current, pension] } }, {
      v_transactions: { data: [] }, categories: { data: categories }, category_groups: { data: groups }, payees: { data: [] },
    }),
  )
  const names = (where: HTMLElement) => within(where).getAllByRole('button').map((b) => b.textContent)

  test('on the phone and a tablet: five tiles in one row, "Import" for the statement import, and the gear for settings', async () => {
    for (const width of [375, 768]) {
      setViewportWidth(width)
      const { unmount } = render()
      expect(names(await screen.findByTestId('account-tiles'))).toEqual(['Add', 'Transfer', 'Import', 'Reconcile', 'Update value'])
      expect(screen.getByRole('button', { name: 'Settings' }).textContent).toBe('')
      unmount()
    }
  })

  test('on a desktop: labelled buttons beside the name, Import among them', async () => {
    setViewportWidth(1280)
    render()
    await screen.findByRole('heading', { name: 'Pension' })
    expect(screen.queryByTestId('account-tiles')).toBe(null)
    expect(screen.getByRole('button', { name: 'Import' }).textContent).toBe('Import')
    expect(screen.queryByRole('button', { name: /CSV/ })).toBe(null)
  })
})
