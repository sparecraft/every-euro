// "A new version is ready": nothing shows until the service worker offers an update; one tap
// applies it (activate and reload) and says so.
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { offerUpdate, resetUpdateForTests } from './update'
import { UpdateBanner } from './UpdateBanner'

afterEach(() => act(() => resetUpdateForTests()))

describe('UpdateBanner', () => {
  test('hidden until a new build waits; a tap applies it', async () => {
    render(<UpdateBanner />)
    expect(screen.queryByRole('button')).toBe(null)
    const apply = vi.fn()
    act(() => offerUpdate(apply))
    const button = screen.getByRole('button', { name: 'A new version is ready, tap to reload' })
    await userEvent.setup().click(button)
    expect(apply).toHaveBeenCalledOnce()
    expect(button.textContent).toBe('A new version is ready, reloading…')
    expect((button as HTMLButtonElement).disabled).toBe(true)
  })
})
