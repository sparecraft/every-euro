// The reports' hand-drawn SVG charts: a donut with one segment per coloured slice and a grey
// Other (a full ring for one, an empty ring for none), the compact segment bar, stacked columns
// with the monthly average as a dashed line and a focusable band per month named in words,
// income beside spending, and net worth's assets up, debts down and the line through the net.
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, test, vi } from 'vitest'
import { barPath, Donut, NetWorthChart, PairedColumns, SegmentBar, StackedColumns } from './charts'
import type { Segment, Series } from './model'

const seg = (key: string, amount: number, slot: Segment['slot']): Segment => ({ key, name: key, amount, slot })
const months = ['2026-08', '2026-09', '2026-10']

describe('shapes', () => {
  test('a bar rounds its top (or bottom) end and keeps a square base; nothing for no height', () => {
    expect(barPath(0, 10, 20, 30)).toBe('M0,40V14Q0,10 4,10H16Q20,10 20,14V40Z')
    expect(barPath(0, 0, 20, 30, 'down')).toBe('M0,0V26Q0,30 4,30H16Q20,30 20,26V0Z')
    expect(barPath(0, 0, 20, 2)).toContain('V2') // a sliver's radius is no taller than the bar
    expect(barPath(0, 0, 20, 0)).toBe('')
  })
})

describe('donut', () => {
  test('one arc per segment in the order given, the middle as text, a segment chosen by its click', () => {
    const choose = vi.fn()
    const active = vi.fn()
    const { container } = render(
      <Donut segments={[seg('bills', 600, 1), seg('food', 300, 2), seg('other', 100, 0)]} size={200} label="Spending by group"
             onChoose={choose} onActive={active}><span>€10.00</span></Donut>,
    )
    const arcs = [...container.querySelectorAll('[data-segment]')]
    expect(arcs.map((a) => a.getAttribute('data-segment'))).toEqual(['bills', 'food', 'other'])
    expect(arcs.map((a) => a.getAttribute('class')!.split(' ')[0])).toEqual(['fill-chart-1', 'fill-chart-2', 'fill-chart-other'])
    expect(screen.getByRole('img', { name: 'Spending by group' })).toBeTruthy()
    expect(screen.getByText('€10.00')).toBeTruthy()
    fireEvent.click(arcs[1]!)
    expect(choose).toHaveBeenCalledWith('food')
    fireEvent.click(arcs[2]!) // Other has nothing to open: it is pointed at instead
    expect(choose).toHaveBeenCalledTimes(1)
    expect(active).toHaveBeenLastCalledWith('other')
  })

  test('a single segment is a whole ring, and nothing spent an empty grey one', () => {
    const one = render(<Donut segments={[seg('bills', 600, 1)]} size={200} label="One" />)
    expect(one.container.querySelector('circle[data-segment="bills"]')).toBeTruthy()
    expect(one.container.querySelectorAll('path').length).toBe(0)
    const none = render(<Donut segments={[]} size={200} label="None" />)
    expect(none.container.querySelector('circle')!.getAttribute('class')).toContain('stroke-sunken')
    expect(none.container.querySelectorAll('[data-segment]').length).toBe(0)
  })

  test('the segment bar splits its width by amount', () => {
    const { container } = render(<SegmentBar segments={[seg('bills', 750, 1), seg('other', 250, 0)]} label="This month" />)
    const rects = [...container.querySelectorAll('rect[data-segment]')]
    expect(rects.map((r) => r.getAttribute('data-segment'))).toEqual(['bills', 'other'])
    const w = rects.map((r) => Number(r.getAttribute('width')))
    expect(w[0]! / (w[0]! + w[1]!)).toBeGreaterThan(0.7)
    expect(w[0]! / (w[0]! + w[1]!)).toBeLessThan(0.76)
  })
})

describe('columns', () => {
  const series: Series[] = [
    { key: 'g:Bills', name: 'Bills', slot: 1, values: [1000, 2000, 0], total: 3000 },
    { key: 'other', name: 'Other', slot: 0, values: [500, 0, 0], total: 500 },
  ]

  test('a stacked column per month, a segment per series with spending, the average and a band per month', () => {
    const select = vi.fn()
    const { container } = render(<StackedColumns months={months} series={series} totals={[1500, 2000, 0]} average={1167} height={200}
                                                 label="Spending per month" selected={1} onSelect={select} />)
    const cols = [...container.querySelectorAll('[data-column]')]
    expect(cols.map((c) => c.getAttribute('data-column'))).toEqual(months)
    expect([...cols[0]!.querySelectorAll('[data-series]')].map((r) => r.getAttribute('data-series'))).toEqual(['g:Bills', 'other'])
    expect(cols[1]!.querySelectorAll('[data-series]').length).toBe(1)
    expect(cols[2]!.querySelectorAll('[data-series]').length).toBe(0)
    expect(screen.getByTestId('average-line').getAttribute('stroke-dasharray')).toBe('4 3')
    const bands = screen.getAllByRole('button')
    expect(bands.map((b) => b.getAttribute('aria-label'))).toEqual([
      'August 2026: €15.00 spent', 'September 2026: €20.00 spent', 'October 2026: €0.00 spent',
    ])
    expect(bands[1]!.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(bands[2]!)
    expect(select).toHaveBeenCalledWith(2)
    fireEvent.keyDown(bands[2]!, { key: 'ArrowLeft' })
    expect(select).toHaveBeenLastCalledWith(1)
  })

  test('without onSelect there are no bands, and no average line for no spending', () => {
    render(<StackedColumns months={months} series={[]} totals={[0, 0, 0]} average={0} height={120} axis="none" label="Mini" />)
    expect(screen.queryAllByRole('button')).toEqual([])
    expect(screen.queryByTestId('average-line')).toBe(null)
  })

  test('income beside spending, month by month', () => {
    const { container } = render(<PairedColumns months={months} income={[300000, 300000, 0]} spending={[200000, 350000, 1000]} height={200}
                                                label="Income and spending" onSelect={vi.fn()} />)
    expect(container.querySelectorAll('[data-series="income"]').length).toBe(3)
    expect(container.querySelector('[data-column="2026-10"] [data-series="income"]')!.getAttribute('d')).toBe('')
    expect(screen.getAllByRole('button')[1]!.getAttribute('aria-label')).toBe('September 2026: income €3,000.00, spent €3,500.00')
  })

  test('net worth: assets up, debts down, one line through the net with a dot per month', () => {
    const points = [
      { month: '2026-08', assets: 500000, debts: -100000, net: 400000 },
      { month: '2026-09', assets: 520000, debts: 0, net: 520000 },
      { month: '2026-10', assets: 0, debts: -50000, net: -50000 },
    ]
    const { container } = render(<NetWorthChart points={points} height={220} label="Net worth" onSelect={vi.fn()} />)
    const col = (m: string, s: string) => container.querySelector(`[data-column="${m}"] [data-series="${s}"]`)!.getAttribute('d')
    expect(col('2026-08', 'assets')).not.toBe('')
    expect(col('2026-08', 'debts')).not.toBe('')
    expect(col('2026-09', 'debts')).toBe('')
    expect(col('2026-10', 'assets')).toBe('')
    expect(screen.getByTestId('net-line').getAttribute('d')!.match(/[ML]/g)).toHaveLength(3)
    expect(container.querySelectorAll('[data-dot]').length).toBe(3)
    expect(screen.getAllByRole('button')[2]!.getAttribute('aria-label')).toBe('October 2026: net worth -€500.00')
  })

  test('the compact net worth chart marks only today', () => {
    const points = months.map((month, i) => ({ month, assets: 1000 * (i + 1), debts: 0, net: 1000 * (i + 1) }))
    const { container } = render(<NetWorthChart points={points} height={110} axis="none" label="Mini" />)
    expect([...container.querySelectorAll('[data-dot]')].map((d) => d.getAttribute('data-dot'))).toEqual(['2026-10'])
  })
})
