// The review list against a mocked client: one card per transaction whatever the number of
// reasons, the raw bank payee beside the clean one, the suggested category with its reason, and
// each one-tap action going to its writer: approve, set_category, set_payee (plus an exact
// add_payee_alias and apply_rules for "always rename rows like this"), transfer_candidates and
// link_transfer for an ambiguous transfer, dismiss_pending ("Remove") for any pending row,
// resolve_possible_duplicate for PTSB's possible duplicates, resolve_possible_match for a bank row
// that may be one the person entered (2026-10-26), resolve_held_row for a bank row held
// before its account opened, and dismissing an alert. M4: the
// rule made from a rename with a category and auto-approval, "Not a transfer" (clear_review_flag),
// "Apply rules" (apply_rules) and the rules health line (rules_health), "Undo transfer" (undo_transfer). An alert shows a title for
// its kind and the database's sentence, never the kind's code.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test, vi } from 'vitest'
import { ALERT_TITLES, splitAlert, type AlertKind, type ReviewItem } from '../api/review'
import type { RulesHealth } from '../api/rules'
import { BUDGET, categories, groups } from '../test/fixtureA'
import { mockDb, type Responder } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { pick } from '../test/picker'
import { ReviewView } from './ReviewView'

const item = (patch: Partial<ReviewItem>): ReviewItem => ({
  item: 'unapproved', transaction_id: 't1', line_id: null, ref_id: null, date: '2026-10-05', account_id: 'current',
  account_name: 'Current', payee_name: 'Tesco Stores', bank_payee_raw: 'VDP-TESCO STORES 3456', amount: -1250,
  amount_budget: -1250, detail: null, category_id: null, category_name: null, approved: false, version: 1, on_budget: true,
  transfer_id: null, rule: null, ...patch,
})

const items: ReviewItem[] = [
  item({}),
  item({ item: 'uncategorised' }),
  item({ transaction_id: 't2', payee_name: 'Netflix', bank_payee_raw: 'netflix.com', amount: -1199, amount_budget: -1199,
         category_id: 'fun', category_name: 'Fun', rule: 'rule "Netflix.com"' }),
  item({ transaction_id: 't3', payee_name: 'Out A', bank_payee_raw: 'Out A', amount: -4321, amount_budget: -4321 }),
  item({ item: 'needs_review', transaction_id: 't3', payee_name: 'Out A', bank_payee_raw: 'Out A', amount: -4321,
         amount_budget: -4321, detail: 'transfer_ambiguous' }),
  item({ item: 'held_row', transaction_id: null, ref_id: 'h1', payee_name: null, bank_payee_raw: 'Dated Ahead', amount: -900,
         amount_budget: null, detail: 'future_date', version: null, approved: null }),
  item({ item: 'alert', transaction_id: null, ref_id: 'a1', amount: null, amount_budget: null,
         detail: 'held_rows: 1 bank row waits outside the register of Budget A; see the review list.' }),
]

function setup(list: ReviewItem[] = items, rpc: Record<string, Responder> = {}, onRules?: () => void) {
  const m = mockDb(
    {
      approve: { data: 1 }, set_category: { data: null }, set_payee: { data: 'p1' }, add_payee_alias: { data: 'al1' },
      apply_rules: { data: 2 }, link_transfer: { data: 'x1' }, clear_review_flag: { data: 1 }, ...rpc,
      transfer_candidates: { data: [
        { id: 'c1', date: '2026-10-08', bank_date: '2026-10-08', account_id: 'b', account_name: 'Savings B', payee_name: 'In B',
          bank_payee_raw: 'In B', amount: 4321, amount_budget: 4321, memo: null },
        { id: 'c2', date: '2026-10-09', bank_date: '2026-10-09', account_id: 'c', account_name: 'Savings C', payee_name: 'In C',
          bank_payee_raw: 'In C', amount: 4321, amount_budget: 4321, memo: null },
      ] },
    },
    { v_review: { data: list }, categories: { data: categories }, category_groups: { data: groups }, 'update:alerts': { data: null } },
  )
  renderWithDb(<ReviewView budgetId={BUDGET} onRules={onRules} />, m)
  return { m, user: userEvent.setup() }
}
const card = async (name: string) => screen.findByRole('listitem', { name: new RegExp(`^${name} on`) })

describe('alert titles', () => {
  test('every kind public.alerts allows has a title; the code is split off the sentence', () => {
    const kinds: AlertKind[] = ['sync_failed', 'consent_expiring', 'needs_reconsent', 'unmapped_bank_account', 'review_pile',
      'pending_stale', 'held_rows', 'over_assigned', 'history_gap', 'possible_duplicate']
    expect(Object.keys(ALERT_TITLES).sort()).toEqual([...kinds].sort())
    expect(splitAlert('possible_duplicate: 1 bank row in Alice may repeat a row already imported; check them on the review list.'))
      .toEqual({ title: 'Possible duplicate', body: '1 bank row in Alice may repeat a row already imported; check them on the review list.' })
    expect(splitAlert('history_gap: PTSB: the bank no longer gives the rows from 1 Jan 2026 to 3 Apr 2026.'))
      .toEqual({ title: 'Gap in the bank history', body: 'PTSB: the bank no longer gives the rows from 1 Jan 2026 to 3 Apr 2026.' })
    // anything else stays whole
    expect(splitAlert('Note: something new')).toEqual({ title: null, body: 'Note: something new' })
    expect(splitAlert(null)).toEqual({ title: null, body: '' })
  })
})

describe('alerts that are fixed elsewhere', () => {
  test('a connection\'s alert opens Bank connections; a budget\'s has no such button', async () => {
    const alert = (ref: string, detail: string) => item({ item: 'alert', transaction_id: null, ref_id: ref, amount: null, amount_budget: null, detail })
    const m = mockDb({}, {
      v_review: { data: [
        alert('a1', 'needs_reconsent: Your bank connection to AIB needs to be renewed.'),
        alert('a2', 'over_assigned: Ready to Assign in Budget A is negative in Nov 2026; assign less in later months.'),
      ] },
      categories: { data: categories }, category_groups: { data: groups },
    })
    const onConnections = vi.fn()
    renderWithDb(<ReviewView budgetId={BUDGET} onConnections={onConnections} />, m)
    await screen.findByText('Bank access needs renewing')
    const buttons = screen.getAllByRole('button', { name: 'Open Bank connections' })
    expect(buttons).toHaveLength(1)
    await userEvent.setup().click(buttons[0]!)
    expect(onConnections).toHaveBeenCalledOnce()
  })
})

describe('ReviewView', () => {
  test('one card per transaction, with the bank payee, the suggestion and its reason; the query is filtered and limited', async () => {
    const { m } = setup()
    const tesco = await card('Tesco Stores')
    expect(screen.getAllByRole('listitem', { name: /^Tesco Stores on/ })).toHaveLength(1)
    expect(within(tesco).getByText(/bank: VDP-TESCO STORES 3456/)).toBeTruthy()
    const netflix = await card('Netflix')
    expect(within(netflix).getByRole('combobox', { name: 'Category for Netflix' }).dataset.value).toBe('fun')
    expect(within(netflix).getByText('Suggested: rule "Netflix.com"')).toBeTruthy()
    expect(screen.getByText(/Dated Ahead/)).toBeTruthy()
    expect(screen.getByText('5 Oct · Current · dated after today')).toBeTruthy()
    expect(m.callsTo('v_review')[0]!.args).toMatchObject({ budget_id: BUDGET })
  })

  test('approve and categorise are one tap each', async () => {
    const { m, user } = setup()
    await user.click(within(await card('Netflix')).getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(m.callsTo('approve')).toHaveLength(1))
    expect(m.callsTo('approve')[0]!.args).toEqual({ p_ids: ['t2'] })
    await pick(user, within(await card('Tesco Stores')).getByRole('combobox', { name: 'Category for Tesco Stores' }), 'groceries')
    await waitFor(() => expect(m.callsTo('set_category')).toHaveLength(1))
    expect(m.callsTo('set_category')[0]!.args).toEqual({ p_row: 't1', p_category: 'groceries' })
  })

  test('approving every categorised row at once leaves out the flagged ones', async () => {
    const categorised = (id: string, payee: string, patch: Partial<ReviewItem> = {}) =>
      item({ transaction_id: id, payee_name: payee, bank_payee_raw: payee, category_id: 'fun', category_name: 'Fun', ...patch })
    const { m, user } = setup([
      categorised('t2', 'Netflix'), categorised('t4', 'Cinema'), categorised('t5', 'Top-up'),
      categorised('t5', 'Top-up', { item: 'needs_review', detail: 'bank_reverted' }),
    ])
    expect(within(await card('Top-up')).getByText('The bank reverted this pending payment')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Approve all (2)' }))
    await waitFor(() => expect(m.callsTo('approve')).toHaveLength(1))
    expect(m.callsTo('approve')[0]!.args).toEqual({ p_ids: ['t2', 't4'] })
  })

  test('rename, as a rule for every row like this', async () => {
    const { m, user } = setup()
    await user.click(within(await card('Tesco Stores')).getByRole('button', { name: 'Rename' }))
    const sheet = screen.getByRole('dialog', { name: 'Rename payee' })
    const input = within(sheet).getByRole('textbox', { name: 'Payee name' })
    await user.clear(input)
    await user.type(input, 'Tesco')
    expect((within(sheet).getByRole('checkbox', { name: 'Always rename rows like this' }) as HTMLInputElement).checked).toBe(true)
    await user.click(within(sheet).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('apply_rules')).toHaveLength(1))
    expect(m.callsTo('set_payee')[0]!.args).toEqual({ p_txn: 't1', p_name: 'Tesco' })
    expect(m.callsTo('add_payee_alias')[0]!.args).toEqual({
      p_budget: BUDGET, p_pattern: 'VDP-TESCO STORES 3456', p_kind: 'exact', p_payee: 'Tesco', p_category: null, p_auto_approve: false,
    })
    expect(m.callsTo('apply_rules')[0]!.args).toEqual({ p_budget: BUDGET })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
  })

  test('rename this row only', async () => {
    const { m, user } = setup()
    await user.click(within(await card('Netflix')).getByRole('button', { name: 'Rename' }))
    const sheet = screen.getByRole('dialog', { name: 'Rename payee' })
    await user.click(within(sheet).getByRole('checkbox', { name: 'Always rename rows like this' }))
    await user.click(within(sheet).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('set_payee')).toHaveLength(1))
    expect(m.callsTo('add_payee_alias')).toHaveLength(0)
  })

  test('an ambiguous transfer: pick the partner from the candidates', async () => {
    const { m, user } = setup()
    const out = await card('Out A')
    expect(within(out).getByText(/more than one account has the other side/)).toBeTruthy()
    await user.click(within(out).getByRole('button', { name: 'Pick the transfer partner' }))
    const sheet = screen.getByRole('dialog', { name: 'Pick the transfer partner' })
    await user.click(await within(sheet).findByRole('button', { name: /Savings C/ }))
    await waitFor(() => expect(m.callsTo('link_transfer')).toHaveLength(1))
    expect(m.callsTo('transfer_candidates')[0]!.args).toEqual({ p_txn: 't3' })
    expect(m.callsTo('link_transfer')[0]!.args).toEqual({ p_a: 't3', p_b: 'c2' })
  })

  test('a stale pending row is removed on a second tap, with the version read', async () => {
    const { m, user } = setup([
      item({ item: 'pending_stale', transaction_id: 't6', payee_name: 'Hotel Hold', bank_payee_raw: 'HOTEL HOLD', amount: -10000,
             amount_budget: -10000, detail: 'not seen since 2026-10-12', version: 4, approved: false, pending: true }),
    ])
    m.rpc.dismiss_pending = { data: 1 }
    const hotel = await card('Hotel Hold')
    expect(within(hotel).getByText('Not seen by the bank since 12 Oct')).toBeTruthy()
    await user.click(within(hotel).getByRole('button', { name: 'Remove' }))
    expect(within(hotel).getByText(/If the bank books it later, it comes back as a new row\./)).toBeTruthy()
    expect(m.callsTo('dismiss_pending')).toEqual([])
    await user.click(within(hotel).getByRole('button', { name: 'Tap again to remove' }))
    await waitFor(() => expect(m.callsTo('dismiss_pending')).toHaveLength(1))
    expect(m.callsTo('dismiss_pending')[0]!.args).toEqual({ p_txn: 't6', p_version: 4 })
  })

  test('any pending row can be removed, stale or not; a booked row, a split line or a transfer side cannot', async () => {
    const { m, user } = setup([
      item({ transaction_id: 'p1', payee_name: 'Charger Hold', bank_payee_raw: 'EV CHARGE CO', pending: true, version: 2 }),
      item({ transaction_id: 'b1', payee_name: 'Booked Shop', bank_payee_raw: 'BOOKED SHOP', pending: false }),
      item({ transaction_id: 'x1', payee_name: 'To Savings', bank_payee_raw: 'TO SAVINGS', transfer_id: 'tr1', pending: true }),
    ], { dismiss_pending: { data: 1 } })
    expect(within(await card('Booked Shop')).queryByRole('button', { name: 'Remove' })).toBe(null)
    expect(within(await card('To Savings')).queryByRole('button', { name: 'Remove' })).toBe(null)
    const hold = await card('Charger Hold')
    await user.click(within(hold).getByRole('button', { name: 'Remove' }))
    await user.click(within(hold).getByRole('button', { name: 'Tap again to remove' }))
    await waitFor(() => expect(m.callsTo('dismiss_pending')).toHaveLength(1))
    expect(m.callsTo('dismiss_pending')[0]!.args).toEqual({ p_txn: 'p1', p_version: 2 })
    expect(await screen.findByText('Removed. If the bank books it later, it comes back as a new row.')).toBeTruthy()
  })

  test('a bank row that may be one the person entered: both side by side, Same payment or Separate payment, no Approve', async () => {
    const match = { id: 'mine', date: '2026-10-03', amount: -5000, payee_name: 'Corner Cafe', memo: 'birthday dinner', category_name: 'Fun' }
    const row = item({ transaction_id: 'bk', payee_name: 'Corner Cafe', bank_payee_raw: 'CORNER CAFE DUBLIN', amount: -5500,
                       amount_budget: -5500, version: 3, category_id: 'fun', category_name: 'Fun', match })
    const { m, user } = setup([row, { ...row, item: 'needs_review', detail: 'possible_match' }],
      { resolve_possible_match: { data: { id: 'mine', version: 5 } } })
    const cafe = await card('Corner Cafe')
    expect(within(cafe).getByText(/may be a payment you entered yourself/)).toBeTruthy()
    const compare = within(cafe).getByTestId('match-bk')
    expect(compare.textContent).toMatch(/You entered.*50\.00.*3 Oct.*The bank sent.*55\.00.*5 Oct.*Corner Cafe · Fun · birthday dinner · the bank’s is €5\.00 more/)
    // the question comes first: no Approve, category, rename or transfer link until it is answered
    expect(within(cafe).queryByRole('button', { name: 'Approve' })).toBe(null)
    expect(within(cafe).queryByRole('button', { name: 'Rename' })).toBe(null)
    expect(within(cafe).queryByRole('button', { name: 'Link a transfer' })).toBe(null)
    expect(screen.queryByRole('button', { name: /Approve all/ })).toBe(null)
    await user.click(within(cafe).getByRole('button', { name: 'Same payment' }))
    await waitFor(() => expect(m.callsTo('resolve_possible_match')).toHaveLength(1))
    expect(await screen.findByText('Joined with your entry; it keeps your category and memo.')).toBeTruthy()
    await user.click(within(await card('Corner Cafe')).getByRole('button', { name: 'Separate payment' }))
    await waitFor(() => expect(m.callsTo('resolve_possible_match')).toHaveLength(2))
    expect(m.callsTo('resolve_possible_match').map((c) => c.args)).toEqual([
      { p_txn: 'bk', p_same: true, p_version: 3 }, { p_txn: 'bk', p_same: false, p_version: 3 },
    ])
  })

  test('when the entered row is gone (or reconciled, or met another payment), only Separate payment is offered', async () => {
    const row = item({ item: 'needs_review', transaction_id: 'bk2', payee_name: 'Corner Cafe', detail: 'possible_match', match: null,
                       approved: true })
    setup([row])
    const cafe = await card('Corner Cafe')
    expect(within(cafe).getByText(/The row you entered is gone/)).toBeTruthy()
    expect((within(cafe).getByRole('button', { name: 'Same payment' }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(cafe).getByRole('button', { name: 'Separate payment' }) as HTMLButtonElement).disabled).toBe(false)
  })

  test('a database without the new columns: the list reads the old ones and a stale row can still be removed', async () => {
    let calls = 0
    const stale = item({ item: 'pending_stale', transaction_id: 't6', payee_name: 'Hotel Hold', detail: 'not seen since 2026-10-12' })
    const m = mockDb({}, {
      v_review: () => (calls++ === 0 ? { error: { code: '42703', message: 'column v_review.pending does not exist' } } : { data: [stale] }),
      categories: { data: categories }, category_groups: { data: groups },
    })
    renderWithDb(<ReviewView budgetId={BUDGET} />, m)
    const hotel = await card('Hotel Hold')
    expect(within(hotel).getByRole('button', { name: 'Remove' })).toBeTruthy()
    expect(m.callsTo('v_review')).toHaveLength(2)
  })

  test('a PTSB possible duplicate: the same payment, or a separate one', async () => {
    const dup = item({ item: 'needs_review', transaction_id: 't7', payee_name: 'Cafe Luna', bank_payee_raw: 'CAFE LUNA', amount: -450,
                       amount_budget: -450, detail: 'possible_duplicate', approved: true })
    const { m, user } = setup([dup])
    m.rpc.resolve_possible_duplicate = { data: { transaction_id: 't7' } }
    const cafe = await card('Cafe Luna')
    expect(within(cafe).getByText(/under a new reference \(PTSB\)/)).toBeTruthy()
    expect(within(cafe).queryByRole('button', { name: 'Approve' })).toBe(null)
    await user.click(within(cafe).getByRole('button', { name: 'Same payment' }))
    await waitFor(() => expect(m.callsTo('resolve_possible_duplicate')).toHaveLength(1))
    await user.click(within(await card('Cafe Luna')).getByRole('button', { name: 'Separate payment' }))
    await waitFor(() => expect(m.callsTo('resolve_possible_duplicate')).toHaveLength(2))
    expect(m.callsTo('resolve_possible_duplicate').map((c) => c.args)).toEqual([
      { p_txn: 't7', p_same: true }, { p_txn: 't7', p_same: false },
    ])
  })

  test('a row held before its account opened: already in the budget, or import as new; a refusal is said', async () => {
    const before = (ref: string, payee: string) => item({ item: 'held_row', transaction_id: null, ref_id: ref, payee_name: null,
      bank_payee_raw: payee, amount: -700, amount_budget: null, detail: 'before_opening', version: null, approved: null })
    const { m, user } = setup([before('h2', 'OLD SHOP'), before('h3', 'HARDWARE STORE'), items[5]!])
    m.rpc.resolve_held_row = ({ p_row, p_import }) => p_row === 'h3' && p_import
      ? { data: { row_id: p_row, dismissed: false, new: 1, matched: 0, duplicate: 0, held: 0 } }
      : p_import
        ? { error: { code: '22023', message: "this row is older than the account's starting balance of 2026-08-01, which already counts it" } }
        : { data: { row_id: p_row, dismissed: true, new: 0, matched: 0, duplicate: 0, held: 0 } }
    const shop = await screen.findByRole('listitem', { name: 'Held: OLD SHOP' })
    expect(within(shop).getByText('5 Oct · Current · before the account was opened')).toBeTruthy()
    // a row dated ahead imports by itself later: no buttons
    expect(within(screen.getByRole('listitem', { name: 'Held: Dated Ahead' })).queryByRole('button')).toBe(null)

    await user.click(within(shop).getByRole('button', { name: 'Import as new' }))
    expect(await screen.findByText(/older than the account's starting balance/)).toBeTruthy()
    await user.click(within(shop).getByRole('button', { name: 'Already in the budget' }))
    expect(await screen.findByText('Kept out of the register: already in the budget.')).toBeTruthy()
    await user.click(within(screen.getByRole('listitem', { name: 'Held: HARDWARE STORE' })).getByRole('button', { name: 'Import as new' }))
    expect(await screen.findByText('Imported as a new row; approve it above.')).toBeTruthy()
    expect(m.callsTo('resolve_held_row').map((c) => c.args)).toEqual([
      { p_row: 'h2', p_import: true }, { p_row: 'h2', p_import: false }, { p_row: 'h3', p_import: true },
    ])
  })

  test('an alert shows a title for its kind and the sentence; it is dismissed by resolving it', async () => {
    const { m, user } = setup()
    expect(await screen.findByText('Held bank rows', { selector: 'p' })).toBeTruthy()
    expect(screen.getByText('1 bank row waits outside the register of Budget A; see the review list.')).toBeTruthy()
    expect(screen.queryByText(/held_rows/)).toBe(null)
    await user.click(screen.getByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(m.callsTo('alerts', 'update')).toHaveLength(1))
    expect(m.callsTo('alerts', 'update')[0]!.args).toMatchObject({ id: 'a1', values: { resolved_at: expect.any(String) } })
  })

  test('rename with a rule that also sets the category and approves; the rows it changed are counted', async () => {
    const { m, user } = setup()
    await user.click(within(await card('Tesco Stores')).getByRole('button', { name: 'Rename' }))
    const sheet = screen.getByRole('dialog', { name: 'Rename payee' })
    const approveAll = within(sheet).getByRole('checkbox', { name: 'Approve them automatically' }) as HTMLInputElement
    expect(approveAll.disabled).toBe(true)
    await pick(user, within(sheet).getByRole('combobox', { name: 'Rule category' }), 'groceries')
    await user.click(approveAll)
    await user.click(within(sheet).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('apply_rules')).toHaveLength(1))
    expect(m.callsTo('add_payee_alias')[0]!.args).toEqual({
      p_budget: BUDGET, p_pattern: 'VDP-TESCO STORES 3456', p_kind: 'exact', p_payee: 'Tesco Stores', p_category: 'groceries',
      p_auto_approve: true,
    })
    expect(await screen.findByText('Rule saved; it changed 2 waiting rows.')).toBeTruthy()
  })

  test('the rule options start from the row\'s category, and an off-budget row gets no category', async () => {
    const { m, user } = setup()
    await user.click(within(await card('Netflix')).getByRole('button', { name: 'Rename' }))
    let sheet = screen.getByRole('dialog', { name: 'Rename payee' })
    expect(within(sheet).getByRole('combobox', { name: 'Rule category' }).dataset.value).toBe('fun')
    await user.click(within(sheet).getByRole('button', { name: 'Close' }))

    const offBudget = item({ transaction_id: 't9', payee_name: 'Broker', bank_payee_raw: 'BROKER FEE', on_budget: false })
    m.tables.v_review = { data: [offBudget] }
    await user.click(screen.getByRole('button', { name: 'Apply rules' }))  // reloads the list
    await user.click(within(await card('Broker')).getByRole('button', { name: 'Rename' }))
    sheet = screen.getByRole('dialog', { name: 'Rename payee' })
    expect(within(sheet).queryByRole('combobox', { name: 'Rule category' })).toBe(null)
    await user.click(within(sheet).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('add_payee_alias')).toHaveLength(1))
    expect(m.callsTo('add_payee_alias')[0]!.args).toMatchObject({ p_pattern: 'BROKER FEE', p_category: null, p_auto_approve: false })
  })

  test('an ambiguous transfer is "Not a transfer" in one tap, on the card or beside the candidates', async () => {
    const { m, user } = setup()
    await user.click(within(await card('Out A')).getByRole('button', { name: 'Not a transfer' }))
    await waitFor(() => expect(m.callsTo('clear_review_flag')).toHaveLength(1))
    expect(m.callsTo('clear_review_flag')[0]!.args).toEqual({ p_txn: 't3', p_flag: 'transfer_ambiguous' })

    await user.click(within(await card('Out A')).getByRole('button', { name: 'Pick the transfer partner' }))
    const sheet = screen.getByRole('dialog', { name: 'Pick the transfer partner' })
    const savingsB = await within(sheet).findByRole('button', { name: /Savings B/ })
    // each candidate: its account, amount, date and payee
    expect(savingsB.textContent).toBe('Savings B€43.218 Oct · In B')
    await user.click(within(sheet).getByRole('button', { name: 'Not a transfer' }))
    await waitFor(() => expect(m.callsTo('clear_review_flag')).toHaveLength(2))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
    expect(m.callsTo('link_transfer')).toHaveLength(0)
  })

  test('"Apply rules" re-runs the rules over the budget and says how many rows changed', async () => {
    const onRules = vi.fn()
    const { m, user } = setup(items, { apply_rules: { data: 3 } }, onRules)
    await user.click(await screen.findByRole('button', { name: 'Apply rules' }))
    await waitFor(() => expect(m.callsTo('apply_rules')).toHaveLength(1))
    expect(m.callsTo('apply_rules')[0]!.args).toEqual({ p_budget: BUDGET })
    expect(await screen.findByText('The rules changed 3 rows.')).toBeTruthy()
    // the list is read again afterwards
    await waitFor(() => expect(m.callsTo('v_review').length).toBeGreaterThanOrEqual(2))
    await user.click(screen.getByRole('button', { name: 'Rules' }))
    expect(onRules).toHaveBeenCalledOnce()
  })

  test('the rules health line: this month\'s auto-approvals, rows needing a person, payees without a category', async () => {
    const health: RulesHealth = {
      budget_id: BUDGET, month: '2026-10-01', auto_approved: 12, imported: 40, needs_human: 7, unapproved: 6, uncategorised: 5,
      needs_review: 1, pending_stale: 0,
      payees_without_default: [
        { payee_id: 'p1', name: 'Amazon', rows: 5, last_date: '2026-10-20' },
        { payee_id: 'p2', name: 'Centra', rows: 2, last_date: '2026-10-18' },
      ],
    }
    const { m } = setup(items, { rules_health: { data: health } })
    const line = (await screen.findByRole('heading', { name: 'Rules this month' })).closest('section')!
    expect(line.textContent).toContain('October 2026: 12 rows approved by rules, 40 imported · 7 rows need you')
    expect(within(line).getByText(/No category learned yet: Amazon \(5\), Centra \(2\)/)).toBeTruthy()
    expect(m.callsTo('rules_health')[0]!.args).toEqual({ p_budget: BUDGET })
  })

  test('any waiting row can be linked as a transfer by hand, also to an account in another currency', async () => {
    const { m, user } = setup(items, { fx_transfer_candidates: { data: [
      { id: 'u1', date: '2026-10-05', bank_date: '2026-10-05', account_id: 'usd', account_name: 'USD Pocket', currency: 'USD',
        payee_name: 'From EUR', bank_payee_raw: 'EXCHANGED FROM EUR', amount: 1350, amount_budget: 1250, memo: null },
    ] } })
    const tesco = await card('Tesco Stores')
    expect(within(tesco).queryByRole('button', { name: 'Not a transfer' })).toBe(null)
    await user.click(within(tesco).getByRole('button', { name: 'Link a transfer' }))
    const sheet = screen.getByRole('dialog', { name: 'Pick the transfer partner' })
    expect(await within(sheet).findByRole('heading', { name: 'In another currency' })).toBeTruthy()
    const usd = within(sheet).getByRole('button', { name: /USD Pocket/ })
    expect(usd.textContent).toMatch(/^USD Pocket.*13\.50.*5 Oct · From EUR · bank: EXCHANGED FROM EUR$/)
    expect(within(sheet).queryByRole('button', { name: 'Not a transfer' })).toBe(null)
    await user.click(usd)
    await waitFor(() => expect(m.callsTo('link_transfer')).toHaveLength(1))
    expect(m.callsTo('fx_transfer_candidates')[0]!.args).toEqual({ p_txn: 't1' })
    expect(m.callsTo('link_transfer')[0]!.args).toEqual({ p_a: 't1', p_b: 'u1' })
  })

  test('a transfer side\'s card undoes its transfer on a second tap (undo_transfer); other cards have no such button', async () => {
    const side = item({ transaction_id: 'x1', payee_name: 'To Revolut', bank_payee_raw: 'TO REVOLUT', transfer_id: 'tr1', version: 7 })
    const { m, user } = setup([side, item({})], {
      undo_transfer: { data: { version: 8, date: '2026-10-05', partner_id: 'x2', partner_deleted: true } },
    })
    const card1 = await card('To Revolut')
    expect(within(await card('Tesco Stores')).queryByRole('button', { name: 'Undo transfer' })).toBe(null)
    expect(within(card1).queryByRole('button', { name: 'Link a transfer' })).toBe(null)
    await user.click(within(card1).getByRole('button', { name: 'Undo transfer' }))
    expect(within(card1).getByText(/The row stays and needs a category\. Its other side goes too, unless the bank sent it\./)).toBeTruthy()
    expect(m.callsTo('undo_transfer')).toEqual([])
    await user.click(within(card1).getByRole('button', { name: 'Tap again to undo' }))
    await waitFor(() => expect(m.callsTo('undo_transfer')).toHaveLength(1))
    expect(m.callsTo('undo_transfer')[0]!.args).toEqual({ p_txn: 'x1', p_version: 7 })
    expect(await screen.findByText('Transfer undone; its other side was removed.')).toBeTruthy()
  })
})
