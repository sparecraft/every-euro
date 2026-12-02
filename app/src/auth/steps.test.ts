import { describe, expect, test } from 'vitest'
import { authStep, passwordProblem, type AuthSnapshot } from './steps'

const base: AuthSnapshot = { configured: true, loading: false, signedIn: true, mustChangePassword: false }

describe('the steps before the app (AGENTS.md decision 5: password-only)', () => {
  test.each<[string, Partial<AuthSnapshot>, string]>([
    ['no build configuration', { configured: false }, 'unconfigured'],
    ['reading the session', { loading: true }, 'loading'],
    ['signed out', { signedIn: false }, 'login'],
    ['first login: straight from the password to a new password', { mustChangePassword: true }, 'change-password'],
    ['signed in with the password', {}, 'ready'],
  ])('%s → %s', (_title, patch, step) => {
    expect(authStep({ ...base, ...patch })).toBe(step)
  })

  test('the app opens only for a signed-in user whose password is their own', () => {
    for (const signedIn of [false, true]) {
      for (const mustChangePassword of [false, true]) {
        expect(authStep({ ...base, signedIn, mustChangePassword }) === 'ready').toBe(signedIn && !mustChangePassword)
      }
    }
  })

  test('passwords follow the Auth settings', () => {
    expect(passwordProblem('Short1', 'Short1')).toMatch(/12 characters/)
    expect(passwordProblem('alllowercase123', 'alllowercase123')).toMatch(/upper-case/)
    expect(passwordProblem('NoDigitsHereAtAll', 'NoDigitsHereAtAll')).toMatch(/digit/)
    expect(passwordProblem('Correct1Horse', 'Correct1Horsf')).toMatch(/differ/)
    expect(passwordProblem('Correct1Horse', 'Correct1Horse')).toBe(null)
  })
})
