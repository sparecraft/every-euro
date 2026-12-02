// Where a login stands (AGENTS.md decision 5): email and password, then a new password if the
// bootstrap flagged must_change_password (app metadata), then the app. Login is password-only
// by design (AGENTS.md decision 5): no TOTP enrolment, no code.
export type AuthStep = 'loading' | 'unconfigured' | 'login' | 'change-password' | 'ready'

export interface AuthSnapshot {
  configured: boolean
  loading: boolean
  signedIn: boolean
  mustChangePassword: boolean
}

export function authStep(s: AuthSnapshot): AuthStep {
  if (!s.configured) return 'unconfigured'
  if (s.loading) return 'loading'
  if (!s.signedIn) return 'login'
  if (s.mustChangePassword) return 'change-password'
  return 'ready'
}

/** The rules Supabase Auth enforces (supabase/config.toml): 12 characters, lower, upper, digit. */
export function passwordProblem(password: string, confirm: string): string | null {
  if (password.length < 12) return 'Use at least 12 characters.'
  if (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/\d/.test(password)) {
    return 'Use lower-case and upper-case letters and at least one digit.'
  }
  if (password !== confirm) return 'The two passwords differ.'
  return null
}
