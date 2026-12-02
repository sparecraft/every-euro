// Notices (components/ui NoticeProvider): a line that goes after 5 s, 8 s with an action (Undo) or
// for an error; the action's button carries its own name, runs once and takes the notice away.
// The container is marked for index.css, which keeps it clear of the tab bar and the floating
// "+ Transaction" and moves it to the top while a sheet covers the bottom.
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { NOTICE_MS, NoticeProvider, useNotice, type NoticeAction } from './ui'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

function Trigger({ text, action }: { text: string; action?: NoticeAction }) {
  const { notify } = useNotice()
  return <button type="button" onClick={() => notify(text, 'success', action)}>go</button>
}

describe('notices', () => {
  test('a plain notice goes after 5 s; one with an Undo stays 8 s', () => {
    const run = vi.fn()
    const { rerender } = render(<NoticeProvider><Trigger text="Saved." /></NoticeProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'go' }))
    rerender(<NoticeProvider><Trigger text="Assigned €38.95 to Home supply." action={{ label: 'Undo', name: 'Undo: €38.95 to Home supply', run }} /></NoticeProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'go' }))
    expect(screen.getByText('Saved.')).toBeTruthy()
    act(() => vi.advanceTimersByTime(NOTICE_MS.plain + 10))
    expect(screen.queryByText('Saved.')).toBe(null)
    expect(screen.getByText('Assigned €38.95 to Home supply.')).toBeTruthy()
    act(() => vi.advanceTimersByTime(NOTICE_MS.long - NOTICE_MS.plain))
    expect(screen.queryByText('Assigned €38.95 to Home supply.')).toBe(null)
    expect(run).not.toHaveBeenCalled()
  })

  test('the action runs once and takes its notice away', () => {
    const run = vi.fn()
    render(<NoticeProvider><Trigger text="Moved €20.00 from Gifts to Fun." action={{ label: 'Undo', name: 'Undo: €20.00 from Gifts to Fun', run }} /></NoticeProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'go' }))
    const undo = screen.getByRole('button', { name: 'Undo: €20.00 from Gifts to Fun' })
    expect(undo.textContent).toBe('Undo')
    fireEvent.click(undo)
    expect(run).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('Moved €20.00 from Gifts to Fun.')).toBe(null)
  })

  test('the container is marked for the placement rules', () => {
    render(<NoticeProvider><Trigger text="x" /></NoticeProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'go' }))
    expect(screen.getByRole('status').parentElement!.classList.contains('notices')).toBe(true)
  })
})
