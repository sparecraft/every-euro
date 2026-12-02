// Reports on synthetic data: the phone's list of four cards, Spending breakdown (groups by amount
// with shares, a group opening into its categories and back, hidden categories on request, the
// refunds note, and what it reads), Spending trends (the average, the total and a picked month),
// Income v expense (the phone's one column at a time, the wide table with Average and Total), and
// Net worth with the monthly view and without it (before the migration reaches the live database).
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { fetchNetWorthMonths, fetchTrendRows, type IncomeRow, type NetWorthMonthRow, type TrendRow } from '../api/reports'
import type { NetWorthRow } from '../api/accounts'
import { mockDb, type Responder } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { resetViewport, setViewportWidth } from '../test/viewport'
import type { ReportKey } from './model'
import { ReportsPage } from './ReportsPage'
import type { RangeSearch } from './search'

afterEach(() => resetViewport())

const BUDGET = 'bW'
const budgets = { data: [{ id: BUDGET, name: 'Alice', currency: 'EUR', is_staging: false }] }
const missing = { error: { code: 'PGRST205', message: "Could not find the table 'public.v_net_worth_monthly'" } }

const tr = (category_id: string, category_name: string, group_name: string, month: string, activity: number, hidden = false): TrendRow =>
  ({ category_id, category_name, group_name, hidden, month: `${month}-01`, activity })
const trends: TrendRow[] = [
  tr('rent', 'Rent', 'Bills', '2026-08', -100000), tr('rent', 'Rent', 'Bills', '2026-09', -100000), tr('rent', 'Rent', 'Bills', '2026-10', -100000),
  tr('food', 'Groceries', 'Everyday', '2026-09', -30000), tr('food', 'Groceries', 'Everyday', '2026-10', -40000),
  tr('golf', 'Golf club (old)', 'Fun', '2026-10', -5000, true),
  tr('gifts', 'Gifts', 'Fun', '2026-10', 2000), // a refund with nothing spent: not spending
]
const inc = (month: string, payee_name: string, amount_budget: number): IncomeRow =>
  ({ month: `${month}-01`, payee_id: payee_name, payee_name, kind: 'normal', amount_budget })
const income: IncomeRow[] = [inc('2026-09', 'Employer Ltd', 300000), inc('2026-10', 'Employer Ltd', 300000), inc('2026-10', 'Savings interest', 1234)]

const today: NetWorthRow[] = [
  { account_id: 'cur', account_name: 'Current', kind: 'checking', on_budget: true, currency: 'EUR', balance_native: 220000,
    balance_budget: 220000, rate_micro: null, rate_date: null, indicative: 220000, unrealised: 0 },
  { account_id: 'card', account_name: 'Credit card', kind: 'other_liability', on_budget: true, currency: 'EUR', balance_native: -20000,
    balance_budget: -20000, rate_micro: null, rate_date: null, indicative: -20000, unrealised: 0 },
]
const MONTHS = Array.from({ length: 13 }, (_, i) => `${i < 3 ? 2025 : 2026}-${String(((i + 9) % 12) + 1).padStart(2, '0')}`) // 2025-10 … 2026-10
const monthly: NetWorthMonthRow[] = MONTHS.flatMap((m, i) => [
  { month: `${m}-01`, account_id: 'cur', account_name: 'Current', kind: 'checking', on_budget: true, currency: 'EUR', closed: false, balance_budget: 100000 + i * 10000 },
  { month: `${m}-01`, account_id: 'card', account_name: 'Credit card', kind: 'other_liability', on_budget: true, currency: 'EUR', closed: false, balance_budget: -20000 },
])

function setup(report: ReportKey | null, search: RangeSearch = {}, nw: Responder = { data: monthly }) {
  const m = mockDb({}, {
    budgets, v_category_trends: { data: trends }, v_budget_lines: { data: income }, v_net_worth_monthly: nw,
    v_net_worth: { data: today }, categories: { data: [] }, category_groups: { data: [] },
  })
  const onReport = vi.fn()
  renderWithDb(<ReportsPage budgetId={BUDGET} report={report} search={search} current="2026-10" onReport={onReport}
                            onSearch={vi.fn()} onBack={vi.fn()} />, m)
  return { m, onReport, user: userEvent.setup() }
}

describe('the phone\'s Reports screen', () => {
  test('a budget with nothing in it yet: each card says so instead of a verdict or empty charts', async () => {
    const m = mockDb({}, {
      budgets, v_category_trends: { data: [] }, v_budget_lines: { data: [] }, v_net_worth_monthly: { data: [] },
      v_net_worth: { data: [] }, categories: { data: [] }, category_groups: { data: [] },
    })
    renderWithDb(<ReportsPage budgetId={BUDGET} report={null} search={{}} current="2026-10" onReport={vi.fn()}
                              onSearch={vi.fn()} onBack={vi.fn()} />, m)
    expect(await screen.findByText('Nothing in or out in these months yet.')).toBeTruthy()
    expect(screen.queryByText(/On average you spend/)).toBe(null)
    expect(screen.getByText('No spending in these months yet.')).toBeTruthy()
    expect(screen.getByText('No accounts yet. Open one from Accounts.')).toBeTruthy()
    expect(screen.getByText('Nothing spent yet this month.')).toBeTruthy()
  })

  test('four cards, each opening its report; this month\'s spending and the net worth history at a glance', async () => {
    const { onReport, user } = setup(null)
    const breakdown = await screen.findByTestId('card-breakdown')
    expect(await within(breakdown).findByText('€1,400.00')).toBeTruthy()
    expect(['card-trends', 'card-net-worth', 'card-income-expense'].every((id) => screen.getByTestId(id))).toBe(true)
    expect(await within(screen.getByTestId('card-net-worth')).findByText('€2,000.00')).toBeTruthy()
    await user.click(within(screen.getByTestId('card-trends')).getByRole('button'))
    expect(onReport).toHaveBeenCalledWith('trends')
  })

  test('a card that did not load says why, with Try again, which reads it again without opening the report', async () => {
    const m = mockDb({}, {
      budgets, v_category_trends: { error: { code: '57014', message: 'canceling statement due to statement timeout' } },
      v_budget_lines: { data: income }, v_net_worth_monthly: { data: monthly }, v_net_worth: { data: today },
      categories: { data: [] }, category_groups: { data: [] },
    })
    const onReport = vi.fn()
    renderWithDb(<ReportsPage budgetId={BUDGET} report={null} search={{}} current="2026-10" onReport={onReport}
                              onSearch={vi.fn()} onBack={vi.fn()} />, m)
    const card = await screen.findByTestId('card-breakdown')
    expect((await within(card).findByRole('alert')).textContent).toMatch(/statement timeout/)
    const reads = m.callsTo('v_category_trends').length
    m.tables.v_category_trends = { data: trends }
    await userEvent.setup().click(within(card).getByRole('button', { name: 'Try again' }))
    expect(await within(card).findByText('€1,400.00')).toBeTruthy()
    expect(m.callsTo('v_category_trends').length).toBeGreaterThan(reads)
    expect(onReport).not.toHaveBeenCalled()
    // the other cards that read the same months recover with it
    expect(within(screen.getByTestId('card-trends')).queryByRole('button', { name: 'Try again' })).toBe(null)
  })

  test('without the monthly view the net worth card shows today and says what it waits for', async () => {
    setup(null, {}, missing)
    const card = await screen.findByTestId('card-net-worth')
    expect(await within(card).findByTestId('needs-update')).toBeTruthy()
    expect(await within(card).findByText('€2,000.00')).toBeTruthy()
  })
})

describe('spending breakdown', () => {
  test('groups by amount with their share; a group opens into its categories and back; refunds are noted', async () => {
    const { m, user } = setup('breakdown')
    const list = await screen.findByTestId('breakdown-list')
    expect(within(list).getAllByRole('listitem').map((li) => li.getAttribute('data-testid'))).toEqual(['slice-Bills', 'slice-Everyday'])
    expect(screen.getByTestId('slice-Bills').textContent).toContain('€1,000.00')
    expect(screen.getByTestId('slice-Bills').textContent).toContain('71%')
    expect(screen.getByTestId('refunds-note').textContent).toBe('Not counted: €20.00 more came back than went out in 1 category.')
    expect(screen.getByRole('img', { name: 'Spending in October 2026: €1,400.00' })).toBeTruthy()
    // one read for the last twelve months, so every preset inside them is instant
    expect(m.callsTo('v_category_trends')[0]!.args).toMatchObject({
      budget_id: BUDGET, 'month.gte': '2025-11-01', 'month.lte': '2026-10-01', 'activity.neq': 0, limit: 1000, range: [0, 999],
    })

    await user.click(screen.getByRole('button', { name: 'Bills: €1,000.00, 71%. Show its categories' }))
    expect(within(screen.getByTestId('breakdown-list')).getAllByRole('listitem').map((li) => li.getAttribute('data-testid'))).toEqual(['slice-Rent'])
    await user.click(screen.getByRole('button', { name: 'All groups' }))
    expect(screen.getByTestId('slice-Everyday')).toBeTruthy()
  })

  test('a category in a hidden group counts as hidden, as on the budget screen', async () => {
    const m = mockDb({}, {
      budgets, v_category_trends: { data: [...trends, tr('pony', 'Pony club', 'Old hobbies', '2026-10', -7000)] },
      v_budget_lines: { data: income }, v_net_worth_monthly: { data: monthly }, v_net_worth: { data: today },
      categories: { data: [{ id: 'pony', group_id: 'old', name: 'Pony club', is_inflow: false, hidden: false, sort_order: 1 }] },
      category_groups: { data: [{ id: 'old', name: 'Old hobbies', sort_order: 9, hidden: true }] },
    })
    renderWithDb(<ReportsPage budgetId={BUDGET} report="breakdown" search={{}} current="2026-10" onReport={vi.fn()}
                              onSearch={vi.fn()} onBack={vi.fn()} />, m)
    const user = userEvent.setup()
    await screen.findByTestId('breakdown-list')
    expect(screen.queryByTestId('slice-Old hobbies')).toBe(null)
    expect(screen.getByRole('img', { name: 'Spending in October 2026: €1,400.00' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Count hidden categories' }))
    expect(screen.getByTestId('slice-Old hobbies').textContent).toContain('€70.00')
  })

  test('the shares shown add up to 100 where rounding each would not: three thirds read 34%, 33%, 33%', async () => {
    const thirds = ['Bills', 'Everyday', 'Fun'].map((g) => tr(g.toLowerCase(), g, g, '2026-10', -10000))
    const m = mockDb({}, {
      budgets, v_category_trends: { data: thirds }, v_budget_lines: { data: [] }, v_net_worth_monthly: { data: monthly },
      v_net_worth: { data: today }, categories: { data: [] }, category_groups: { data: [] },
    })
    renderWithDb(<ReportsPage budgetId={BUDGET} report="breakdown" search={{}} current="2026-10" onReport={vi.fn()}
                              onSearch={vi.fn()} onBack={vi.fn()} />, m)
    const list = await screen.findByTestId('breakdown-list')
    const shares = within(list).getAllByRole('listitem').map((li) => li.textContent!.match(/€[\d,]+\.\d\d(\d+%)$/)![1])
    expect(shares).toEqual(['34%', '33%', '33%'])
    // the middle of the ring says the list's share for the slice under the pointer
    fireEvent.mouseEnter(screen.getByTestId('slice-Bills'))
    expect(within(screen.getByTestId('donut')).getByText('34%')).toBeTruthy()
  })

  test('hidden categories count only when asked', async () => {
    const { user } = setup('breakdown')
    await screen.findByTestId('breakdown-list')
    expect(screen.queryByTestId('slice-Fun')).toBe(null)
    await user.click(screen.getByRole('button', { name: 'Count hidden categories' }))
    expect(screen.getByTestId('slice-Fun').textContent).toContain('€50.00')
  })
})

describe('spending trends', () => {
  test('the average and total over the range; a month picked from the list shows its parts', async () => {
    setViewportWidth(1280)
    const { user } = setup('trends', { range: 'last-3' })
    const average = await screen.findByTestId('trends-average')
    expect(average.textContent).toContain('€1,233.33') // (1,000 + 1,300 + 1,400) / 3
    expect(screen.getByTestId('trends-total').textContent).toContain('€3,700.00')
    expect(within(screen.getByTestId('trend-month')).getByText('October 2026')).toBeTruthy()
    await user.click(within(screen.getByRole('region', { name: 'Months' })).getByRole('button', { name: /August 2026/ }))
    const month = screen.getByTestId('trend-month')
    expect(within(month).getByText('August 2026')).toBeTruthy()
    expect(within(month).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Bills€1,000.00'])
  })

  test('a wide screen has the four reports as tabs', async () => {
    setViewportWidth(1280)
    const { onReport, user } = setup('trends', { range: 'last-3' })
    const tabs = await screen.findByRole('navigation', { name: 'Reports' })
    expect(within(tabs).getAllByRole('button').map((b) => b.textContent)).toEqual(['Spending breakdown', 'Spending trends', 'Net worth', 'Income v expense'])
    expect(within(tabs).getByRole('button', { name: 'Spending trends' }).getAttribute('aria-current')).toBe('page')
    await user.click(within(tabs).getByRole('button', { name: 'Net worth' }))
    expect(onReport).toHaveBeenCalledWith('net-worth')
  })
})

describe('income v expense', () => {
  test('on the phone one column at a time: the last month first, then Average; groups open to their categories', async () => {
    const { m, user } = setup('income-expense', { range: 'last-3' })
    expect((await screen.findByTestId('ive-column')).textContent).toBe('October 2026')
    const incomeList = screen.getByRole('list', { name: 'Income' })
    expect(within(incomeList).getAllByRole('listitem').map((li) => li.textContent))
      .toEqual(['Income', 'Employer Ltd€3,000.00', 'Savings interest€12.34', 'Total income€3,012.34'])
    const expenses = screen.getByRole('list', { name: 'Expenses' })
    expect(within(expenses).queryByText('Rent')).toBe(null)
    await user.click(within(expenses).getByRole('button', { name: /Bills/ }))
    expect(within(expenses).getByText('Rent')).toBeTruthy()
    expect(screen.getByTestId('ive-net').textContent).toContain('€1,632.34') // 3,012.34 − 1,000 − 400 + 20 back
    await user.click(within(screen.getByRole('group', { name: 'Column' })).getByRole('button', { name: 'Average' }))
    expect(screen.getByTestId('ive-column').textContent).toBe('Average per month')
    expect(within(screen.getByRole('list', { name: 'Income' })).getByText('€2,000.00')).toBeTruthy()
    expect(m.callsTo('v_budget_lines')[0]!.args).toMatchObject({ budget_id: BUDGET, role: 'income', 'month.gte': '2025-11-01', limit: 1000 })
  })

  test('on the phone a chosen Average or Total goes back to the month when the range has only one', async () => {
    function Ranges() {
      const [search, setSearch] = useState<RangeSearch>({ range: 'last-3' })
      return (
        <>
          <button type="button" onClick={() => setSearch({ range: 'this-month' })}>One month</button>
          <button type="button" onClick={() => setSearch({ range: 'last-3' })}>Three months</button>
          <ReportsPage budgetId={BUDGET} report="income-expense" search={search} current="2026-10" onReport={vi.fn()} onSearch={vi.fn()} onBack={vi.fn()} />
        </>
      )
    }
    renderWithDb(<Ranges />, mockDb({}, {
      budgets, v_category_trends: { data: trends }, v_budget_lines: { data: income }, categories: { data: [] }, category_groups: { data: [] },
    }))
    const user = userEvent.setup()
    await screen.findByTestId('ive-column')
    await user.click(within(screen.getByRole('group', { name: 'Column' })).getByRole('button', { name: 'Total' }))
    expect(screen.getByTestId('ive-column').textContent).toBe('Total, Aug – Oct 2026')
    await user.click(screen.getByRole('button', { name: 'One month' }))
    await waitFor(() => expect(screen.getByTestId('ive-column').textContent).toBe('October 2026'))
    const chips = within(screen.getByRole('group', { name: 'Column' }))
    expect(chips.queryByRole('button', { name: 'Total' })).toBe(null)
    expect(chips.getByRole('button', { name: 'Oct' }).getAttribute('aria-pressed')).toBe('true')
    // back to three months: the month stays chosen, not the Total of before
    await user.click(screen.getByRole('button', { name: 'Three months' }))
    await waitFor(() => expect(within(screen.getByRole('group', { name: 'Column' })).getByRole('button', { name: 'Total' })).toBeTruthy())
    expect(screen.getByTestId('ive-column').textContent).toBe('October 2026')
  })

  test('a wide screen shows the table with Average and Total and net income', async () => {
    setViewportWidth(1280)
    setup('income-expense', { range: 'last-3' })
    const table = await screen.findByTestId('ive-table')
    expect(within(table.querySelector('thead')!).getAllByRole('columnheader').map((h) => h.textContent))
      .toEqual(['Row', 'Aug 2026', 'Sep 2026', 'Oct 2026', 'Average', 'Total'])
    const row = (name: string) => within(table).getByRole('rowheader', { name }).closest('tr')!
    expect([...row('Total income').querySelectorAll('td')].map((td) => td.textContent))
      .toEqual(['–€0.00', '€3,000.00', '€3,012.34', '€2,004.11', '€6,012.34'])
    expect(row('Rent')).toBeTruthy() // groups start open on a wide screen
    expect([...row('Net income').querySelectorAll('td')].map((td) => td.textContent).at(-1)).toBe('€2,332.34') // 6,012.34 − 3,000 − 700 + 20
  })
})

describe('net worth', () => {
  test('the end of the range, assets and debts, the change since the month before, and accounts left out', async () => {
    const { m, user } = setup('net-worth')
    expect((await screen.findByTestId('nw-total')).textContent).toContain('€2,000.00')
    expect(screen.getByTestId('nw-change').textContent).toContain('€1,200.00') // from €800.00 at the end of October 2025, the month before the range
    expect(screen.getByTestId('nw-month').textContent).toContain('End of October 2026')
    expect(m.callsTo('v_net_worth_monthly')[0]!.args).toMatchObject({ budget_id: BUDGET, 'month.gte': '2025-10-01', 'month.lte': '2026-10-01' })
    await user.click(screen.getAllByRole('button', { name: 'All accounts' })[0]!)
    await user.click(await screen.findByRole('checkbox', { name: /Credit card/ }))
    await user.click(screen.getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(screen.getByTestId('nw-total').textContent).toContain('€2,200.00'))
    expect(screen.getAllByRole('button', { name: '1 of 2 accounts' }).length).toBeGreaterThan(0)
    expect(screen.getByTestId('nw-cur')).toBeTruthy() // today's accounts below
  })

  test('before the live database has the monthly view: today\'s figure, the note, and the accounts', async () => {
    setup('net-worth', {}, missing)
    expect((await screen.findByTestId('needs-update')).textContent).toContain('Needs the next database update')
    expect(screen.getByTestId('nw-total').textContent).toContain('€2,000.00')
    expect(await screen.findByTestId('nw-card')).toBeTruthy()
  })

  test('without the monthly view and with today\'s balances failing: the failure and Try again, never a €0.00 net worth', async () => {
    const m = mockDb({}, {
      budgets, v_net_worth_monthly: missing, v_net_worth: { error: { code: '57014', message: 'canceling statement due to statement timeout' } },
      categories: { data: [] }, category_groups: { data: [] },
    })
    renderWithDb(<ReportsPage budgetId={BUDGET} report="net-worth" search={{}} current="2026-10" onReport={vi.fn()}
                              onSearch={vi.fn()} onBack={vi.fn()} />, m)
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toMatch(/statement timeout/)
    expect(screen.queryByTestId('nw-total')).toBe(null)
    expect(screen.getByTestId('needs-update')).toBeTruthy()
  })
})

describe('net worth while a range loads', () => {
  test('a wide screen keeps the range control in place', () => {
    setViewportWidth(1280)
    setup('net-worth', { range: 'custom', from: '2024-01', to: '2024-06' })
    // the first render, before the read answers
    expect(screen.getByRole('combobox', { name: 'From' })).toBeTruthy()
    expect(screen.getByRole('combobox', { name: 'Months' })).toBeTruthy()
  })
})

describe('an account left out', () => {
  test('stays reachable in a range where it is the only account', async () => {
    function Ranges() {
      const [search, setSearch] = useState<RangeSearch>({})
      return (
        <>
          <button type="button" onClick={() => setSearch({ range: 'custom', from: '2024-01', to: '2024-06' })}>2024</button>
          <ReportsPage budgetId={BUDGET} report="net-worth" search={search} current="2026-10" onReport={vi.fn()} onSearch={vi.fn()} onBack={vi.fn()} />
        </>
      )
    }
    // Current from 2024, the credit card only from the last 13 months
    const early = ['2024-01', '2024-02', '2024-03', '2024-04', '2024-05', '2024-06'].map((m) => ({ ...monthly[0]!, month: `${m}-01`, balance_budget: 50000 }))
    const rows = [...early, ...monthly]
    const m = mockDb({}, {
      budgets, v_net_worth: { data: today }, categories: { data: [] }, category_groups: { data: [] },
      v_net_worth_monthly: (args) => ({ data: rows.filter((r) => r.month >= String(args['month.gte']) && r.month <= String(args['month.lte'])) }),
    })
    renderWithDb(<Ranges />, m)
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: 'All accounts' }))[0]!)
    await user.click(await screen.findByRole('checkbox', { name: /Current/ }))
    await user.click(screen.getByRole('button', { name: 'Done' }))
    await user.click(screen.getByRole('button', { name: '2024' }))
    await waitFor(() => expect(screen.getByTestId('nw-month').textContent).toContain('End of June 2024'))
    // Current is the only account then, and still left out: the way back stays
    await user.click(screen.getAllByRole('button', { name: '0 of 1 accounts' })[0]!)
    await user.click(await screen.findByRole('checkbox', { name: /Current/ }))
    await user.click(screen.getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(screen.getByTestId('nw-total').textContent).toContain('€500.00'))
  })
})

describe('a month under the pointer when the range shortens', () => {
  /** A wide screen whose range the keyboard changes while the pointer rests on a chart. */
  function Shortened({ report, from }: { report: ReportKey; from: RangeSearch }) {
    const [search, setSearch] = useState<RangeSearch>(from)
    return (
      <>
        <button type="button" onClick={() => setSearch({ range: 'last-3' })}>Shorten</button>
        <ReportsPage budgetId={BUDGET} report={report} search={search} current="2026-10" onReport={vi.fn()} onSearch={vi.fn()} onBack={vi.fn()} />
      </>
    )
  }
  const db = () => mockDb({}, {
    budgets, v_category_trends: { data: trends }, v_budget_lines: { data: income }, v_net_worth_monthly: { data: monthly },
    v_net_worth: { data: today }, categories: { data: [] }, category_groups: { data: [] },
  })

  // the pointer rests on the twelfth month of the last 12; the last 3 have no twelfth (it threw)
  test('spending trends: the month falls back to the last of the new range', async () => {
    setViewportWidth(1280)
    renderWithDb(<Shortened report="trends" from={{ range: 'last-12' }} />, db())
    fireEvent.mouseEnter(await screen.findByRole('button', { name: /^October 2026: / }))
    fireEvent.click(screen.getByRole('button', { name: 'Shorten' }))
    expect(within(await screen.findByTestId('trend-month')).getByText('October 2026')).toBeTruthy()
    expect(screen.getAllByRole('button', { name: / spent$/ })).toHaveLength(3)
  })

  test('net worth: the same', async () => {
    setViewportWidth(1280)
    renderWithDb(<Shortened report="net-worth" from={{ range: 'last-12' }} />, db())
    fireEvent.mouseEnter(await screen.findByRole('button', { name: /^October 2026: net worth/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Shorten' }))
    expect((await screen.findByTestId('nw-month')).textContent).toContain('End of October 2026')
    expect(screen.getAllByRole('button', { name: /: net worth / })).toHaveLength(3)
  })
})

describe('reads', () => {
  test('page after page of 1,000 rows until one comes back short', async () => {
    const page = (args: Record<string, unknown>) => {
      const [a] = args.range as [number, number]
      return { data: Array.from({ length: a === 0 ? 1000 : 3 }, (_, i) => tr(`c${a + i}`, 'C', 'G', '2026-10', -1)) }
    }
    const m = mockDb({}, { v_category_trends: page })
    expect(await fetchTrendRows(m.db, BUDGET, '2026-01', '2026-10')).toHaveLength(1003)
    expect(m.callsTo('v_category_trends').map((c) => c.args.range)).toEqual([[0, 999], [1000, 1999]])
  })

  test('the monthly view missing (42P01 or PGRST205) reads as null; any other error is thrown', async () => {
    for (const code of ['42P01', 'PGRST205']) {
      const m = mockDb({}, { v_net_worth_monthly: { error: { code, message: 'missing' } } })
      expect(await fetchNetWorthMonths(m.db, BUDGET, '2026-01', '2026-10')).toBe(null)
    }
    const m = mockDb({}, { v_net_worth_monthly: { error: { code: '42501', message: 'permission denied' } } })
    await expect(fetchNetWorthMonths(m.db, BUDGET, '2026-01', '2026-10')).rejects.toThrow('permission denied')
  })
})

describe('the Categories filter', () => {
  afterEach(() => sessionStorage.clear())
  const cats = {
    categories: { data: [
      { id: 'rent', group_id: 'bills', name: 'Rent', is_inflow: false, hidden: false, sort_order: 1 },
      { id: 'food', group_id: 'day', name: 'Groceries', is_inflow: false, hidden: false, sort_order: 2 },
      { id: 'golf', group_id: 'fun', name: 'Golf club (old)', is_inflow: false, hidden: true, sort_order: 3 },
      { id: 'gifts', group_id: 'fun', name: 'Gifts', is_inflow: false, hidden: false, sort_order: 4 },
    ] },
    category_groups: { data: [
      { id: 'bills', name: 'Bills', sort_order: 1, hidden: false }, { id: 'day', name: 'Everyday', sort_order: 2, hidden: false },
      { id: 'fun', name: 'Fun', sort_order: 3, hidden: false },
    ] },
  }
  function open(report: ReportKey | null, search: RangeSearch & { cats?: string } = {}) {
    const m = mockDb({}, { budgets, v_category_trends: { data: trends }, v_budget_lines: { data: income }, v_net_worth_monthly: { data: monthly },
      v_net_worth: { data: today }, ...cats })
    const onSearch = vi.fn()
    const onReport = vi.fn()
    const view = renderWithDb(<ReportsPage budgetId={BUDGET} report={report} search={search} current="2026-10" onReport={onReport}
                                           onSearch={onSearch} onBack={vi.fn()} />, m)
    return { onSearch, onReport, view, user: userEvent.setup() }
  }

  test('breakdown: only the categories chosen count, and the total says how many', async () => {
    open('breakdown', { cats: 'food' })
    const list = await screen.findByTestId('breakdown-list')
    expect(within(list).getAllByRole('listitem').map((li) => li.getAttribute('data-testid'))).toEqual(['slice-Everyday'])
    expect(screen.getByRole('img', { name: 'Spending in October 2026: €400.00' })).toBeTruthy()
    expect(within(screen.getByTestId('donut')).getByTestId('filter-note').textContent).toBe('1 category')
    expect(screen.getByRole('button', { name: 'Categories: 1 of 3' })).toBeTruthy()
  })

  test('breakdown without a filter: no note, and the button says All categories', async () => {
    open('breakdown')
    await screen.findByTestId('breakdown-list')
    expect(screen.queryByTestId('filter-note')).toBe(null)
    expect(screen.getByRole('button', { name: 'All categories' })).toBeTruthy()
  })

  test("the phone's sheet: groups with boxes over their categories, a draft until Apply, Close changes nothing", async () => {
    const { onSearch, user } = open('breakdown')
    await screen.findByTestId('breakdown-list')
    await user.click(screen.getByRole('button', { name: 'All categories' }))
    const sheet = await screen.findByRole('dialog', { name: 'Categories' })
    // hidden categories are not offered while they do not count
    expect(within(sheet).getAllByRole('checkbox').map((c) => c.closest('label')!.textContent))
      .toEqual(['Bills', 'Rent', 'Everyday', 'Groceries', 'Fun', 'Gifts'])
    expect(within(sheet).getByTestId('filter-count').textContent).toBe('All 3 chosen')
    await user.click(within(sheet).getByRole('checkbox', { name: 'Bills' }))
    expect((within(sheet).getByRole('checkbox', { name: 'Rent' }) as HTMLInputElement).checked).toBe(false)
    expect(within(sheet).getByTestId('filter-count').textContent).toBe('2 of 3 chosen')
    expect(onSearch).not.toHaveBeenCalled()
    await user.click(within(sheet).getByRole('button', { name: 'Close' }))
    expect(onSearch).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'All categories' }))
    const again = await screen.findByRole('dialog', { name: 'Categories' })
    expect(within(again).getByTestId('filter-count').textContent).toBe('All 3 chosen')
    await user.click(within(again).getByRole('checkbox', { name: 'Rent' }))
    await user.click(within(again).getByRole('button', { name: 'Apply' }))
    // all but one: the shorter "all but" form
    expect(onSearch).toHaveBeenLastCalledWith({ cats: '-rent' })
    expect(screen.queryByRole('dialog')).toBe(null)
  })

  test("a group's box shows some; None leaves nothing to apply", async () => {
    const { user } = open('breakdown', { cats: 'food.gifts' })
    await screen.findByTestId('breakdown-list')
    await user.click(screen.getByRole('button', { name: 'Categories: 2 of 3' }))
    const sheet = await screen.findByRole('dialog', { name: 'Categories' })
    const box = (name: string) => within(sheet).getByRole('checkbox', { name }) as HTMLInputElement
    expect([box('Bills').checked, box('Bills').indeterminate]).toEqual([false, false])
    expect([box('Everyday').checked, box('Everyday').indeterminate]).toEqual([true, false])
    // with hidden categories off, Fun's one offered category is all of it
    expect(box('Fun').checked).toBe(true)
    await user.click(box('Gifts'))
    expect([box('Fun').checked, box('Fun').indeterminate]).toEqual([false, false])
    await user.click(within(sheet).getByRole('button', { name: 'None' }))
    expect(within(sheet).getByTestId('filter-count').textContent).toBe('None chosen')
    expect((within(sheet).getByRole('button', { name: 'Apply' }) as HTMLButtonElement).disabled).toBe(true)
  })

  test('with hidden categories counted they are offered too, and a group shows some', async () => {
    const { user } = open('breakdown', { cats: 'food.gifts' })
    await screen.findByTestId('breakdown-list')
    await user.click(screen.getByRole('button', { name: 'Count hidden categories' }))
    await user.click(screen.getByRole('button', { name: 'Categories: 2 of 4' }))
    const sheet = await screen.findByRole('dialog', { name: 'Categories' })
    const fun = within(sheet).getByRole('checkbox', { name: 'Fun' }) as HTMLInputElement
    expect(fun.indeterminate).toBe(true)
    expect(within(sheet).getByRole('checkbox', { name: /Golf club/ }).closest('label')!.textContent).toBe('Golf club (old)Hidden')
  })

  test('the search: category and group names, without accents or case', async () => {
    const { user } = open('breakdown')
    await screen.findByTestId('breakdown-list')
    await user.click(screen.getByRole('button', { name: 'All categories' }))
    const sheet = await screen.findByRole('dialog', { name: 'Categories' })
    const names = () => within(sheet).queryAllByRole('checkbox').map((c) => c.closest('label')!.textContent)
    await user.type(within(sheet).getByRole('searchbox', { name: 'Search categories' }), 'GRÔC')
    expect(names()).toEqual(['Everyday', 'Groceries'])
    await user.clear(within(sheet).getByRole('searchbox'))
    await user.type(within(sheet).getByRole('searchbox'), 'fun')
    expect(names()).toEqual(['Fun', 'Gifts'])
    await user.type(within(sheet).getByRole('searchbox'), 'nothing')
    expect(names()).toEqual([])
    expect(within(sheet).getByText('No category matches “funnothing”.')).toBeTruthy()
  })

  test('a wide screen: the panel under the button applies each change at once; All clears it', async () => {
    setViewportWidth(1280)
    const { onSearch, user } = open('trends', { range: 'last-3', cats: 'food' })
    const average = await screen.findByTestId('trends-average')
    expect(average.textContent).toContain('€233.33') // (0 + 300 + 400) / 3, groceries only
    expect(screen.getByTestId('trends-total').textContent).toContain('€700.00')
    expect(screen.getByTestId('filter-note').textContent).toBe('1 category')
    await user.click(screen.getByRole('button', { name: 'Categories: 1 of 3' }))
    const panel = await screen.findByRole('dialog', { name: 'Categories' })
    expect(document.activeElement).toBe(within(panel).getByRole('searchbox'))
    await user.click(within(panel).getByRole('checkbox', { name: 'Rent' }))
    expect(onSearch).toHaveBeenLastCalledWith({ range: 'last-3', cats: 'rent.food' })
    expect(screen.getByRole('dialog', { name: 'Categories' })).toBeTruthy()
    await user.click(within(panel).getByRole('button', { name: 'All' }))
    expect(onSearch).toHaveBeenLastCalledWith({ range: 'last-3' })
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBe(null)
  })

  test('income v expense on the phone: expenses and net income follow the filter, income does not', async () => {
    open('income-expense', { range: 'last-3', cats: 'food' })
    expect((await screen.findByTestId('ive-column')).textContent).toBe('October 2026')
    expect(within(screen.getByRole('list', { name: 'Income' })).getByText('€3,012.34')).toBeTruthy()
    const expenses = screen.getByRole('list', { name: 'Expenses' })
    expect(within(expenses).queryByRole('button', { name: /Bills/ })).toBe(null)
    expect(screen.getByTestId('ive-net').textContent).toContain('€2,612.34') // 3,012.34 − 400
    expect(screen.getByTestId('filter-note').textContent).toBe('Spending in 1 category')
    expect(screen.getByTestId('ive-sentence').textContent).toBe('On average your income covers these categories.')
    expect(screen.getByRole('button', { name: 'Categories: 1 of 3' }).textContent).toBe('1 of 3 categories')
  })

  test('income v expense on a wide screen: the expenses say how many categories they count', async () => {
    setViewportWidth(1280)
    open('income-expense', { range: 'last-3', cats: 'food' })
    const table = await screen.findByTestId('ive-table')
    expect(within(table).getByRole('columnheader', { name: /Expenses/ }).textContent).toBe('Expenses1 category')
    expect(within(table).queryByRole('rowheader', { name: 'Rent' })).toBe(null)
    const row = within(table).getByRole('rowheader', { name: 'Net income' }).closest('tr')!
    expect([...row.querySelectorAll('td')].map((td) => td.textContent).at(-1)).toBe('€5,312.34') // 6,012.34 − 300 − 400 (income stays whole)
  })

  test('the choice is shared: an address without it opens with the one chosen last in this tab', async () => {
    const first = open('breakdown', { cats: 'food' })
    await screen.findByTestId('breakdown-list')
    first.view.unmount()
    setViewportWidth(1280)
    const { onSearch, onReport, user } = open('trends', { range: 'last-3' })
    expect((await screen.findByTestId('filter-note')).textContent).toBe('1 category')
    // a new range keeps it
    await user.selectOptions(screen.getByRole('combobox', { name: 'Months' }), 'last-6')
    expect(onSearch).toHaveBeenLastCalledWith({ range: 'last-6', cats: 'food' })
    expect(onReport).not.toHaveBeenCalled()
  })

  test('All forgets it for the tab too', async () => {
    setViewportWidth(1280)
    const first = open('trends', { cats: 'food' })
    await screen.findByTestId('filter-note')
    await first.user.click(screen.getByRole('button', { name: 'Categories: 1 of 3' }))
    await first.user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'All' }))
    expect(first.onSearch).toHaveBeenLastCalledWith({})
    first.view.unmount()
    open('trends')
    await screen.findByTestId('trends-average')
    expect(screen.queryByTestId('filter-note')).toBe(null)
  })

  test('a category that no longer exists is dropped without a word', async () => {
    const { view } = open('breakdown', { cats: 'gone.food' })
    await screen.findByTestId('breakdown-list')
    expect(screen.getByRole('button', { name: 'Categories: 1 of 3' })).toBeTruthy()
    view.unmount()
    open('breakdown', { cats: 'gone' })
    await screen.findByTestId('breakdown-list')
    expect(screen.getByRole('button', { name: 'All categories' })).toBeTruthy()
    expect(screen.queryByTestId('filter-note')).toBe(null)
  })

  test('nothing chosen: said so, with the way back to every category', async () => {
    setViewportWidth(1280)
    const { onSearch, user } = open('breakdown', { cats: 'none' })
    expect(await screen.findByText('No categories chosen')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Categories: No categories' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Show all categories' }))
    expect(onSearch).toHaveBeenLastCalledWith({})
  })
})
