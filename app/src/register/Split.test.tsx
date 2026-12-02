// Splitting rows across categories (rules §6) from every entry point of the register, against a
// mocked client: the category picker's first entry "Split…" (and nowhere it does not belong);
// a new row split in the add form, saved as add_transaction without a category and then
// save_split with the lines; save_split failing after the row was added (the row is kept, the
// form says so and keeps the lines, a retry splits the same row and never adds a second); the
// "+ Transaction" sheet; a saved row's picker opening the split sheet; the desktop table's
// inline category cell (a category in place, "Split…", a split's "Split (n)"); and the combined
// register doing the same on the phone and the desktop. A saved transfer line dropped or given a
// category instead ends its transfer (rules §6): the sheet says so before saving, and afterwards
// which other sides went and which stay.
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { AccountBalance, RegisterRow } from '../api/types'
import { BUDGET, categories, groups } from '../test/fixtureA'
import { mockDb, type Responder } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { openPicker, optionNames, pick } from '../test/picker'
import { resetViewport, setViewportWidth } from '../test/viewport'
import { CombinedRegisterView } from './CombinedRegisterView'
import { CategoryPicker, SPLIT_VALUE } from './pickers'
import { QuickAdd } from './QuickAdd'
import { RegisterView } from './RegisterView'
import { endedNotice, endingNote, endingTransfers, SplitEditor } from './SplitEditor'

afterEach(() => { resetViewport(); localStorage.clear() })

const account = (patch: Partial<AccountBalance>): AccountBalance => ({
  account_id: 'current', account_name: 'Current', on_budget: true, currency: 'EUR', closed: false,
  balance_native: 307450, balance_budget: 307450, cleared_balance: 307450, working_balance: 307450, ...patch,
})
const current = account({})
const wallet = account({ account_id: 'wallet', account_name: 'Wallet', balance_native: 5000, balance_budget: 5000,
  cleared_balance: 5000, working_balance: 5000 })

const row = (patch: Partial<RegisterRow>): RegisterRow => ({
  id: 'r1', date: '2027-02-14', account_id: 'current', account_name: 'Current', on_budget: true, account_currency: 'EUR',
  payee_id: 'p1', payee_name: 'SuperValu', category_id: 'groceries', category_name: 'Groceries', role: 'activity',
  transfer_id: null, transfer_account_id: null, transfer_account_name: null, amount: -4550, amount_budget: -4550,
  memo: null, cleared: 'cleared', approved: true, kind: 'normal', is_split: false, lines: null, version: 2, ...patch,
})
const market = row({
  id: 's1', payee_name: 'Market', amount: -3000, amount_budget: -3000, category_id: null, category_name: null, role: 'activity',
  is_split: true, version: 4, date: '2027-02-10', account_id: 'wallet', account_name: 'Wallet',
  lines: [
    { id: 'l1', amount: -2000, amount_budget: -2000, category_id: 'fun', category_name: 'Fun', transfer_id: null,
      transfer_account_name: null, memo: null },
    { id: 'l2', amount: -1000, amount_budget: -1000, category_id: 'groceries', category_name: 'Groceries', transfer_id: null,
      transfer_account_name: null, memo: null },
  ],
})
const rows: RegisterRow[] = [
  row({}),
  row({ id: 'r2', payee_name: 'Coffee', amount: -1000, amount_budget: -1000, category_id: null, category_name: null,
    role: 'uncategorised', version: 1, date: '2027-02-12' }),
  row({ id: 'r3', payee_name: null, amount: -5000, amount_budget: -5000, category_id: null, category_name: null, role: 'transfer',
    transfer_id: 'x1', transfer_account_id: 'wallet', transfer_account_name: 'Wallet', version: 1, date: '2027-02-11' }),
  market,
]
const storedLines = [
  { id: 'l1', amount: -2000, category_id: 'fun', transfer_id: null, memo: null, sort_order: 0 },
  { id: 'l2', amount: -1000, category_id: 'groceries', transfer_id: null, memo: null, sort_order: 1 },
]

/** v_transactions answers for the accounts asked about. */
const registerOf = (list: RegisterRow[]) => (args: Record<string, unknown>) => {
  const ids = Array.isArray(args.account_id) ? args.account_id as string[] : [args.account_id as string]
  return { data: list.filter((r) => ids.includes(r.account_id)) }
}

function mocks(rpc: Record<string, Responder> = {}) {
  return mockDb(
    { account_balances: { data: [current, wallet] }, add_transaction: { data: 'new-id' }, save_split: { data: 'new-id' },
      update_transaction: { data: 3 }, ...rpc },
    {
      budgets: { data: [{ id: BUDGET, name: 'Budget A', currency: 'EUR', is_staging: false }] },
      v_transactions: registerOf(rows), transactions: { data: [] },
      // a row not split yet has no lines; Market has two
      transaction_lines: (args) => ({ data: args.transaction_id === 's1' ? storedLines : [] }),
      categories: { data: categories }, category_groups: { data: groups }, payees: { data: [{ id: 'p1', name: 'SuperValu' }] },
    },
  )
}

function register(rpc: Record<string, Responder> = {}, accountId = 'current') {
  const m = mocks(rpc)
  renderWithDb(<RegisterView budgetId={BUDGET} accountId={accountId} today="2027-02-28" onAccountClosed={vi.fn()} />, m)
  return { m, user: userEvent.setup() }
}

async function openAdd(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Add' }))
  return screen.getByRole('dialog', { name: 'Add transaction' })
}

const line = (dialog: HTMLElement, n: number) => within(dialog).getByRole('group', { name: `Line ${n}` })

async function fillLine(user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement, n: number, amount: string, category: string) {
  const amountBox = within(line(dialog, n)).getByRole('textbox', { name: `Line ${n} amount` })
  await user.clear(amountBox)
  await user.type(amountBox, amount)
  await pick(user, within(line(dialog, n)).getByRole('combobox', { name: `Line ${n} category` }), category)
}

describe('the category picker', () => {
  test('"Split…" comes first when the row can be split; choosing it splits and keeps the category', async () => {
    const onChange = vi.fn()
    const onSplit = vi.fn()
    const user = userEvent.setup()
    const { rerender } = render(<CategoryPicker categories={categories} groups={groups} value="fun" onChange={onChange} onSplit={onSplit} />)
    const field = screen.getByRole('combobox', { name: 'Category' })
    expect(field.textContent).toBe('Fun')
    const list = await openPicker(user, field)
    expect(optionNames(list).slice(0, 3)).toEqual(['Split…', 'Uncategorised', 'Ready to Assign (income)'])
    expect(list.querySelector('[role="option"]')!.getAttribute('data-value')).toBe(SPLIT_VALUE)
    await pick(user, field, SPLIT_VALUE)
    expect(onSplit).toHaveBeenCalledTimes(1)
    expect(onChange).not.toHaveBeenCalled()
    expect(field.dataset.value).toBe('fun')
    // no onSplit (a split line, a rule, a transfer): no entry
    rerender(<CategoryPicker categories={categories} groups={groups} value="fun" onChange={onChange} />)
    expect(optionNames(await openPicker(user, screen.getByRole('combobox', { name: 'Category' })))).not.toContain('Split…')
  })
})

describe('splitting a new row in the add form', () => {
  test('"Split…" opens the lines in the form; Add sends add_transaction without a category, then save_split', async () => {
    const { m, user } = register()
    const dialog = await openAdd(user)
    await user.type(within(dialog).getByRole('textbox', { name: 'Amount' }), '72.20')
    await user.type(within(dialog).getByRole('combobox', { name: 'Payee' }), 'Dunnes Stores')
    await pick(user, within(dialog).getByRole('combobox', { name: 'Category' }), 'groceries')
    await pick(user, within(dialog).getByRole('combobox', { name: 'Category' }), SPLIT_VALUE)
    const split = within(dialog).getByRole('region', { name: 'Split' })
    // the whole amount on the first line with the category chosen, an empty second line
    expect((within(split).getByRole('textbox', { name: 'Line 1 amount' }) as HTMLInputElement).value).toBe('72.20')
    expect(within(split).getByRole('combobox', { name: 'Line 1 category' }).dataset.value).toBe('groceries')
    expect((within(split).getByRole('textbox', { name: 'Line 2 amount' }) as HTMLInputElement).value).toBe('')
    expect(within(dialog).queryByRole('combobox', { name: 'Category' })).toBe(null)
    // the line pickers have no "Split…"
    expect(within(within(split).getByRole('combobox', { name: 'Line 1 category' })).queryByRole('option', { name: 'Split…' })).toBe(null)

    await fillLine(user, dialog, 1, '50.20', 'groceries')
    await fillLine(user, dialog, 2, '12.00', 'fun')
    expect(within(split).getByTestId('left-to-split').textContent).toBe('-€10.00')
    await user.click(within(split).getByRole('button', { name: 'Add line' }))
    await fillLine(user, dialog, 3, '10.00', 'eating-out')
    expect(within(split).getByTestId('left-to-split').textContent).toBe('€0.00')
    await user.type(within(line(dialog, 3)).getByRole('textbox', { name: 'Line 3 memo' }), 'lunch')

    await user.click(within(dialog).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(m.callsTo('save_split')).toHaveLength(1))
    expect(m.callsTo('add_transaction')).toHaveLength(1)
    expect(m.callsTo('add_transaction')[0]!.args).toEqual({
      p_account: 'current', p_date: '2027-02-28', p_amount: -7220, p_payee: 'Dunnes Stores', p_category: null, p_memo: null,
      p_cleared: 'uncleared', p_approved: true,
    })
    expect(m.callsTo('save_split')[0]!.args).toEqual({
      p_txn: 'new-id', p_amount: null, p_date: null, p_lines: [
        { amount: -5020, category_id: 'groceries', transfer_account_id: null, memo: null },
        { amount: -1200, category_id: 'fun', transfer_account_id: null, memo: null },
        { amount: -1000, category_id: 'eating-out', transfer_account_id: null, memo: 'lunch' },
      ],
    })
    // add first, then split
    const order = m.calls.filter((c) => c.kind === 'rpc' && ['add_transaction', 'save_split'].includes(c.name)).map((c) => c.name)
    expect(order).toEqual(['add_transaction', 'save_split'])
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
    expect(m.callsTo('update_transaction')).toEqual([])
  })

  test('lines that do not add up are refused before anything is sent; "Undo split" returns the picker', async () => {
    const { m, user } = register()
    const dialog = await openAdd(user)
    await user.type(within(dialog).getByRole('textbox', { name: 'Amount' }), '30')
    // the button under Add opens the same lines
    await user.click(within(dialog).getByRole('button', { name: 'Split across categories' }))
    await fillLine(user, dialog, 1, '20', 'fun')
    await fillLine(user, dialog, 2, '5', 'groceries')
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))
    expect(within(dialog).getByRole('alert').textContent).toContain('The lines must add up to the whole amount.')
    expect(m.callsTo('add_transaction')).toEqual([])

    await user.click(within(dialog).getByRole('button', { name: 'Undo split' }))
    expect(within(dialog).queryByRole('region', { name: 'Split' })).toBe(null)
    await pick(user, within(dialog).getByRole('combobox', { name: 'Category' }), 'fun')
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(m.callsTo('add_transaction')).toHaveLength(1))
    expect(m.callsTo('add_transaction')[0]!.args).toMatchObject({ p_amount: -3000, p_category: 'fun' })
    expect(m.callsTo('save_split')).toEqual([])
  })

  test('save_split failing after the add keeps the row and the lines; trying again splits that row, never a second one', async () => {
    let failures = 1
    const { m, user } = register({
      save_split: () => (failures-- > 0
        ? { error: { code: '22023', message: 'line 2: account x is not in this budget' } }
        : { data: 'new-id' }),
    })
    const dialog = await openAdd(user)
    await user.type(within(dialog).getByRole('textbox', { name: 'Amount' }), '30')
    await user.type(within(dialog).getByRole('combobox', { name: 'Payee' }), 'Market')
    await pick(user, within(dialog).getByRole('combobox', { name: 'Category' }), SPLIT_VALUE)
    await fillLine(user, dialog, 1, '20', 'fun')
    await fillLine(user, dialog, 2, '10', 'groceries')
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))

    // the row is saved (Uncategorised) and the form says why the split is not
    const banner = await within(dialog).findByText('Saved, but without its split')
    expect(banner.parentElement!.textContent).toContain('Line 2: account x is not in this budget')
    expect(banner.parentElement!.textContent).toContain('in the register as Uncategorised')
    expect(await screen.findByText('Saved, but without its split.')).toBeTruthy()
    expect(m.callsTo('add_transaction')).toHaveLength(1)
    expect(m.callsTo('add_transaction')[0]!.args).toMatchObject({ p_category: null, p_payee: 'Market' })
    // the register reloads and shows the new row
    await waitFor(() => expect(m.callsTo('v_transactions').length).toBeGreaterThanOrEqual(2))
    // the lines stay open; what was saved with the row is locked; the button now saves the split
    expect(within(dialog).getByRole('region', { name: 'Split' })).toBeTruthy()
    expect((within(dialog).getByRole('textbox', { name: 'Amount' }) as HTMLInputElement).disabled).toBe(true)
    expect((within(dialog).getByRole('combobox', { name: 'Payee' }) as HTMLInputElement).disabled).toBe(true)
    expect((within(dialog).getByLabelText('Date') as HTMLInputElement).disabled).toBe(true)
    expect(within(dialog).queryByRole('button', { name: 'Undo split' })).toBe(null)

    await fillLine(user, dialog, 2, '10', 'eating-out')
    await user.click(within(dialog).getByRole('button', { name: 'Save split' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
    expect(m.callsTo('add_transaction')).toHaveLength(1)
    expect(m.callsTo('save_split').map((c) => c.args.p_txn)).toEqual(['new-id', 'new-id'])
    expect(m.callsTo('save_split')[1]!.args.p_lines).toEqual([
      { amount: -2000, category_id: 'fun', transfer_account_id: null, memo: null },
      { amount: -1000, category_id: 'eating-out', transfer_account_id: null, memo: null },
    ])
  })

  test('add_transaction failing adds nothing; trying again adds once and splits', async () => {
    let failures = 1
    const { m, user } = register({
      add_transaction: () => (failures-- > 0 ? { error: { code: '22023', message: 'account Current is closed' } } : { data: 'new-id' }),
    })
    const dialog = await openAdd(user)
    await user.type(within(dialog).getByRole('textbox', { name: 'Amount' }), '30')
    await pick(user, within(dialog).getByRole('combobox', { name: 'Category' }), SPLIT_VALUE)
    await fillLine(user, dialog, 1, '20', 'fun')
    await fillLine(user, dialog, 2, '10', 'groceries')
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))
    expect(await screen.findByText('Account Current is closed')).toBeTruthy()
    expect(within(dialog).queryByText('Saved, but without its split')).toBe(null)
    expect(m.callsTo('save_split')).toEqual([])
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
    expect(m.callsTo('add_transaction')).toHaveLength(2)
    expect(m.callsTo('save_split')).toHaveLength(1)
  })

  test('the "+ Transaction" sheet splits too, on the account picked', async () => {
    const m = mocks()
    const onClose = vi.fn()
    renderWithDb(<QuickAdd budgetId={BUDGET} today="2027-02-28" onClose={onClose} />, m)
    const user = userEvent.setup()
    const accountPicker = await screen.findByRole('combobox', { name: 'Account' })
    const dialog = screen.getByRole('dialog', { name: 'Add transaction' })
    await user.selectOptions(accountPicker, 'wallet')
    await user.type(within(dialog).getByRole('textbox', { name: 'Amount' }), '30')
    const category = within(dialog).getByRole('combobox', { name: 'Category' })
    expect(optionNames(await openPicker(user, category))[0]).toBe('Split…')
    await pick(user, category, SPLIT_VALUE)
    await fillLine(user, dialog, 1, '25', 'fun')
    await fillLine(user, dialog, 2, '5', 'groceries')
    // a line to another account, behind its button: the row's own account is not offered
    expect(within(line(dialog, 2)).queryByRole('combobox', { name: 'Line 2 transfer to' })).toBe(null)
    await user.click(within(line(dialog, 2)).getByRole('button', { name: 'Line 2: move it to another account' }))
    const transferTo = within(line(dialog, 2)).getByRole('combobox', { name: 'Line 2 transfer to' })
    expect(within(transferTo).getAllByRole('option')[0]!.textContent).toBe('No transfer')
    expect(within(transferTo).queryByRole('option', { name: 'Wallet' })).toBe(null)
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(m.callsTo('add_transaction')[0]!.args).toMatchObject({ p_account: 'wallet', p_amount: -3000, p_category: null })
    expect(m.callsTo('save_split')[0]!.args).toMatchObject({ p_txn: 'new-id' })
    expect(localStorage.getItem('every-euro:last-account:budget-a')).toBe('wallet')
  })
})

describe('splitting a saved row', () => {
  test('the edit form\'s picker opens the split sheet; a transfer side offers no split', async () => {
    const { m, user } = register()
    await user.click(await screen.findByRole('button', { name: /Edit Coffee/ }))
    const form = screen.getByRole('dialog', { name: 'Edit transaction' })
    await pick(user, within(form).getByRole('combobox', { name: 'Category' }), SPLIT_VALUE)
    const editor = await screen.findByRole('dialog', { name: 'Split' })
    expect(screen.queryByRole('dialog', { name: 'Edit transaction' })).toBe(null)
    expect((await within(editor).findByRole('textbox', { name: 'Line 1 amount' }) as HTMLInputElement).value).toBe('10.00')
    await fillLine(user, editor, 1, '6', 'fun')
    await fillLine(user, editor, 2, '4', 'groceries')
    await user.click(within(editor).getByRole('button', { name: 'Save split' }))
    await waitFor(() => expect(m.callsTo('save_split')).toHaveLength(1))
    expect(m.callsTo('save_split')[0]!.args).toEqual({
      p_txn: 'r2', p_amount: null, p_date: null, p_lines: [
        { amount: -600, category_id: 'fun', transfer_account_id: null, memo: null },
        { amount: -400, category_id: 'groceries', transfer_account_id: null, memo: null },
      ],
    })
    expect(m.callsTo('add_transaction')).toEqual([])

    await user.click(await screen.findByRole('button', { name: /Edit Transfer (to|from) Wallet on 2027-02-11/ }))
    const transfer = screen.getByRole('dialog', { name: 'Edit transaction' })
    expect(within(transfer).queryByRole('combobox', { name: 'Category' })).toBe(null)
    expect(within(transfer).queryByRole('button', { name: 'Split across categories' })).toBe(null)
  })

  test('on the phone a split row opens its form, which lists the lines and opens the split sheet', async () => {
    const { user } = register({}, 'wallet')
    expect((await screen.findByTestId('subtitle-s1')).textContent).toBe('Split (2)')
    await user.click(screen.getByRole('button', { name: /Edit Market/ }))
    const form = screen.getByRole('dialog', { name: 'Edit transaction' })
    expect(within(form).getByTestId('split-lines').textContent).toContain('Fun-€20.00')
    expect(within(form).getByTestId('split-lines').textContent).toContain('Groceries-€10.00')
    await user.click(within(form).getByRole('button', { name: 'Edit split' }))
    const editor = await screen.findByRole('dialog', { name: 'Split' })
    expect((await within(editor).findByRole('textbox', { name: 'Line 2 amount' }) as HTMLInputElement).value).toBe('10.00')
    expect(within(editor).getByRole('button', { name: 'Undo the split' })).toBeTruthy()
  })

  test('lines that do not load are said, not left loading', async () => {
    const m = mocks()
    m.tables.transaction_lines = { error: { code: '08006', message: 'connection failure' } }
    renderWithDb(<RegisterView budgetId={BUDGET} accountId="wallet" today="2027-02-28" onAccountClosed={vi.fn()} />, m)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /Edit Market/ }))
    await user.click(within(screen.getByRole('dialog', { name: 'Edit transaction' })).getByRole('button', { name: 'Edit split' }))
    const editor = await screen.findByRole('dialog', { name: 'Split' })
    expect((await within(editor).findByRole('alert')).textContent).toContain('The lines did not load')
  })
})

describe('a split\'s transfer line ends like a transfer', () => {
  // Wallet −30.00: Fun −10.00 and −20.00 to Current
  const withTransfer = [
    { id: 'l1', amount: -1000, category_id: 'fun', transfer_id: null, memo: null, sort_order: 0 },
    { id: 'l2', amount: -2000, category_id: null, transfer_id: 'x9', memo: null, sort_order: 1 },
  ]
  /** the sheet for the split, save_split answering `answer` */
  function editor(answer: unknown) {
    const m = mockDb({ save_split: { data: answer } }, {
      transaction_lines: { data: withTransfer },
      transactions: (args) => ({ data: args.transfer_id ? [{ transfer_id: 'x9', account_id: 'current' }] : [] }),
    })
    const onClose = vi.fn()
    renderWithDb(<SplitEditor budgetId={BUDGET} today="2027-02-28" accounts={[current, wallet]} categories={categories}
                              groups={groups} onClose={onClose}
                              row={{ id: 's2', date: '2027-02-10', amount: -3000, account_id: 'wallet', category_id: null, is_split: true }} />, m)
    return { m, onClose, user: userEvent.setup() }
  }

  test('dropping it: said before saving; afterwards, the bank\'s other side stays', async () => {
    const { m, onClose, user } = editor({ id: 's2', ended: [
      { partner_id: 'p9', account_id: 'current', account_name: 'Current', partner_deleted: false }] })
    const sheet = await screen.findByRole('dialog', { name: 'Split' })
    const transfer = await within(sheet).findByRole('combobox', { name: 'Line 2 transfer to' })
    expect(screen.queryByTestId('split-ending')).toBe(null)
    expect(within(sheet).getByText('This also undoes the transfer to Current. Its other side goes too, unless the bank sent it.'))
      .toBeTruthy()
    await user.selectOptions(transfer, '')
    expect(screen.getByTestId('split-ending').textContent)
      .toBe('Saving undoes the transfer to Current. Its other side goes too, unless the bank sent it.')
    await pick(user, within(sheet).getByRole('combobox', { name: 'Line 2 category' }), 'groceries')
    await user.click(within(sheet).getByRole('button', { name: 'Save split' }))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(m.callsTo('save_split')[0]!.args.p_lines).toEqual([
      { id: 'l1', amount: -1000, category_id: 'fun', transfer_account_id: null, memo: null },
      { id: 'l2', amount: -2000, category_id: 'groceries', transfer_account_id: null, memo: null },
    ])
    expect(await screen.findByText('Split saved; the Current row stays as a row of its own.')).toBeTruthy()
  })

  test('undoing the split: the other side only the transfer made was removed', async () => {
    const { m, user } = editor({ id: 's2', ended: [
      { partner_id: 'p9', account_id: 'current', account_name: 'Current', partner_deleted: true }] })
    const sheet = await screen.findByRole('dialog', { name: 'Split' })
    await within(sheet).findByRole('combobox', { name: 'Line 2 transfer to' })
    await user.click(within(sheet).getByRole('button', { name: 'Undo the split' }))
    expect(await screen.findByText('Split undone; the other side in Current was removed.')).toBeTruthy()
    expect(m.callsTo('save_split')[0]!.args.p_lines).toEqual([])
  })

  test('several lines to one account, and an inflow split: counted, by account, "from"', () => {
    const saved = [{ id: 'a', transfer_account_id: 'current' }, { id: 'b', transfer_account_id: 'current' },
      { id: 'c', transfer_account_id: 'wallet' }, { id: 'd', transfer_account_id: null }]
    // c stays with Wallet; a and b leave Current
    const names = endingTransfers(saved, [{ key: 'c', id: 'c', text: '1', categoryId: null, transferAccountId: 'wallet', memo: '' }],
      [current, wallet])
    expect(names).toEqual(['Current', 'Current'])
    expect(endingNote(names, 1, 'Saving undoes'))
      .toBe('Saving undoes the transfers from Current. Their other sides go too, unless the bank sent them.')
    const side = (account_id: string, account_name: string, partner_deleted: boolean) =>
      ({ partner_id: `p-${account_id}-${partner_deleted}`, account_id, account_name, partner_deleted })
    expect(endedNotice([side('current', 'Current', true), side('current', 'Current', true), side('wallet', 'Wallet', false),
      side('current', 'Current', false)], false))
      .toBe('Split saved; 2 other sides in Current were removed, the Wallet row stays as a row of its own and the Current row stays as a row of its own.')
    expect(endedNotice([], true)).toBe(null)
  })

  test('a database not migrated yet answers with the id: nothing is said', async () => {
    const { onClose, user } = editor('s2')
    const sheet = await screen.findByRole('dialog', { name: 'Split' })
    await within(sheet).findByRole('combobox', { name: 'Line 2 transfer to' })
    await user.click(within(sheet).getByRole('button', { name: 'Undo the split' }))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(screen.queryByText(/^Split undone/)).toBe(null)
  })
})

describe('the desktop table\'s category cell', () => {
  test('sets a category in place, keeping the rest of the row', async () => {
    setViewportWidth(1280)
    const { m, user } = register()
    const cell = await screen.findByRole('combobox', { name: 'Category for Coffee on 2027-02-12' })
    expect(cell.dataset.value).toBe('')
    expect(optionNames(await openPicker(user, cell))[0]).toBe('Split…')
    await pick(user, cell, 'fun')
    await waitFor(() => expect(m.callsTo('update_transaction')).toHaveLength(1))
    expect(m.callsTo('update_transaction')[0]!.args).toEqual({
      p_txn: 'r2', p_version: 1, p_account: 'current', p_date: '2027-02-12', p_amount: -1000, p_payee: 'Coffee',
      p_category: 'fun', p_memo: null, p_cleared: 'cleared', p_approved: true,
    })
    expect(screen.queryByRole('dialog')).toBe(null)
    // a transfer side's cell is text
    expect(within(screen.getByTestId('row-r3')).queryByRole('combobox')).toBe(null)
  })

  test('"Split…" opens the split sheet for the row', async () => {
    setViewportWidth(1280)
    const { m, user } = register()
    await pick(user, await screen.findByRole('combobox', { name: 'Category for SuperValu on 2027-02-14' }), SPLIT_VALUE)
    const editor = await screen.findByRole('dialog', { name: 'Split' })
    expect((await within(editor).findByRole('textbox', { name: 'Line 1 amount' }) as HTMLInputElement).value).toBe('45.50')
    expect(within(editor).getByRole('combobox', { name: 'Line 1 category' }).dataset.value).toBe('groceries')
    expect(m.callsTo('update_transaction')).toEqual([])
    expect(screen.getByTestId('row-r1').getAttribute('aria-selected')).toBe('true')
  })

  test('a split\'s cell says Split (n) with its lines in the tooltip, and opens the split sheet', async () => {
    setViewportWidth(1280)
    const { user } = register({}, 'wallet')
    const open = await screen.findByRole('button', { name: 'Edit the split of Market on 2027-02-10' })
    expect(open.textContent).toBe('Split (2)')
    expect(open.closest('td')!.getAttribute('title')).toBe('Fun €20.00, Groceries €10.00')
    await user.click(open)
    const editor = await screen.findByRole('dialog', { name: 'Split' })
    expect((await within(editor).findByRole('textbox', { name: 'Line 1 amount' }) as HTMLInputElement).value).toBe('20.00')
  })
})

describe('the combined register', () => {
  function combined() {
    const m = mocks()
    renderWithDb(<CombinedRegisterView budgetId={BUDGET} scope="all" today="2027-02-28" onScope={vi.fn()} />, m)
    return { m, user: userEvent.setup() }
  }

  test('on the phone a split row of any account opens its form and then the split sheet', async () => {
    const { m, user } = combined()
    expect((await screen.findByTestId('subtitle-s1')).textContent).toBe('Wallet · Split (2)')
    await user.click(screen.getByRole('button', { name: /Edit Market/ }))
    await user.click(within(screen.getByRole('dialog', { name: 'Edit transaction' })).getByRole('button', { name: 'Edit split' }))
    const editor = await screen.findByRole('dialog', { name: 'Split' })
    await user.click(await within(editor).findByRole('button', { name: 'Save split' }))
    await waitFor(() => expect(m.callsTo('save_split')).toHaveLength(1))
    expect(m.callsTo('save_split')[0]!.args).toMatchObject({ p_txn: 's1', p_lines: [
      { id: 'l1', amount: -2000, category_id: 'fun' }, { id: 'l2', amount: -1000, category_id: 'groceries' },
    ] })
  })

  test('the add sheet splits a new row as the single register\'s does', async () => {
    const { m, user } = combined()
    await user.click(await screen.findByRole('button', { name: 'Add' }))
    const dialog = screen.getByRole('dialog', { name: 'Add transaction' })
    await user.type(within(dialog).getByRole('textbox', { name: 'Amount' }), '30')
    await pick(user, within(dialog).getByRole('combobox', { name: 'Category' }), SPLIT_VALUE)
    await fillLine(user, dialog, 1, '20', 'fun')
    await fillLine(user, dialog, 2, '10', 'groceries')
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(m.callsTo('save_split')).toHaveLength(1))
    expect(m.callsTo('add_transaction')[0]!.args).toMatchObject({ p_account: 'current', p_amount: -3000, p_category: null })
  })

  test('on a desktop the category cell and a split\'s Split (n) open the split sheet, for any account', async () => {
    setViewportWidth(1280)
    const { m, user } = combined()
    await pick(user, await screen.findByRole('combobox', { name: 'Category for Coffee on 2027-02-12' }), SPLIT_VALUE)
    let editor = await screen.findByRole('dialog', { name: 'Split' })
    expect((await within(editor).findByRole('textbox', { name: 'Line 1 amount' }) as HTMLInputElement).value).toBe('10.00')
    await user.click(within(editor).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))

    await user.click(screen.getByRole('button', { name: 'Edit the split of Market on 2027-02-10' }))
    editor = await screen.findByRole('dialog', { name: 'Split' })
    expect((await within(editor).findByRole('textbox', { name: 'Line 1 amount' }) as HTMLInputElement).value).toBe('20.00')
    // the cell sets a category on a row of another account
    await user.click(within(editor).getByRole('button', { name: 'Close' }))
    await pick(user, screen.getByRole('combobox', { name: 'Category for SuperValu on 2027-02-14' }), 'fun')
    await waitFor(() => expect(m.callsTo('update_transaction')).toHaveLength(1))
    expect(m.callsTo('update_transaction')[0]!.args).toMatchObject({ p_txn: 'r1', p_account: 'current', p_category: 'fun' })
  })
})
