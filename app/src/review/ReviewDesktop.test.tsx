// The review list at desktop width: two panes, the rows grouped by what they need on the left
// and the selected row with its actions on the right; the arrow keys move the selection, A
// approves the selected row, and after an action the next row takes its place.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { ReviewItem } from '../api/review'
import { BUDGET, categories, groups } from '../test/fixtureA'
import { mockDb } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { resetViewport, setViewportWidth } from '../test/viewport'
import { ReviewView } from './ReviewView'

beforeEach(() => setViewportWidth(1280))
afterEach(() => resetViewport())

const item = (patch: Partial<ReviewItem>): ReviewItem => ({
  item: 'unapproved', transaction_id: 't1', line_id: null, ref_id: null, date: '2026-10-05', account_id: 'current',
  account_name: 'Current', payee_name: 'Tesco Stores', bank_payee_raw: 'VDP-TESCO STORES 3456', amount: -1250,
  amount_budget: -1250, detail: null, category_id: null, category_name: null, approved: false, version: 1, on_budget: true,
  transfer_id: null, rule: null, ...patch,
})

function setup() {
  let list: ReviewItem[] = [
    item({ transaction_id: 't2', payee_name: 'Netflix', bank_payee_raw: 'netflix.com', category_id: 'fun', category_name: 'Fun' }),
    item({}),
    item({ item: 'uncategorised' }),
    item({ transaction_id: 't3', payee_name: 'Out A', bank_payee_raw: 'Out A', amount: -4321, amount_budget: -4321 }),
    item({ item: 'needs_review', transaction_id: 't3', payee_name: 'Out A', bank_payee_raw: 'Out A', amount: -4321,
           amount_budget: -4321, detail: 'transfer_ambiguous' }),
  ]
  const m = mockDb(
    { approve: (args) => { list = list.filter((i) => !(args.p_ids as string[]).includes(i.transaction_id!)); return { data: 1 } } },
    { v_review: () => ({ data: list }), categories: { data: categories }, category_groups: { data: groups } },
  )
  renderWithDb(<ReviewView budgetId={BUDGET} />, m)
  return { m, user: userEvent.setup() }
}

const selected = () => screen.getByRole('complementary', { name: 'Selected row' })

describe('the review list on a desktop', () => {
  test('grouped on the left, the first row selected on the right with its actions', async () => {
    setup()
    const list = await screen.findByRole('group', { name: 'Rows to review' })
    expect(within(list).getAllByRole('region').map((r) => r.getAttribute('aria-label')))
      .toEqual(['Needs a look', 'Needs a category', 'Ready to approve'])
    expect(within(selected()).getByRole('heading', { name: 'Out A' })).toBeTruthy()
    expect(within(selected()).getByRole('button', { name: 'Pick the transfer partner' })).toBeTruthy()
  })

  test('the arrow keys move the selection; A approves it and the next row takes its place', async () => {
    const { m, user } = setup()
    const list = await screen.findByRole('group', { name: 'Rows to review' })
    await user.click(within(list).getByRole('button', { name: /^Out A/ }))
    await user.keyboard('{ArrowDown}')
    expect(within(selected()).getByRole('heading', { name: 'Tesco Stores' })).toBeTruthy()
    expect(document.activeElement?.getAttribute('aria-pressed')).toBe('true')
    await user.keyboard('{ArrowDown}')
    expect(within(selected()).getByRole('heading', { name: 'Netflix' })).toBeTruthy()
    await user.keyboard('a')
    await waitFor(() => expect(m.callsTo('approve')).toHaveLength(1))
    expect(m.callsTo('approve')[0]!.args).toEqual({ p_ids: ['t2'] })
    await waitFor(() => expect(within(list).queryByRole('button', { name: /^Netflix/ })).toBe(null))
    expect(within(selected()).getByRole('heading', { name: 'Tesco Stores' })).toBeTruthy()
  })
})
