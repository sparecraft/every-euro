// Splits on the review list, against a mocked client. v_review gives a split parent no category
// and each uncategorised line an item of its own (line_id), and does not say which rows are
// splits; the list reads the register rows of the cards that could be (filtered, limited) and:
// offers "Split…" and a Split button on a plain row's card (the register's split sheet, then
// save_split); shows a split's lines with "Edit split" instead of a category picker; puts a split
// whose every line has a category in Ready to approve (and in Approve all), one with a line
// waiting in Needs a category beside that line's own card. The desktop's right pane does the same.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { ReviewItem } from '../api/review'
import type { AccountBalance, RegisterRow } from '../api/types'
import { SPLIT_VALUE } from '../register/pickers'
import { BUDGET, categories, groups } from '../test/fixtureA'
import { mockDb, type Responder } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { openPicker, optionNames, pick } from '../test/picker'
import { resetViewport, setViewportWidth } from '../test/viewport'
import { ReviewView } from './ReviewView'

afterEach(() => resetViewport())

const current: AccountBalance = {
  account_id: 'current', account_name: 'Current', on_budget: true, currency: 'EUR', closed: false,
  balance_native: 307450, balance_budget: 307450, cleared_balance: 307450, working_balance: 307450,
}

const item = (patch: Partial<ReviewItem>): ReviewItem => ({
  item: 'unapproved', transaction_id: 't1', line_id: null, ref_id: null, date: '2026-10-05', account_id: 'current',
  account_name: 'Current', payee_name: 'Tesco Stores', bank_payee_raw: 'VDP-TESCO STORES 3456', amount: -1250,
  amount_budget: -1250, detail: null, category_id: null, category_name: null, approved: false, version: 1, on_budget: true,
  transfer_id: null, rule: null, ...patch,
})

const splitRow = (id: string, payee: string, lines: [string, string | null, string | null, number][]): RegisterRow => ({
  id, date: '2026-10-04', account_id: 'current', account_name: 'Current', on_budget: true, account_currency: 'EUR', payee_id: 'p',
  payee_name: payee, category_id: null, category_name: null, role: 'activity', transfer_id: null, transfer_account_id: null,
  transfer_account_name: null, amount: lines.reduce((s, l) => s + l[3], 0), amount_budget: lines.reduce((s, l) => s + l[3], 0),
  memo: null, cleared: 'cleared', approved: false, kind: 'normal', is_split: true, version: 3,
  lines: lines.map(([lineId, category_id, category_name, amount]) => ({
    id: lineId, amount, amount_budget: amount, category_id, category_name, transfer_id: null, transfer_account_name: null, memo: null,
  })),
})
// Dunnes: every line categorised; Market: one line waiting
const dunnes = splitRow('t5', 'Dunnes Stores', [['l1', 'groceries', 'Groceries', -5420], ['l2', 'fun', 'Fun', -1800]])
const market = splitRow('t6', 'Market', [['l8', 'groceries', 'Groceries', -2000], ['l9', null, null, -1000]])

const list: ReviewItem[] = [
  // a plain row waiting for a category
  item({}),
  item({ item: 'uncategorised' }),
  // a plain categorised row
  item({ transaction_id: 't2', payee_name: 'Netflix', bank_payee_raw: 'netflix.com', amount: -1199, amount_budget: -1199,
         category_id: 'fun', category_name: 'Fun' }),
  // Dunnes: only its own unapproved item, with no category
  item({ transaction_id: 't5', payee_name: 'Dunnes Stores', bank_payee_raw: 'DUNNES', amount: -7220, amount_budget: -7220,
         date: '2026-10-04' }),
  // Market: unapproved, and its uncategorised line
  item({ transaction_id: 't6', payee_name: 'Market', bank_payee_raw: 'MARKET', amount: -3000, amount_budget: -3000, date: '2026-10-04' }),
  item({ item: 'uncategorised', transaction_id: 't6', line_id: 'l9', payee_name: 'Market', bank_payee_raw: 'MARKET', amount: -1000,
         amount_budget: -1000, date: '2026-10-04' }),
  // a transfer side and an off-budget row: no split
  item({ transaction_id: 't7', payee_name: 'Top-up', bank_payee_raw: 'TOPUP', transfer_id: 'x1', amount: -5000, amount_budget: -5000 }),
]

function setup(rpc: Record<string, Responder> = {}) {
  const m = mockDb(
    { approve: { data: 2 }, set_category: { data: null }, save_split: { data: 't1' }, account_balances: { data: [current] },
      rules_health: { data: null }, ...rpc },
    {
      v_review: { data: list }, categories: { data: categories }, category_groups: { data: groups },
      v_transactions: (args) => ({ data: [dunnes, market].filter((r) => (args.id as string[]).includes(r.id)) }),
      transaction_lines: (args) => ({ data: (args.transaction_id === 't5' ? dunnes : args.transaction_id === 't6' ? market : null)
        ?.lines?.map((l, i) => ({ id: l.id, amount: l.amount, category_id: l.category_id, transfer_id: null, memo: null, sort_order: i })) ?? [] }),
    },
  )
  renderWithDb(<ReviewView budgetId={BUDGET} />, m)
  return { m, user: userEvent.setup() }
}
const section = (name: string) => screen.getByRole('region', { name })
const card = (where: HTMLElement, name: string) => within(where).getAllByRole('listitem', { name: new RegExp(`^${name} on`) })

describe('splits on the review list (phone)', () => {
  test('the sheet takes today when it opens: opened after midnight, its latest date is the new day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-10-22T22:30:00Z')) // 23:30 on the 22nd in Dublin
      const { user } = setup()
      const tesco = card(await screen.findByRole('region', { name: 'Needs a category' }), 'Tesco Stores')[0]!
      vi.setSystemTime(new Date('2026-10-22T23:30:00Z')) // 00:30 on the 23rd
      await user.click(within(tesco).getByRole('button', { name: 'Split Tesco Stores' }))
      const editor = await screen.findByRole('dialog', { name: 'Split' })
      expect((await within(editor).findByLabelText('Split date')).getAttribute('max')).toBe('2026-10-23')
    } finally {
      vi.useRealTimers()
    }
  })

  test('which rows are splits is read for the cards that could be, filtered and limited', async () => {
    const { m } = setup()
    await screen.findByRole('region', { name: 'Ready to approve' })
    await waitFor(() => expect(m.callsTo('v_transactions')).toHaveLength(1))
    // t1 has an uncategorised item of its own (a plain row), t2 a category, t7 is a transfer: not asked about
    expect(m.callsTo('v_transactions')[0]!.args).toEqual({ budget_id: BUDGET, id: ['t5', 't6'], is_split: true, limit: 2 })
  })

  test('a plain row\'s card: "Split…" in its picker and a Split button open the split sheet; saving sends save_split', async () => {
    const { m, user } = setup()
    const tesco = card(await screen.findByRole('region', { name: 'Needs a category' }), 'Tesco Stores')[0]!
    const picker = within(tesco).getByRole('combobox', { name: 'Category for Tesco Stores' })
    expect(optionNames(await openPicker(user, picker))[0]).toBe('Split…')
    await pick(user, picker, SPLIT_VALUE)
    let editor = await screen.findByRole('dialog', { name: 'Split' })
    expect(m.callsTo('set_category')).toEqual([])
    await user.click(within(editor).getByRole('button', { name: 'Close' }))

    await user.click(within(tesco).getByRole('button', { name: 'Split Tesco Stores' }))
    editor = await screen.findByRole('dialog', { name: 'Split' })
    const one = await within(editor).findByRole('textbox', { name: 'Line 1 amount' }) as HTMLInputElement
    expect(one.value).toBe('12.50')
    await user.clear(one)
    await user.type(one, '10')
    await pick(user, within(editor).getByRole('combobox', { name: 'Line 1 category' }), 'groceries')
    await user.type(within(editor).getByRole('textbox', { name: 'Line 2 amount' }), '2.50')
    await pick(user, within(editor).getByRole('combobox', { name: 'Line 2 category' }), 'fun')
    await user.click(within(editor).getByRole('button', { name: 'Save split' }))
    await waitFor(() => expect(m.callsTo('save_split')).toHaveLength(1))
    expect(m.callsTo('save_split')[0]!.args).toEqual({
      p_txn: 't1', p_amount: null, p_date: null, p_lines: [
        { amount: -1000, category_id: 'groceries', transfer_account_id: null, memo: null },
        { amount: -250, category_id: 'fun', transfer_account_id: null, memo: null },
      ],
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
    // the list is read again
    await waitFor(() => expect(m.callsTo('v_review').length).toBeGreaterThanOrEqual(2))
  })

  test('a split whose lines all have a category is ready to approve, shows its lines, and is in Approve all', async () => {
    const { m, user } = setup()
    const ready = await screen.findByRole('region', { name: 'Ready to approve' })
    const [d] = await waitFor(() => card(ready, 'Dunnes Stores'))
    expect(within(d!).queryByRole('combobox')).toBe(null)
    expect(within(d!).getByTestId('split-t5').textContent).toContain('Split into 2 lines')
    expect(within(d!).getByTestId('split-t5').textContent).toContain('Groceries-€54.20')
    expect(within(d!).queryByRole('button', { name: 'Link a transfer' })).toBe(null)
    expect(card(section('Needs a category'), 'Tesco Stores')).toHaveLength(1)
    expect(within(section('Needs a category')).queryByRole('listitem', { name: /^Dunnes Stores/ })).toBe(null)

    await user.click(within(ready).getByRole('button', { name: /Approve all/ }))
    await waitFor(() => expect(m.callsTo('approve')).toHaveLength(1))
    expect(m.callsTo('approve')[0]!.args).toEqual({ p_ids: ['t2', 't5'] })

    await user.click(within(d!).getByRole('button', { name: 'Edit split' }))
    const editor = await screen.findByRole('dialog', { name: 'Split' })
    expect((await within(editor).findByRole('textbox', { name: 'Line 1 amount' }) as HTMLInputElement).value).toBe('54.20')
    expect(within(editor).getByRole('button', { name: 'Undo the split' })).toBeTruthy()
  })

  test('a split with a line waiting is in Needs a category beside the line\'s own card, which opens the whole split', async () => {
    const { m, user } = setup()
    const needs = await screen.findByRole('region', { name: 'Needs a category' })
    const cards = await waitFor(() => {
      const c = card(needs, 'Market')
      expect(c).toHaveLength(2)
      return c
    })
    const [parent, lineCard] = cards
    expect(within(parent!).getByTestId('split-t6').textContent).toContain('Uncategorised-€10.00')
    expect(lineCard!.textContent).toContain('One line of a split of €30.00')
    // the line's picker sets the line; it offers no "Split…" of its own
    const picker = within(lineCard!).getByRole('combobox', { name: 'Category for Market' })
    expect(within(picker).queryByRole('option', { name: 'Split…' })).toBe(null)
    await pick(user, picker, 'fun')
    await waitFor(() => expect(m.callsTo('set_category')).toHaveLength(1))
    expect(m.callsTo('set_category')[0]!.args).toEqual({ p_row: 'l9', p_category: 'fun' })

    await user.click(within(lineCard!).getByRole('button', { name: 'Edit the split of Market' }))
    const editor = await screen.findByRole('dialog', { name: 'Split' })
    expect((await within(editor).findByRole('textbox', { name: 'Line 2 amount' }) as HTMLInputElement).value).toBe('10.00')
    expect(within(editor).getByTestId('left-to-split').textContent).toBe('€0.00')
  })

  test('a transfer side has no split', async () => {
    setup()
    const [topUp] = await waitFor(() => card(screen.getByRole('region', { name: 'Ready to approve' }), 'Top-up'))
    expect(within(topUp!).queryByRole('button', { name: /Split/ })).toBe(null)
  })
})

describe('splits on the review list (desktop)', () => {
  test('the right pane has the Split button; a split shows its lines and Split (n) in the list', async () => {
    setViewportWidth(1280)
    const { m, user } = setup()
    const rows = await screen.findByRole('group', { name: 'Rows to review' })
    await user.click(within(rows).getByRole('button', { name: /^Tesco Stores/ }))
    const pane = screen.getByRole('complementary', { name: 'Selected row' })
    await user.click(within(pane).getByRole('button', { name: 'Split Tesco Stores' }))
    expect(await screen.findByRole('dialog', { name: 'Split' })).toBeTruthy()
    await user.click(within(screen.getByRole('dialog', { name: 'Split' })).getByRole('button', { name: 'Close' }))

    const dunnes = await within(rows).findByRole('button', { name: /^Dunnes Stores.*Split \(2\)/ })
    await user.click(dunnes)
    expect(within(pane).getByTestId('split-t5').textContent).toContain('Fun-€18.00')
    await user.click(within(pane).getByRole('button', { name: 'Edit split' }))
    const editor = await screen.findByRole('dialog', { name: 'Split' })
    await user.click(await within(editor).findByRole('button', { name: 'Save split' }))
    await waitFor(() => expect(m.callsTo('save_split')).toHaveLength(1))
    expect(m.callsTo('save_split')[0]!.args).toMatchObject({ p_txn: 't5', p_lines: [{ id: 'l1' }, { id: 'l2' }] })
  })
})
