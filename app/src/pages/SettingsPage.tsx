// Settings: who is signed in, the way to the bank connections, and signing out here or
// everywhere (AGENTS.md decision 5: login is password-only and sessions are indefinite, so
// "sign out everywhere" is the answer to a lost phone or a leaked password).
import { useState } from 'react'
import { useDb } from '../api/db'
import { useAuth } from '../auth/session'
import { BankIcon, SignOutIcon } from '../components/icons'
import { Button, Card, ErrorText, PageHeader } from '../components/ui'
import { messageOf } from '../lib/errors'
import { MenuGroup, MenuRow } from './MorePage'
import { useCurrentBudget } from './AppShell'
import { QuickAddHelp } from '../quickadd/QuickAddHelp'

export function SettingsPage() {
  const db = useDb()
  const { session } = useAuth()
  const { id, budget } = useCurrentBudget()
  const [confirm, setConfirm] = useState(false)
  const [error, setError] = useState<string | null>(null)
  async function signOut(scope: 'local' | 'global') {
    const { error: err } = await db.auth.signOut({ scope })
    if (err) setError(messageOf(err))
  }
  const email = session?.user.email ?? ''
  return (
    <div className="max-w-2xl">
      <PageHeader title="Settings" />
      <Card className="mb-6 flex items-center gap-4 p-4">
        <span aria-hidden="true"
              className="grid size-12 shrink-0 place-items-center rounded-full bg-accent-soft font-display text-title font-bold text-accent-ink">
          {email.charAt(0).toUpperCase() || '?'}
        </span>
        <div className="min-w-0">
          <p className="text-footnote text-ink-2">Signed in as</p>
          <p className="truncate text-headline font-semibold">{email}</p>
        </div>
      </Card>
      <MenuGroup label="Banks">
        <MenuRow to="/connections" icon={BankIcon} title="Bank connections" subtitle="Connect, renew and link your banks"
                 tint="bg-caution-soft text-caution" />
      </MenuGroup>
      <QuickAddHelp budgetId={id} budgetName={budget?.name} />
      <section className="mb-6">
        <h2 className="mb-2 px-1 text-footnote font-semibold tracking-wide text-ink-2 uppercase">Signing out</h2>
        <Card className="space-y-3 p-4">
          <Button className="w-full" icon={<SignOutIcon size={18} />} onClick={() => void signOut('local')}>Sign out on this device</Button>
          <Button variant="danger" className="w-full" onClick={() => (confirm ? void signOut('global') : setConfirm(true))}>
            {confirm ? 'Tap again: sign out on every device' : 'Sign out everywhere'}
          </Button>
          <p className="text-footnote text-ink-2">Use this if a phone is lost: every session ends, including this one.</p>
          <ErrorText error={error} />
        </Card>
      </section>
      <nav className="flex gap-6 px-1 text-footnote text-ink-2">
        <a className="hit underline-offset-4 hover:text-ink hover:underline" href="/privacy">Privacy</a>
        <a className="hit underline-offset-4 hover:text-ink hover:underline" href="/terms">Terms</a>
      </nav>
    </div>
  )
}
