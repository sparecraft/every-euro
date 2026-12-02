// Bank connections (docs/bank-sync.md §3, §8, §9): the signed-in person's own connections as cards,
// each with its bank, a status chip, how long the access has left (amber from 14 days before the
// end, red once it has ended), the last successful sync, its alerts, its bank accounts (feeds:
// linked or not, the last booked date) and the latest pull, live over Realtime while it runs.
//
// "Connect bank" (a new connection), "Renew access" (expiring, needs renewing, failed, or early)
// and "Reconnect" (disconnected) all ask eb-auth-start for the bank's consent page and go there; the
// bank comes back to /auth/callback, which recognises a renewal (M3c: mappings kept, the last 89
// days fetched). A bank account not linked yet opens the mapping sheet once the pull has finished;
// a linked one with rows still waiting offers to import them. "Sync now" (M3b) asks eb-sync-now
// for a fetch with this device's address and user agent, at most once per 10 minutes.
// "Disconnect" (M3c) goes through eb-disconnect: the bank session closes, the feeds and their
// history stay; a connection that never connected is removed. "Add connection" creates one for the
// signed-in person with a bank, an Enable Banking application id and their own slot's key name, so
// no member's application needs SQL. Feeds of someone else's connection that are linked into
// a shared budget (the joint account) show read-only under "Shared with you" (v_connection_health).
// At the foot, the duplicate guard (sync_health) of each budget the linked accounts belong to.
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { budgetKeys } from '../api/budget'
import {
  addConnection, alertSubject, connectionKeys, cooldownLeft, daysLeft, disconnectConnection, fetchBankAccounts,
  fetchConnectionAlerts, fetchConnections, fetchFeedHealth, fetchRuns, fetchSummary, fetchSyncHealth, FunctionError,
  importWaiting, startConsent, syncNow, type BankAccount, type Connection, type ConnectionAlert, type ConnectionStatus,
  type FeedHealth, type SyncRun,
} from '../api/connections'
import { useDb } from '../api/db'
import { dismissAlert } from '../api/review'
import { BankIcon, LinkIcon, PlusIcon, RefreshIcon } from '../components/icons'
import {
  Button, Card, EmptyState, ErrorText, Field, inputClass, LoadError, Loading, Money, PageHeader, Select, useNotice,
} from '../components/ui'
import { dayLabel, todayDublin } from '../lib/dates'
import { messageOf } from '../lib/errors'
import { useSyncRunsRealtime } from '../realtime/useSyncRunsRealtime'
import { useMyProfile } from '../api/profile'
import { APPLICATION_ID, BANKS, isKeySecretName, keySecretsFor } from './banks'
import { MapSheet } from './MapSheet'

const STATUS: Record<ConnectionStatus, string> = {
  pending: 'Not connected yet',
  active: 'Connected',
  expiring: 'Access ends soon',
  needs_reconsent: 'Needs renewing',
  error: 'Failed',
  revoked: 'Disconnected',
}

const RUN_STATUS: Record<SyncRun['status'], string> = {
  running: 'Fetching',
  ok: 'Fetched',
  partial: 'Partly fetched',
  error: 'Failed',
}

/** Within this many days of the end, the access shows amber (bank-sync.md §9: consent_expiring). */
export const EXPIRY_WARNING_DAYS = 14

export type Tone = 'ok' | 'soon' | 'ended' | 'none'

/** The colour of a connection's access: ended (red), ends within 14 days (amber), fine (green). */
export function consentTone(status: ConnectionStatus, days: number | null): Tone {
  if (status === 'pending' || status === 'revoked' || days === null) return 'none'
  if (days < 0 || status === 'needs_reconsent') return 'ended'
  if (days <= EXPIRY_WARNING_DAYS || status === 'expiring') return 'soon'
  return 'ok'
}

const TONE_CLASS: Record<Tone, string> = {
  ok: 'bg-positive-soft text-positive',
  soon: 'bg-caution-soft text-caution',
  ended: 'bg-negative-soft text-negative',
  none: 'bg-sunken text-ink-2',
}
const TONE_TEXT: Record<Tone, string> = {
  ok: 'text-positive',
  soon: 'text-caution',
  ended: 'text-negative',
  none: 'text-ink-2',
}

function statusTone(status: ConnectionStatus, days: number | null): Tone {
  if (status === 'error') return 'ended'
  return consentTone(status, days)
}

function StatusChip({ status, days }: { status: ConnectionStatus; days: number | null }) {
  const tone = statusTone(status, days)
  return (
    <span data-tone={tone} className={`inline-flex shrink-0 items-center rounded-full px-2.5 py-0.5 text-caption font-semibold ${TONE_CLASS[tone]}`}>
      {STATUS[status]}
    </span>
  )
}

/** "20 Apr 2027" for a timestamp, as a Dublin calendar date. */
function dateLabel(iso: string): string {
  const day = todayDublin(new Date(iso))
  return `${dayLabel(day)} ${day.slice(0, 4)}`
}

const timeOfDay = new Intl.DateTimeFormat('en-IE', { timeZone: 'Europe/Dublin', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

/** "22 Oct, 06:01" for a timestamp, in Dublin. */
function momentLabel(iso: string): string {
  return `${dayLabel(todayDublin(new Date(iso)))}, ${timeOfDay.format(new Date(iso))}`
}

/** The access line under the bank's name: until when, how many days, or since when it ended. */
function accessLine(status: ConnectionStatus, validUntil: string | null, days: number | null): string | null {
  if (status === 'pending') return null
  if (!validUntil || days === null) return status === 'revoked' ? 'Disconnected' : null
  if (status === 'revoked') return `Disconnected · access ended ${dateLabel(validUntil)}`
  if (days < 0) return `Access ended ${dateLabel(validUntil)}`
  return `Access until ${dateLabel(validUntil)} · ${days === 0 ? 'ends today' : days === 1 ? '1 day left' : `${days} days left`}`
}

function runLine(run: SyncRun): string {
  const counts = [
    run.rows_new ? `${run.rows_new} new` : null,
    run.rows_pending ? `${run.rows_pending} pending` : null,
    run.rows_updated ? `${run.rows_updated} updated` : null,
    run.rows_held ? `${run.rows_held} held` : null,
  ].filter(Boolean).join(' · ')
  const what = run.job === 'eb-initial' ? 'history' : run.job === 'eb-reconsent' ? 'the last 90 days' : 'transactions'
  const lead = `${RUN_STATUS[run.status]} ${what}`
  return [lead + (run.status === 'running' && run.hop > 0 ? ` (part ${run.hop + 1})` : ''), counts || null,
          run.error_code ? `error ${run.error_code}` : null].filter(Boolean).join(' · ')
}

/** The connection-level alerts a card shows (a feed's "link me" alert is its Link button). */
const CARD_ALERTS = new Set(['consent_expiring', 'needs_reconsent', 'sync_failed', 'history_gap'])

export function ConnectionsPage({ now = Date.now, openUrl = (url: string) => window.location.assign(url) }: {
  now?: () => number
  openUrl?: (url: string) => void
}) {
  const db = useDb()
  const connections = useQuery({ queryKey: connectionKeys.list, queryFn: () => fetchConnections(db) })
  const bankAccounts = useQuery({ queryKey: connectionKeys.accounts, queryFn: () => fetchBankAccounts(db) })
  const runs = useQuery({ queryKey: connectionKeys.runs, queryFn: () => fetchRuns(db) })
  const feeds = useQuery({ queryKey: connectionKeys.feeds, queryFn: () => fetchFeedHealth(db) })
  const alerts = useQuery({ queryKey: connectionKeys.alerts, queryFn: () => fetchConnectionAlerts(db) })
  const [mapping, setMapping] = useState<BankAccount | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [, setTick] = useState(0)
  useSyncRunsRealtime(db, (connections.data ?? []).map((c) => c.id))
  // while a Sync now waits out its 10 minutes, the page counts down
  const waiting = (connections.data ?? []).some((c) => cooldownLeft(runs.data ?? [], c.id, now()) > 0)
  useEffect(() => {
    if (!waiting) return undefined
    const timer = setInterval(() => setTick((t) => t + 1), 15_000)
    return () => clearInterval(timer)
  }, [waiting])

  const all = [connections, bankAccounts, runs]
  if (all.some((q) => q.isPending)) return <Loading rows={4} />
  const failed = all.find((q) => q.error)?.error
  if (failed) return <LoadError error={failed} />
  const list = connections.data ?? []
  const mine = new Set(list.map((c) => c.id))
  const health = new Map((feeds.data ?? []).map((f) => [f.bank_account_id, f]))
  const shared = (feeds.data ?? []).filter((f) => !mine.has(f.connection_id))
  const linkedBudgets = [...new Set((bankAccounts.data ?? []).map((a) => a.accounts?.budget_id).filter((b): b is string => !!b))]

  return (
    <div>
      <PageHeader title="Bank connections" subtitle="Your banks, how long their access lasts, and the accounts they feed." />
      <div className="space-y-4">
      {list.length === 0 ? (
        <Card><EmptyState icon={<BankIcon size={26} />} title="No bank connections yet">
          Add one below, then connect it to your bank.
        </EmptyState></Card>
      ) : null}
      <ErrorText error={error} />
      <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        {list.map((c) => (
          <ConnectionCard key={c.id} connection={c} now={now} openUrl={openUrl} onError={setError} onLink={setMapping}
                          runs={runs.data ?? []} health={health}
                          accounts={(bankAccounts.data ?? []).filter((a) => a.connection_id === c.id)}
                          alerts={(alerts.data ?? []).filter((a) => CARD_ALERTS.has(a.kind) && alertSubject(a) === c.id)} />
        ))}
      </div>
      {shared.length > 0 ? <SharedFeeds feeds={shared} /> : null}
      <AddConnection connections={list} />
      {linkedBudgets.length > 0 ? (
        <Card className="px-4 py-3">
          <h2 className="text-body font-semibold">Duplicate check</h2>
          <ul className="mt-1 space-y-1">
            {linkedBudgets.map((b) => <HealthLine key={b} budgetId={b} />)}
          </ul>
        </Card>
      ) : null}
      <p className="px-1 text-caption text-ink-2">
        Connecting opens your bank. It sends you back to this site, often in Safari rather than the installed app; finish
        there and come back here. The first fetch takes the full history the bank allows; a renewal fetches the last 90 days
        and keeps every link.
      </p>
      </div>
      {mapping ? <MapSheet bankAccount={mapping} onClose={() => setMapping(null)} /> : null}
    </div>
  )
}

function ConnectionCard({ connection: c, accounts, runs, health, alerts, now, openUrl, onError, onLink }: {
  connection: Connection
  accounts: BankAccount[]
  runs: SyncRun[]
  health: Map<string, FeedHealth>
  alerts: ConnectionAlert[]
  now: () => number
  openUrl: (url: string) => void
  onError: (text: string | null) => void
  onLink: (a: BankAccount) => void
}) {
  const db = useDb()
  const qc = useQueryClient()
  const { notify } = useNotice()
  const [busy, setBusy] = useState<'consent' | 'sync' | 'disconnect' | null>(null)
  const [confirming, setConfirming] = useState(false)
  const days = daysLeft(c.valid_until, now())
  const tone = consentTone(c.status, days)
  const latest = runs.find((r) => r.connection_id === c.id)
  const live = c.status === 'active' || c.status === 'expiring'
  const fetching = latest?.status === 'running'
  const cooling = cooldownLeft(runs, c.id, now())
  const canSync = live && !fetching && cooling === 0 && busy === null
  const access = accessLine(c.status, c.valid_until, days)
  const urgent = c.status === 'expiring' || c.status === 'needs_reconsent' || c.status === 'error' || tone === 'soon' || tone === 'ended'
  const consentLabel = c.status === 'pending' ? 'Connect bank' : c.status === 'revoked' ? 'Reconnect' : 'Renew access'
  const refresh = () => void qc.invalidateQueries({ queryKey: connectionKeys.all })

  async function consent() {
    setBusy('consent')
    onError(null)
    try {
      const { url } = await startConsent(db, c.id)
      openUrl(url)
    } catch (e) {
      onError(messageOf(e))
      setBusy(null)
    }
  }

  async function sync() {
    setBusy('sync')
    onError(null)
    try {
      await syncNow(db, c.id)
    } catch (e) {
      onError(messageOf(e))
    } finally {
      setBusy(null)
      refresh()
    }
  }

  async function disconnect() {
    if (!confirming) return setConfirming(true)
    setConfirming(false)
    setBusy('disconnect')
    onError(null)
    try {
      const out = await disconnectConnection(db, c.id)
      notify(out.status === 'deleted'
        ? `${c.aspsp_name} removed.`
        : `${c.aspsp_name} disconnected. Linked accounts keep their history; Reconnect to sync again.`)
    } catch (e) {
      onError(e instanceof FunctionError && e.status === 502
        ? `The bank did not close the session (${e.code}). Nothing changed; try again later.`
        : messageOf(e))
    } finally {
      setBusy(null)
      refresh()
    }
  }

  async function dismiss(a: ConnectionAlert) {
    try {
      await dismissAlert(db, a.id)
    } catch (e) {
      onError(messageOf(e))
    } finally {
      void qc.invalidateQueries({ queryKey: connectionKeys.alerts })
    }
  }

  return (
    <Card className="min-w-0 p-4">
      <div className="flex items-start gap-3">
        <span className={`grid size-10 shrink-0 place-items-center rounded-full ${live ? 'bg-accent-soft text-accent-ink' : 'bg-sunken text-ink-2'}`}>
          <BankIcon size={20} />
        </span>
        {/* the chip shares the name's line only, so the lines under it have the card's width */}
        <div className="min-w-0 flex-1">
          <div className="flex min-h-6 items-center justify-between gap-2">
            <h2 className="min-w-0 truncate text-headline font-semibold">{c.aspsp_name}</h2>
            <StatusChip status={c.status} days={days} />
          </div>
          {access ? <p data-tone={tone} className={`text-footnote font-medium ${TONE_TEXT[tone]}`}>{access}</p> : null}
          {c.last_success_at || c.status !== 'pending' ? (
            <p className="text-footnote text-ink-2">{c.last_success_at ? `Last synced ${momentLabel(c.last_success_at)}` : 'Not synced yet'}</p>
          ) : null}
        </div>
      </div>
      {latest ? (
        <p className="mt-3 flex items-center gap-2 rounded-control bg-sunken px-3 py-2 text-footnote" aria-live="polite">
          {fetching ? <span className="size-2 shrink-0 animate-pulse rounded-full bg-accent" aria-hidden="true" /> : null}
          <span>{runLine(latest)}</span>
        </p>
      ) : null}
      {alerts.length > 0 ? (
        <ul className="mt-2 space-y-1" aria-label={`Alerts for ${c.aspsp_name}`}>
          {alerts.map((a) => (
            <li key={a.id} className={`flex items-start justify-between gap-2 rounded-control px-3 py-2 text-footnote ${TONE_CLASS[a.kind === 'consent_expiring' ? 'soon' : 'ended']}`}>
              <span>{a.message}</span>
              {a.kind === 'history_gap' ? (
                <Button variant="ghost" size="sm" className="shrink-0" onClick={() => void dismiss(a)} aria-label="Dismiss the history gap">
                  Dismiss
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {accounts.length > 0 ? (
        <ul className="mt-3 divide-y divide-line rounded-control border border-line">
          {accounts.map((a) => {
            const h = health.get(a.id)
            const booked = h?.last_booked_date ?? a.last_booked_date ?? null
            return (
              <li key={a.id} className="px-3 py-2">
                <div className="flex min-h-12 items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate text-body font-medium">{a.name ?? 'Bank account'}</p>
                    <p className="text-caption text-ink-2">
                      {[a.iban_masked, a.currency, a.accounts ? `linked to ${a.accounts.name}` : null].filter(Boolean).join(' · ')}
                    </p>
                    <p className="text-caption text-ink-2">
                      {[a.accounts ? (h?.budget_name ? `in ${h.budget_name}` : null) : 'Not linked yet',
                        booked ? `last booked ${dayLabel(booked)}` : 'nothing booked yet'].filter(Boolean).join(' · ')}
                    </p>
                    {!a.account_id && fetching ? <p className="text-caption text-caution">Link it once the fetch has finished.</p> : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {a.balance_amount !== null ? <Money cents={a.balance_amount} currency={a.currency ?? 'EUR'} kind="balance" className="font-semibold" /> : null}
                    {a.account_id ? null : (
                      <Button variant="primary" size="sm" icon={<LinkIcon size={16} />} disabled={fetching} onClick={() => onLink(a)}
                              aria-label={`Link ${a.name ?? 'bank account'}`}>Link</Button>
                    )}
                  </div>
                </div>
                {a.account_id ? <WaitingRows bankAccount={a} /> : null}
              </li>
            )
          })}
        </ul>
      ) : null}
      <div className="mt-3 grid grid-cols-2 gap-2">
        <Button variant={urgent || !live ? 'primary' : 'secondary'} disabled={busy !== null} onClick={() => void consent()}>
          {busy === 'consent' ? 'Opening the bank…' : consentLabel}
        </Button>
        <Button icon={<RefreshIcon size={18} />} disabled={!canSync} onClick={() => void sync()}
                title={live ? 'Fetch now, as you (one per 10 minutes)' : 'Connect the bank first'}>
          {busy === 'sync' ? 'Starting…' : 'Sync now'}
        </Button>
      </div>
      {live && cooling > 0 ? (
        <p className="mt-1 text-right text-caption text-ink-2" role="status">
          Sync now again in {Math.max(1, Math.ceil(cooling / 60_000))} min
        </p>
      ) : null}
      {c.status === 'revoked' ? null : (
        <div className={`mt-2 ${confirming ? '' : 'flex justify-end'}`}>
          <Button variant={confirming ? 'danger' : 'ghost'} size="sm" className={confirming ? 'w-full' : 'text-ink-2'}
                  disabled={busy !== null} onClick={() => void disconnect()}>
            {busy === 'disconnect' ? 'Disconnecting…'
              : confirming ? (c.status === 'pending' ? 'Tap again to remove it' : 'Tap again: end the bank access')
              : c.status === 'pending' ? 'Remove' : 'Disconnect'}
          </Button>
          {confirming && c.status !== 'pending' ? (
            <p className="mt-1 text-caption text-ink-2">The bank stops sharing; linked accounts keep their rows, and Reconnect keeps every link.</p>
          ) : null}
        </div>
      )}
    </Card>
  )
}

/** Feeds of someone else's connection linked into a budget you share (the joint account), read only. */
function SharedFeeds({ feeds }: { feeds: FeedHealth[] }) {
  return (
    <Card className="min-w-0 p-4">
      <h2 className="text-headline font-semibold">Shared with you</h2>
      <ul className="mt-2 divide-y divide-line">
        {feeds.map((f) => {
          const tone = consentTone(f.status, f.days_to_expiry)
          return (
            <li key={f.bank_account_id} className="py-2">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-body font-medium">{f.feed_name ?? 'Bank account'}</p>
                  <p className="text-caption text-ink-2">
                    {f.owner_name}’s {f.aspsp_name}{f.account_name ? ` · linked to ${f.account_name}` : ''}{f.budget_name ? ` in ${f.budget_name}` : ''}
                  </p>
                  <p className={`text-caption ${TONE_TEXT[tone]}`}>
                    {[accessLine(f.status, f.valid_until, f.days_to_expiry),
                      f.last_booked_date ? `last booked ${dayLabel(f.last_booked_date)}` : null].filter(Boolean).join(' · ')}
                  </p>
                </div>
                <StatusChip status={f.status} days={f.days_to_expiry} />
              </div>
            </li>
          )
        })}
      </ul>
      <p className="mt-1 text-caption text-ink-2">Only its owner can renew or sync it.</p>
    </Card>
  )
}

const OTHER = 'other'

/** A new connection of your own: a bank, your Enable Banking application id and which key it uses. */
function AddConnection({ connections }: { connections: Connection[] }) {
  const db = useDb()
  const qc = useQueryClient()
  const { notify } = useNotice()
  // most often another bank under the same application: start from the newest connection's
  const previous = [...connections].reverse().find((c) => isKeySecretName(c.key_secret_name))
  const [open, setOpen] = useState(false)
  const [bank, setBank] = useState(BANKS[0]!.name)
  const [otherName, setOtherName] = useState('')
  const [otherCountry, setOtherCountry] = useState('')
  const [appId, setAppId] = useState(previous?.eb_application_id ?? '')
  // the key must be the person's own application's: their slot's, the one choice once it is known;
  // before slots no guess for a first connection
  const keys = keySecretsFor(useMyProfile().data)
  const [chosenKey, setKey] = useState<string>(previous?.key_secret_name ?? '')
  const key = keys.some((k) => k.name === chosenKey) ? chosenKey : keys.length === 1 ? keys[0]!.name : ''
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (!open) {
    return (
      <Button className="min-h-14 w-full border-dashed border-line-strong text-accent-ink" icon={<PlusIcon size={18} />}
              onClick={() => setOpen(true)}>Add connection</Button>
    )
  }

  async function save() {
    setError(null)
    const chosen = BANKS.find((b) => b.name === bank)
    const name = bank === OTHER ? otherName.trim() : chosen?.name ?? ''
    const country = bank === OTHER ? otherCountry.trim().toUpperCase() : chosen?.country ?? ''
    if (!name) return setError('Name the bank as Enable Banking lists it.')
    if (!/^[A-Z]{2}$/.test(country)) return setError('The country is two letters, e.g. IE.')
    if (!APPLICATION_ID.test(appId.trim())) {
      return setError('The application id is the UUID the Enable Banking Control Panel shows for your application.')
    }
    if (!isKeySecretName(key)) return setError('Choose the key of your own application.')
    setBusy(true)
    try {
      await addConnection(db, { aspsp_name: name, aspsp_country: country, eb_application_id: appId.trim().toLowerCase(), key_secret_name: key })
      notify(`${name} added. Tap Connect bank on its card to sign in at the bank.`, 'success')
      setOpen(false)
      void qc.invalidateQueries({ queryKey: connectionKeys.all })
    } catch (e) {
      const text = messageOf(e)
      setError(/row-level security/.test(text) ? 'The database refused this connection: it must be yours and use your own application’s key.' : text)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card className="space-y-3 p-4">
      <h2 className="text-headline font-semibold">Add connection</h2>
      <Field label="Bank">
        <Select aria-label="Bank" value={bank} onChange={(e) => setBank(e.target.value)}>
          {BANKS.map((b) => (
            <option key={`${b.name}:${b.country}`} value={b.name}>
              {b.name}{b.country === 'IE' ? '' : ` (${b.country})`} · {b.consentDays} days
            </option>
          ))}
          <option value={OTHER}>Another bank…</option>
        </Select>
      </Field>
      {bank === OTHER ? (
        <div className="grid grid-cols-[1fr_6rem] gap-2">
          <Field label="Name, as Enable Banking lists it" hint="With the country Enable Banking files it under, e.g. N26 is DE.">
            <input className={inputClass} aria-label="Bank name" value={otherName} onChange={(e) => setOtherName(e.target.value)} />
          </Field>
          <Field label="Country">
            <input className={inputClass} aria-label="Country" maxLength={2} placeholder="DE" value={otherCountry} onChange={(e) => setOtherCountry(e.target.value)} />
          </Field>
        </div>
      ) : null}
      <Field label="Enable Banking application id" hint="Control Panel → Applications. Not a secret.">
        <input className={inputClass} aria-label="Enable Banking application id" inputMode="text" autoCapitalize="off" autoCorrect="off"
               spellCheck={false} placeholder="00000000-0000-0000-0000-000000000000" value={appId} onChange={(e) => setAppId(e.target.value)} />
      </Field>
      <Field label="Private key" hint="The name of the secret the instance owner stored your application’s key under; never the key itself.">
        <Select aria-label="Private key" value={key} onChange={(e) => setKey(e.target.value)}>
          {key === '' ? <option value="">Choose your application’s key</option> : null}
          {keys.map((k) => <option key={k.name} value={k.name}>{k.label}</option>)}
        </Select>
      </Field>
      <ErrorText error={error} />
      <div className="grid grid-cols-2 gap-2">
        <Button onClick={() => setOpen(false)} disabled={busy}>Cancel</Button>
        <Button variant="primary" onClick={() => void save()} disabled={busy}>{busy ? 'Saving…' : 'Add'}</Button>
      </div>
    </Card>
  )
}

/** sync_health() of one budget: "0 duplicates", or what to look at. */
function HealthLine({ budgetId }: { budgetId: string }) {
  const db = useDb()
  const health = useQuery({ queryKey: connectionKeys.health(budgetId), queryFn: () => fetchSyncHealth(db, budgetId) })
  const h = health.data
  if (!h) return null
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
  const clean = h.duplicate_count === 0 && h.two_bank_id_count === 0
  return (
    <li className="text-footnote">
      <p className={clean ? 'text-ink' : 'font-semibold text-caution'}>
        {h.budget_name}: {plural(h.duplicate_count, 'duplicate', 'duplicates')}
        {h.two_bank_id_count > 0 ? ` · ${plural(h.two_bank_id_count, 'row with two bank ids', 'rows with two bank ids')}` : ''}
      </p>
      {clean ? null : (
        <ul className="text-caption text-ink-2">
          {h.duplicates.slice(0, 5).map((d) => (
            <li key={`${d.account_id}:${d.date}:${d.amount}`}>
              {d.account_name} · {dayLabel(d.date)} · <Money cents={d.amount} /> × {d.count}
            </li>
          ))}
        </ul>
      )}
    </li>
  )
}

/** A linked bank account's rows still waiting in bank_rows, and importing them (apply_held_rows()). */
function WaitingRows({ bankAccount }: { bankAccount: BankAccount }) {
  const db = useDb()
  const qc = useQueryClient()
  const summary = useQuery({ queryKey: connectionKeys.summary(bankAccount.id), queryFn: () => fetchSummary(db, bankAccount.id) })
  const [busy, setBusy] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const waiting = summary.data?.held_rows ?? 0
  if (waiting === 0 && !note) return null

  async function importAll() {
    setNote(null)
    setBusy('Importing…')
    try {
      const out = await importWaiting(db, bankAccount.connection_id, bankAccount.id, {
        onProgress: (left) => setBusy(`Importing… ${left} rows to go`),
      })
      setNote(out.error
        ? `${out.imported} imported; the rest wait: ${out.error}`
        : `${out.imported} ${out.imported === 1 ? 'row' : 'rows'} imported${out.remaining > 0 ? `, ${out.remaining} still waiting` : ''}.`)
    } catch (e) {
      setNote(messageOf(e))
    } finally {
      setBusy(null)
      void qc.invalidateQueries({ queryKey: connectionKeys.all })
      if (bankAccount.accounts) void qc.invalidateQueries({ queryKey: budgetKeys.budget(bankAccount.accounts.budget_id) })
    }
  }

  return (
    <div className="mt-1 flex items-center justify-between gap-2">
      <p className="text-caption text-ink-2" role="status">
        {note ?? `${waiting} ${waiting === 1 ? 'row waits' : 'rows wait'} to be imported`}
      </p>
      {waiting > 0 ? (
        <Button size="sm" variant="tinted" disabled={busy !== null} onClick={() => void importAll()}
                aria-label={`Import waiting rows of ${bankAccount.name ?? 'bank account'}`}>{busy ?? 'Import'}</Button>
      ) : null}
    </div>
  )
}
