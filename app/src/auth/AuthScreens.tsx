// The screens before the app: sign in with email and password, then the forced new password
// at first login (AGENTS.md decision 5; order in steps.ts). Password-only: no TOTP, no sign-up,
// no email links, no OAuth.
import { useState, type FormEvent, type ReactNode } from 'react'
import { useDb } from '../api/db'
import { LogoMark } from '../components/icons'
import { Button, ErrorText, Field, inputClass } from '../components/ui'
import { check, messageOf } from '../lib/errors'
import { useAuth } from './session'
import { passwordProblem } from './steps'

function Screen({ title, lead, children }: { title: string; lead?: ReactNode; children: ReactNode }) {
  return (
    <main className="flex min-h-dvh flex-col items-center px-5 pt-[max(3.5rem,calc(env(safe-area-inset-top)+2.5rem))] pb-12">
      <div className="w-full max-w-sm animate-rise">
        <div className="mb-10 flex flex-col items-center text-center">
          <LogoMark size={56} className="shadow-float rounded-[14px]" />
          <p className="mt-4 font-display text-title font-bold tracking-tight">Every Euro</p>
        </div>
        <h1 className="font-display text-large font-bold tracking-tight">{title}</h1>
        {lead ? <p className="mt-1.5 text-body text-ink-2">{lead}</p> : null}
        <div className="mt-6 rounded-card bg-surface p-5 shadow-card">{children}</div>
      </div>
    </main>
  )
}

export function LoginScreen() {
  const db = useDb()
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    setBusy(true)
    setError(null)
    const { error: err } = await db.auth.signInWithPassword({
      email: String(form.get('email') ?? '').trim(), password: String(form.get('password') ?? ''),
    })
    setBusy(false)
    if (err) setError(err.message === 'Invalid login credentials' ? 'That email and password do not match.' : err.message)
  }
  return (
    <Screen title="Sign in" lead="Your budgets, on this device.">
      <form onSubmit={submit} className="space-y-4">
        <Field label="Email"><input name="email" type="email" autoComplete="username" required className={inputClass} /></Field>
        <Field label="Password">
          <input name="password" type="password" autoComplete="current-password" required className={inputClass} />
        </Field>
        <ErrorText error={error} />
        <Button type="submit" variant="primary" size="lg" disabled={busy} className="w-full">{busy ? 'Signing in…' : 'Sign in'}</Button>
      </form>
      <p className="mt-5 text-footnote text-ink-2">
        Forgotten your password? Ask your instance owner to reset it. <a className="hit underline underline-offset-2" href="/privacy">Privacy</a> ·{' '}
        <a className="hit underline underline-offset-2" href="/terms">Terms</a>
      </p>
    </Screen>
  )
}

export function ChangePasswordScreen() {
  const db = useDb()
  const { refresh, session } = useAuth()
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // the new password is saved; only the flag is left (Auth refuses the same password twice)
  const [saved, setSaved] = useState(false)

  // The first-login flag is app metadata: the database clears it for the signed-in user, and a
  // fresh token stops carrying it.
  async function finish() {
    check(await db.rpc('clear_must_change_password'))
    const { error: err } = await db.auth.refreshSession()
    if (err) throw err
    await refresh()
  }
  async function run(step: () => Promise<void>) {
    setBusy(true)
    setError(null)
    try {
      await step()
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBusy(false)
    }
  }
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    const password = String(form.get('password') ?? '')
    const problem = passwordProblem(password, String(form.get('confirm') ?? ''))
    if (problem) {
      setError(problem)
      return
    }
    void run(async () => {
      const { error: err } = await db.auth.updateUser({ password })
      if (err) throw err
      setSaved(true)
      await finish()
    })
  }
  if (saved) {
    return (
      <Screen title="Choose your password" lead="Your new password is saved.">
        <ErrorText error={error} />
        <Button variant="primary" size="lg" disabled={busy} className="mt-3 w-full" onClick={() => void run(finish)}>
          {busy ? 'Finishing…' : 'Continue'}
        </Button>
      </Screen>
    )
  }
  return (
    <Screen title="Choose your password"
            lead="The password you were given works once. Pick your own: at least 12 characters, with lower-case and upper-case letters and a digit.">
      <form onSubmit={submit} className="space-y-4">
        <input type="email" autoComplete="username" hidden readOnly value={session?.user.email ?? ''} />
        <Field label="New password">
          <input name="password" type="password" autoComplete="new-password" required className={inputClass} />
        </Field>
        <Field label="Again">
          <input name="confirm" type="password" autoComplete="new-password" required className={inputClass} />
        </Field>
        <ErrorText error={error} />
        <Button type="submit" variant="primary" size="lg" disabled={busy} className="w-full">{busy ? 'Saving…' : 'Save password'}</Button>
      </form>
    </Screen>
  )
}

export function UnconfiguredScreen() {
  return (
    <Screen title="Not configured">
      <p className="text-body text-ink-2">This build has no Supabase URL or publishable key. Copy app/.env.example to app/.env.local.</p>
    </Screen>
  )
}
