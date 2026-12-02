// The Export screen: choose, "Make CSV" (read page by page, counted), then save (a download, or the
// share sheet on a touch screen) or copy a small file; a change of choice starts again. Also where
// Export sits in the shell.
import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { ExportRow } from '../api/export'
import type { AccountBalance } from '../api/types'
import { sectionOf } from '../pages/AppShell'
import { categories, groups } from '../test/fixtureA'
import { mockDb } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { ExportPage } from './ExportPage'
import { saveCsv } from './save'

const acct = (account_id: string, account_name: string, currency = 'EUR'): AccountBalance => ({
  account_id, account_name, on_budget: true, currency, closed: false, balance_native: 0, balance_budget: 0, cleared_balance: 0,
  working_balance: 0,
})
const txn = (id: string, date: string, amount: number): ExportRow => ({
  id, date, account_id: 'current', account_name: 'Current', account_currency: 'EUR', payee_name: 'Tesco', category_id: 'groceries',
  category_name: 'Groceries', transfer_id: null, transfer_account_name: null, amount, amount_budget: amount, memo: null,
  cleared: 'cleared', is_split: false, lines: null,
})

let clicked: HTMLAnchorElement[] = []
beforeEach(() => {
  clicked = []
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { clicked.push(this) })
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:export') })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() })
})
afterEach(() => {
  vi.restoreAllMocks()
  // @ts-expect-error jsdom has none of its own
  delete navigator.share
  // @ts-expect-error jsdom has none of its own
  delete navigator.canShare
})

function renderExport(rows: ExportRow[] = [txn('t1', '2026-10-04', -1240), txn('t2', '2026-10-05', 5000)]) {
  const m = mockDb(
    {
      account_balances: { data: [acct('current', 'Current'), acct('savings', 'Savings')] },
      category_months: (args) => ({ data: [{ category_id: 'groceries', month: args.p_from, carry_in: 0, assigned: 30000, activity: -1240, available: 28760 }] }),
    },
    {
      budgets: { data: [{ id: 'bW', name: 'Alice', currency: 'EUR', is_staging: false }] },
      categories: { data: categories }, category_groups: { data: groups }, targets: { data: [] },
      v_transactions: (args) => {
        const [a, b] = args.range as [number, number]
        return { data: rows.slice(a, b + 1) }
      },
    },
  )
  renderWithDb(<ExportPage budgetId="bW" today="2026-10-23" />, m)
  return m
}

const fileCard = () => screen.getByRole('region', { name: 'File' })

describe('exporting transactions', () => {
  test('this month by default: make, then download under its name', async () => {
    const m = renderExport()
    const user = userEvent.setup()
    expect(await screen.findByText('every-euro-alice-transactions-2026-10-01-to-2026-10-31.csv')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Make CSV' }))
    expect((await screen.findByTestId('file-rows')).textContent).toMatch(/^2 rows · \d+ bytes$/)
    expect(m.callsTo('v_transactions')[0]!.args).toMatchObject({
      budget_id: 'bW', 'date.gte': '2026-10-01', 'date.lte': '2026-10-31', range: [0, 999],
    })
    // the first rows, as the file has them
    expect(within(screen.getByTestId('preview')).getAllByText('Tesco')).toHaveLength(2)
    await user.click(within(fileCard()).getByRole('button', { name: 'Download CSV' }))
    expect(clicked).toHaveLength(1)
    expect(clicked[0]!.download).toBe('every-euro-alice-transactions-2026-10-01-to-2026-10-31.csv')
    const blob = (URL.createObjectURL as unknown as { mock: { calls: [Blob][] } }).mock.calls[0]![0]
    const bytes = new Uint8Array(await blob.arrayBuffer())
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    const text = new TextDecoder().decode(bytes.slice(3))
    expect(text.startsWith('"Account","Flag","Date","Payee"')).toBe(true)
    expect(text).toContain('"Current","","04/10/2026","Tesco","Everyday: Groceries","Everyday","Groceries","","€12.40","€0.00","Cleared"')
    expect(await screen.findByText('Downloaded 2 rows.')).toBeTruthy()
  })

  test('a small file can be copied, without the byte-order mark', async () => {
    renderExport()
    // user-event puts a clipboard of its own on the navigator
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Make CSV' }))
    await user.click(await screen.findByRole('button', { name: 'Copy as CSV' }))
    const copied = await navigator.clipboard.readText()
    expect(copied.startsWith('"Account","Flag","Date"')).toBe(true)
    expect(copied.split('\r\n').filter(Boolean)).toHaveLength(3)
    expect(await screen.findByText('Copied 2 rows as CSV.')).toBeTruthy()
  })

  test('other dates, accounts and no uncleared rows go into the read; a change after making starts again', async () => {
    const m = renderExport()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'All dates' }))
    expect(screen.getByText('every-euro-alice-transactions-all-2026-10-23.csv')).toBeTruthy()
    await user.click(await screen.findByRole('checkbox', { name: 'Savings' }))
    await user.click(screen.getByRole('switch', { name: 'Include uncleared rows' }))
    expect(within(fileCard()).getByText('1 of 2 accounts')).toBeTruthy()
    expect(within(fileCard()).getByText('Left out')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Make CSV' }))
    await screen.findByTestId('file-rows')
    const args = m.callsTo('v_transactions')[0]!.args
    expect(args).toMatchObject({ budget_id: 'bW', account_id: ['current'], 'cleared.neq': 'uncleared' })
    expect(args).not.toHaveProperty('date.gte')
    await user.click(screen.getByRole('button', { name: 'Last month' }))
    expect(screen.queryByTestId('file-rows')).toBe(null)
    expect(screen.getByRole('button', { name: 'Make CSV' })).toBeTruthy()
  })

  test('with no account ticked there is nothing to make', async () => {
    renderExport()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('checkbox', { name: /^All accounts/ }))
    expect((screen.getByRole('button', { name: 'Make CSV' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText('Choose at least one account.')).toBeTruthy()
    await user.click(screen.getByRole('checkbox', { name: 'Current' }))
    expect((screen.getByRole('button', { name: 'Make CSV' }) as HTMLButtonElement).disabled).toBe(false)
  })

  test('no rows: says so instead of offering an empty file', async () => {
    renderExport([])
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Make CSV' }))
    expect(await screen.findByText(/Nothing to export for these choices/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Download CSV' })).toBe(null)
  })

  test('a failed read says why and offers to try again', async () => {
    const m = renderExport()
    m.tables.v_transactions = { error: { message: 'canceling statement due to statement timeout', code: '57014' } }
    // messageOf starts it with a capital
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Make CSV' }))
    expect(await screen.findByText('Canceling statement due to statement timeout')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })
})

describe('exporting the budget and the categories', () => {
  test('the budget: one category_months() call per month of the range', async () => {
    const m = renderExport()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Budget' }))
    await user.click(screen.getByRole('button', { name: 'Last month' }))
    expect(screen.getByText('every-euro-alice-budget-2026-09.csv')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '12 months' }))
    expect(screen.getByText('every-euro-alice-budget-2025-11-to-2026-10.csv')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Make CSV' }))
    expect(await screen.findByTestId('file-rows')).toHaveProperty('textContent', expect.stringContaining('12 rows'))
    expect(m.callsTo('category_months')).toHaveLength(12)
    expect(m.callsTo('category_months')[0]!.args).toEqual({ p_budget: 'bW', p_from: '2025-11-01', p_to: '2025-11-01' })
  })

  test('the categories, with their targets', async () => {
    const m = renderExport()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Categories' }))
    expect(await screen.findByText('4 categories in 2 groups')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Make CSV' }))
    expect(await screen.findByTestId('file-rows')).toHaveProperty('textContent', expect.stringContaining('4 rows'))
    expect(m.callsTo('targets')).toHaveLength(1)
  })
})

describe('saving on a touch screen', () => {
  test('the share sheet gets the file; a cancelled share is nothing, a refused one downloads', async () => {
    const share = vi.fn(async (_data: ShareData) => undefined)
    Object.assign(navigator, { share, canShare: () => true })
    expect(await saveCsv('"A"\r\n', 'x.csv', true)).toBe('shared')
    const file = share.mock.calls[0]![0].files![0]!
    expect(file.name).toBe('x.csv')
    expect(file.type).toBe('text/csv')
    expect(clicked).toHaveLength(0)
    share.mockRejectedValueOnce(Object.assign(new Error('cancelled'), { name: 'AbortError' }))
    expect(await saveCsv('"A"\r\n', 'x.csv', true)).toBe('cancelled')
    share.mockRejectedValueOnce(Object.assign(new Error('no gesture'), { name: 'NotAllowedError' }))
    expect(await saveCsv('"A"\r\n', 'x.csv', true)).toBe('downloaded')
    expect(clicked).toHaveLength(1)
  })
})

describe('in the shell', () => {
  test('Export is under More', () => {
    expect(sectionOf('/b/x/export')).toBe('more')
  })
})
