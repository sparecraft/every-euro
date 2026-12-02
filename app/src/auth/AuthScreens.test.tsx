// The way in (AGENTS.md decision 5): email and password, then the forced new password while the
// first-login flag is set, then the app; no TOTP step (password-only since 2026-10-22). The flag
// is read from app metadata, which only the server writes, and after the new password is saved
// the app clears it through clear_must_change_password() and refreshes the session; user
// metadata is ignored.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test } from 'vitest'
import type { Db } from '../api/db'
import { DbContext } from '../api/db'
import { AuthGate } from './AuthGate'
import { AuthProvider } from './session'

/**
 * Supabase Auth for a password session, with the given metadata; signed in already unless
 * `signedOut`. It has no mfa client: any TOTP call would throw.
 */
function fakeAuth(meta: { app: Record<string, unknown>; user?: Record<string, unknown> },
                  rpcError: { message: string } | null = null, signedOut = false) {
  const calls: string[] = []
  let app = { ...meta.app }
  let signedIn = !signedOut
  const listeners: (() => void)[] = []
  const session = () => ({ access_token: 't', user: { email: 'w@example.test', app_metadata: app, user_metadata: meta.user ?? {} } })
  const db = {
    auth: {
      getSession: async () => ({ data: { session: signedIn ? session() : null } }),
      onAuthStateChange: (cb: () => void) => {
        listeners.push(cb)
        return { data: { subscription: { unsubscribe: () => undefined } } }
      },
      signInWithPassword: async (credentials: { email: string; password: string }) => {
        calls.push(`signInWithPassword ${credentials.email}`)
        signedIn = true
        for (const cb of listeners) cb()
        return { data: { session: session() }, error: null }
      },
      updateUser: async (attributes: unknown) => {
        calls.push(`updateUser ${JSON.stringify(attributes)}`)
        return { data: {}, error: null }
      },
      refreshSession: async () => {
        calls.push('refreshSession')
        return { data: { session: session() }, error: null }
      },
    },
    rpc: async (name: string) => {
      calls.push(`rpc ${name}`)
      if (rpcError) return { data: null, error: rpcError }
      app = Object.fromEntries(Object.entries(app).filter(([k]) => k !== 'must_change_password'))
      return { data: null, error: null }
    },
  }
  render(
    <DbContext.Provider value={db as unknown as Db}>
      <QueryClientProvider client={new QueryClient()}>
        <AuthProvider><AuthGate><p>The app</p></AuthGate></AuthProvider>
      </QueryClientProvider>
    </DbContext.Provider>,
  )
  return { calls, user: userEvent.setup() }
}

async function signIn(user: ReturnType<typeof userEvent.setup>) {
  await user.type(await screen.findByLabelText('Email'), 'w@example.test')
  await user.type(screen.getByLabelText('Password'), 'Correct1Horse')
  await user.click(screen.getByRole('button', { name: 'Sign in' }))
}

describe('signing in (password-only)', () => {
  test('the password opens the app: no code, no authenticator', async () => {
    const { calls, user } = fakeAuth({ app: { provider: 'email' } }, null, true)
    await signIn(user)
    expect(await screen.findByText('The app')).toBeTruthy()
    expect(screen.queryByText(/code|authenticator|two-step/i)).toBe(null)
    expect(calls).toEqual(['signInWithPassword w@example.test'])
  })

  test('a first login goes from the password straight to choosing a new one', async () => {
    const { calls, user } = fakeAuth({ app: { provider: 'email', must_change_password: true } }, null, true)
    await signIn(user)
    expect(await screen.findByRole('heading', { name: 'Choose your password' })).toBeTruthy()
    expect(screen.queryByText('The app')).toBe(null)
    expect(calls).toEqual(['signInWithPassword w@example.test'])
  })
})

describe('the first-login password change', () => {
  test('saves the password, then clears the flag in the database and refreshes the session', async () => {
    const { calls, user } = fakeAuth({ app: { provider: 'email', must_change_password: true } })
    await user.type(await screen.findByLabelText('New password'), 'Correct1Horse')
    await user.type(screen.getByLabelText('Again'), 'Correct1Horse')
    await user.click(screen.getByRole('button', { name: 'Save password' }))
    expect(await screen.findByText('The app')).toBeTruthy()
    expect(calls).toEqual(['updateUser {"password":"Correct1Horse"}', 'rpc clear_must_change_password', 'refreshSession'])
  })

  test('if clearing fails, the password is not asked again: Continue retries the clear only', async () => {
    const { calls, user } = fakeAuth({ app: { must_change_password: true } }, { message: 'a signed-in user is required' })
    await user.type(await screen.findByLabelText('New password'), 'Correct1Horse')
    await user.type(screen.getByLabelText('Again'), 'Correct1Horse')
    await user.click(screen.getByRole('button', { name: 'Save password' }))
    expect(await screen.findByText('A signed-in user is required')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(calls.filter((c) => c.startsWith('rpc'))).toHaveLength(2))
    expect(calls.filter((c) => c.startsWith('updateUser'))).toHaveLength(1)
  })

  test('a flag in user metadata, which the user can write, is ignored', async () => {
    fakeAuth({ app: {}, user: { must_change_password: true } })
    expect(await screen.findByText('The app')).toBeTruthy()
  })
})
