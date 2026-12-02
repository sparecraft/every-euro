// After a deploy: a build already waiting when the app opens goes in by itself before anyone
// touches it; a screen whose code the old build can no longer load keeps its loading state while
// the page reloads into the new build, and if that is not possible says so with a Reload button.
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Suspense } from 'react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { CALLBACK_PATH } from '../auth/callback-params'
import { isChunkLoadError, lazyNamed } from '../lib/lazy'
import { RouteError } from '../pages/RouteError'
import { applyAtLaunch, applyPendingUpdate, LAUNCH_WINDOW_MS, offerUpdate, resetUpdateForTests } from './update'
import { UpdateBanner } from './UpdateBanner'

afterEach(() => act(() => resetUpdateForTests()))

describe('a waiting build', () => {
  test('goes in by itself only at launch, untouched, with no sheet open', () => {
    const path = '/b/x/budget/2026-10'
    expect(applyAtLaunch({ sinceLoad: 1200, touched: false, sheetOpen: false, path })).toBe(true)
    expect(applyAtLaunch({ sinceLoad: 1200, touched: true, sheetOpen: false, path })).toBe(false)
    expect(applyAtLaunch({ sinceLoad: 1200, touched: false, sheetOpen: true, path })).toBe(false)
    expect(applyAtLaunch({ sinceLoad: LAUNCH_WINDOW_MS + 1, touched: false, sheetOpen: false, path })).toBe(false)
  })

  test('never on the bank callback, whose code and state a reload would lose before they are posted', () => {
    expect(applyAtLaunch({ sinceLoad: 1200, touched: false, sheetOpen: false, path: CALLBACK_PATH })).toBe(false)
    expect(applyAtLaunch({ sinceLoad: 1200, touched: false, sheetOpen: false, path: '/' })).toBe(true)
  })

  test('applyPendingUpdate runs the offered update, and says when there is none', () => {
    expect(applyPendingUpdate()).toBe(false)
    const apply = vi.fn()
    act(() => offerUpdate(apply))
    expect(applyPendingUpdate()).toBe(true)
    expect(apply).toHaveBeenCalledOnce()
  })

  test('the banner marks the page, so the notices stack above it', () => {
    render(<UpdateBanner />)
    expect(document.documentElement.classList.contains('has-update')).toBe(false)
    act(() => offerUpdate(vi.fn()))
    expect(document.documentElement.classList.contains('has-update')).toBe(true)
    act(() => resetUpdateForTests())
    expect(document.documentElement.classList.contains('has-update')).toBe(false)
  })
})

describe('a screen the old build cannot load', () => {
  test('the browsers\' words for a missing chunk are recognised, other errors are not', () => {
    expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: https://x/assets/BudgetMonth-abc.js'))).toBe(true)
    expect(isChunkLoadError(new TypeError('Importing a module script failed.'))).toBe(true)
    expect(isChunkLoadError(new TypeError('error loading dynamically imported module'))).toBe(true)
    expect(isChunkLoadError(new Error('Unable to preload CSS for /assets/index-abc.css'))).toBe(true)
    expect(isChunkLoadError(new Error('relation "x" does not exist'))).toBe(false)
  })

  test('while the page reloads (the import came back empty) the screen keeps its loading state', async () => {
    const Screen = lazyNamed(() => Promise.resolve(undefined as unknown as { Screen: () => null }), 'Screen')
    render(<Suspense fallback={<p>Loading…</p>}><Screen /></Suspense>)
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    expect(screen.getByText('Loading…')).toBeTruthy()
  })

  test('the error screen says a new version is out and reloads into it', async () => {
    const apply = vi.fn()
    act(() => offerUpdate(apply))
    render(<RouteError error={new TypeError('Importing a module script failed.')} reset={vi.fn()} info={undefined} />)
    expect(screen.getByText('A new version of Every Euro is out')).toBeTruthy()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Reload' }))
    expect(apply).toHaveBeenCalledOnce()
  })

  test('any other error offers to try again', async () => {
    const reset = vi.fn()
    render(<RouteError error={new Error('something broke')} reset={reset} info={undefined} />)
    expect(screen.getByText('This screen did not load')).toBeTruthy()
    expect(screen.getByText('Something broke')).toBeTruthy()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }))
    expect(reset).toHaveBeenCalledOnce()
  })
})
