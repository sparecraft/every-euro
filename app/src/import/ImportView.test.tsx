// The import screen against a mocked client: the picked file is parsed on the phone, a dry run
// (p_commit false) previews new, already-here and held rows, and the commit sends the same
// batch id and rows with p_commit true. Wrong currency, unknown files and files over 2 MB stop
// before anything is sent.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import revolutCsv from '../../../tests/fixtures/csv/revolut.csv?raw'
import type { ImportResult } from '../api/imports'
import type { AccountBalance } from '../api/types'
import { BUDGET } from '../test/fixtureA'
import { mockDb } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { resetViewport, setViewportWidth } from '../test/viewport'
import { ImportView } from './ImportView'
import { MAX_FILE_BYTES } from './index'

const current: AccountBalance = {
  account_id: 'current', account_name: 'Revolut', on_budget: true, currency: 'EUR', closed: false,
  balance_native: 0, balance_budget: 0, cleared_balance: 0, working_balance: 0,
}

const result = (patch: Partial<ImportResult>): ImportResult => ({
  batch_id: 'b', committed: false, rows: 8, new: 5, pending: 1, duplicate: 1, matched: 1, reverted: 1, skipped: 0, held: 1,
  transfers: 1, ambiguous: 0, auto_approved: 2,
  held_rows: [{ line: 9, date: '2026-10-08', amount: -5000, payee_raw: 'To Savings Pot', status: 'booked', reason: 'future_date' }],
  ...patch,
})

function setup(account: AccountBalance = current) {
  const m = mockDb({
    account_balances: { data: [account] },
    import_rows: (args) => ({ data: result({ committed: args.p_commit as boolean, batch_id: args.p_batch as string }) }),
  })
  const onReview = vi.fn()
  renderWithDb(<ImportView budgetId={BUDGET} accountId="current" today="2026-10-07" onDone={vi.fn()} onReview={onReview} />, m)
  return { m, onReview, user: userEvent.setup() }
}

const csvFile = (text: string, name = 'revolut.csv') => new File([text], name, { type: 'text/csv' })

afterEach(() => resetViewport())

describe('ImportView', () => {
  test('on a desktop the file\'s rows mark the held ones, those already here and the pending ones', async () => {
    setViewportWidth(1280)
    const m = mockDb({
      account_balances: { data: [current] },
      import_rows: (args) => ({ data: result({ batch_id: args.p_batch as string, duplicate: 2, matched: 0, duplicate_lines: [2, 3] }) }),
    })
    renderWithDb(<ImportView budgetId={BUDGET} accountId="current" today="2026-10-07" onDone={vi.fn()} onReview={vi.fn()} />, m)
    await userEvent.setup().upload(await screen.findByLabelText('Statement file'), csvFile(revolutCsv))
    const preview = await screen.findByLabelText('Import preview')
    expect(within(preview).getByTestId('count-duplicate').textContent).toBe('2')
    const table = within(preview).getByRole('table')
    const marked = (text: string) => within(table).getAllByText(text).map((b) => b.closest('tr')!.textContent)
    expect(marked('already here')).toEqual([
      expect.stringContaining('Synthetic Coffee Co'), expect.stringContaining('Synthetic Coffee Co'),
    ])
    expect(marked('held')).toEqual([expect.stringContaining('To Savings Pot')])
    expect(marked('pending')).toEqual([expect.stringContaining('Invented Cinema')])
    expect(preview.className).toContain('grid')
  })

  test('rows close to ones entered by hand are said to be asked on the review list', async () => {
    const m = mockDb({
      account_balances: { data: [current] },
      import_rows: (args) => ({ data: result({ batch_id: args.p_batch as string, possible_match: 2 }) }),
    })
    renderWithDb(<ImportView budgetId={BUDGET} accountId="current" today="2026-10-07" onDone={vi.fn()} onReview={vi.fn()} />, m)
    await userEvent.setup().upload(await screen.findByLabelText('Statement file'), csvFile(revolutCsv))
    expect(await screen.findByText('2 rows close to one you entered by hand: the review list asks if they are the same payment'))
      .toBeTruthy()
  })

  test('on a desktop narrower than 1280 px the rows go under the file, at full width', async () => {
    setViewportWidth(1100)
    const { user } = setup()
    await user.upload(await screen.findByLabelText('Statement file'), csvFile(revolutCsv))
    const preview = await screen.findByLabelText('Import preview')
    expect(within(preview).getByRole('table')).toBeTruthy()
    expect(preview.className).not.toContain('grid')
  })

  test('previews with a dry run, then commits the same batch', async () => {
    const { m, user, onReview } = setup()
    await user.upload(await screen.findByLabelText('Statement file'), csvFile(revolutCsv))
    await waitFor(() => expect(m.callsTo('import_rows')).toHaveLength(1))
    const dry = m.callsTo('import_rows')[0]!.args as { p_batch: string; p_commit: boolean; p_rows: Record<string, unknown> }
    expect(dry.p_commit).toBe(false)
    expect(dry.p_batch).toMatch(/^[0-9a-f-]{36}$/)
    expect(dry.p_rows).toMatchObject({ account_id: 'current', file_name: 'revolut.csv', today: '2026-10-07', source: 'csv' })
    const rows = dry.p_rows.rows as { amount: number; status: string; fee?: boolean }[]
    expect(rows).toHaveLength(8)
    expect(rows.filter((r) => r.fee)).toEqual([expect.objectContaining({ amount: -200, status: 'booked' })])

    const preview = await screen.findByLabelText('Import preview')
    expect(within(preview).getByTestId('count-new').textContent).toBe('5')
    expect(within(preview).getByTestId('count-duplicate').textContent).toBe('2')
    expect(within(preview).getByTestId('count-held').textContent).toBe('1')
    expect(within(preview).getByText(/dated after today/)).toBeTruthy()
    expect(within(preview).getByText(/1 line of the file not imported/)).toBeTruthy()

    await user.click(screen.getByRole('button', { name: 'Import 5 new rows' }))
    await waitFor(() => expect(m.callsTo('import_rows')).toHaveLength(2))
    const commit = m.callsTo('import_rows')[1]!.args
    expect(commit).toEqual({ ...dry, p_commit: true })
    await user.click(await screen.findByRole('button', { name: 'Review new rows' }))
    expect(onReview).toHaveBeenCalledOnce()
  })

  test('a file in another currency than the account is refused before anything is sent', async () => {
    const { m, user } = setup({ ...current, currency: 'USD' })
    await user.upload(await screen.findByLabelText('Statement file'), csvFile(revolutCsv))
    expect(await screen.findByText(/This file is in EUR; Revolut is in USD/)).toBeTruthy()
    expect(m.callsTo('import_rows')).toHaveLength(0)
  })

  test('unknown files and files over 2 MB are refused in words', async () => {
    const { m, user } = setup()
    await user.upload(await screen.findByLabelText('Statement file'), csvFile('name,age\nx,1', 'people.csv'))
    expect(await screen.findByText(/not a statement from Revolut, AIB, Bank of Ireland or PTSB/)).toBeTruthy()
    await user.upload(screen.getByLabelText('Statement file'), csvFile('x'.repeat(MAX_FILE_BYTES + 1), 'big.csv'))
    expect(await screen.findByText(/larger than 2 MB/)).toBeTruthy()
    expect(m.callsTo('import_rows')).toHaveLength(0)
  })

  test('an error from the database during the dry run is shown and the file can be picked again', async () => {
    const { m, user } = setup()
    m.rpc.import_rows = { error: { code: 'P0002', message: 'no USD rate on or before 2026-09-15' } }
    await user.upload(await screen.findByLabelText('Statement file'), csvFile(revolutCsv))
    expect(await screen.findByText('No USD rate on or before 2026-09-15')).toBeTruthy()
    expect((screen.getByLabelText('Statement file') as HTMLInputElement).disabled).toBe(false)
  })
})
