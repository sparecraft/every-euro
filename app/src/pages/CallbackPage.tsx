// /auth/callback (docs/bank-sync.md §3 step 2; AGENTS.md decision 11). The bank sends the browser
// here, on iOS usually Safari rather than the installed app, so the page works without a session:
// the query was already stripped from the address bar (takeCallbackParams, before the router),
// the page is served with Referrer-Policy no-referrer, and it posts code and state to eb-callback
// once, then says to return to the app, where the pull shows its progress. A renewal (M3c) says
// so, and when the old consent had lapsed for more than 89 days it names the period the bank no
// longer gives, to import from a CSV export.
import { useContext, useEffect, useState } from 'react'
import { DbContext } from '../api/db'
import { finishConsent, FunctionError } from '../api/connections'
import { callbackParams, finishOnce } from '../auth/callback-params'
import { dayLabel, type IsoDate } from '../lib/dates'
import { messageOf } from '../lib/errors'
import { Page } from './Page'

type Outcome =
  | { kind: 'sending' }
  | { kind: 'done'; accounts: number; renewed: boolean; gap: { from: IsoDate; to: IsoDate } | null }
  | { kind: 'failed'; text: string }
  | { kind: 'nothing'; text: string }

const fullDay = (d: IsoDate) => `${dayLabel(d)} ${d.slice(0, 4)}`

export function CallbackPage() {
  const db = useContext(DbContext)
  const params = callbackParams()
  const [outcome, setOutcome] = useState<Outcome>(() => {
    if (params?.error) return { kind: 'nothing', text: 'The bank did not complete the connection.' }
    if (!params?.code || !params.state) return { kind: 'nothing', text: 'There is nothing to finish here.' }
    if (!db) return { kind: 'nothing', text: 'This copy of the app is not configured to finish bank connections.' }
    return { kind: 'sending' }
  })

  useEffect(() => {
    if (outcome.kind !== 'sending' || !db || !params?.code || !params.state) return
    let live = true
    const { code, state } = params
    finishOnce(() => finishConsent(db, code, state)).then(
      (r) => { if (live) setOutcome({ kind: 'done', accounts: r.accounts, renewed: r.renewed === true, gap: r.history_gap ?? null }) },
      (e: unknown) => {
        if (!live) return
        setOutcome({ kind: 'failed', text: e instanceof FunctionError ? e.message : messageOf(e) })
      })
    return () => { live = false }
  }, [db, outcome.kind, params])

  return (
    <Page title="Bank connection">
      {outcome.kind === 'sending' ? <p aria-live="polite">Finishing the connection…</p> : null}
      {outcome.kind === 'done' && !outcome.renewed ? (
        <p role="status">
          Your bank is connected{outcome.accounts ? ` with ${outcome.accounts} ${outcome.accounts === 1 ? 'account' : 'accounts'}` : ''}.
          The history is loading now; the app shows its progress under Settings, Bank connections.
        </p>
      ) : null}
      {outcome.kind === 'done' && outcome.renewed ? (
        <>
          <p role="status">
            Your bank access is renewed{outcome.accounts ? ` for ${outcome.accounts} ${outcome.accounts === 1 ? 'account' : 'accounts'}` : ''}.
            Every linked account stays linked; the last 90 days are loading now, and a new account waits under Settings, Bank
            connections to be linked.
          </p>
          {outcome.gap ? (
            <p className="mt-3">
              The bank no longer gives the rows from {fullDay(outcome.gap.from)} to {fullDay(outcome.gap.to)}: import that period
              from the bank’s CSV export into each linked account.
            </p>
          ) : null}
        </>
      ) : null}
      {outcome.kind === 'failed' || outcome.kind === 'nothing' ? <p role={outcome.kind === 'failed' ? 'alert' : undefined}>{outcome.text}</p> : null}
      <p className="mt-4 font-semibold text-ink">You can close this tab and return to the app.</p>
      <p className="mt-5">
        <a className="inline-flex min-h-11 items-center rounded-control bg-accent px-4 font-semibold text-on-accent hover:bg-accent-hover" href="/">
          Open Every Euro
        </a>
      </p>
    </Page>
  )
}
