// An account's settings sheet: name, note and opening date (update_account), the rows an import
// held because they were dated before the account opened (apply_account_held_rows, rules §7; a
// migrated account's rows from before its cutover go to the review list instead, bank-sync.md §4
// "The cutover stays the line"), the Trading 212 link of an off-budget investment account
// (bank-sync.md §10 "As built (M6)") and closing the account (rules §10).
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import {
  accountKeys, applyAccountHeldRows, brokerKeysFor, fetchAccountDetails, fetchBrokerLink, fetchHeldBeforeOpening, fetchStartingBalance,
  linkBroker, unlinkBroker, updateAccount, type AccountDetails, type BrokerKey, type BrokerLink, type HeldRow,
} from '../api/accounts'
import { useDb } from '../api/db'
import { useMyProfile } from '../api/profile'
import type { AccountBalance } from '../api/types'
import { Banner, Button, Check, ErrorText, Field, inputClass, Loading, Select, Sheet, useNotice } from '../components/ui'
import { dayLabel, dayYearLabel, type IsoDate } from '../lib/dates'
import { DbError, messageOf } from '../lib/errors'
import { formatCents } from '../lib/money'
import { useBudgetWrite } from './useRegister'

export function AccountSettingsSheet({ budgetId, account, today, onClose, onCloseAccount, onReview }: {
  budgetId: string; account: AccountBalance; today: IsoDate; onClose: () => void
  /** opens the closing sheet (rules §10) */
  onCloseAccount: () => void
  /** opens the review list, where a migrated account's rows from before its cutover are settled */
  onReview?: () => void
}) {
  const db = useDb()
  const details = useQuery({
    queryKey: accountKeys.details(budgetId, account.account_id), queryFn: () => fetchAccountDetails(db, account.account_id),
  })
  const held = useQuery({
    queryKey: accountKeys.held(budgetId, account.account_id),
    queryFn: () => fetchHeldBeforeOpening(db, budgetId, account.account_id),
  })
  const starting = useQuery({
    queryKey: accountKeys.starting(budgetId, account.account_id), queryFn: () => fetchStartingBalance(db, account.account_id),
  })
  const d = details.data
  return (
    <Sheet title="Account settings" onClose={onClose}>
      {details.isPending || held.isPending || starting.isPending ? <Loading rows={3} /> : details.error || !d ? (
        <ErrorText error={details.error ? messageOf(details.error) : 'This account is not in this budget.'} />
      ) : (
        <div className="space-y-6">
          <SettingsForm key={`${d.name}|${d.opened_on}|${d.note ?? ''}`} budgetId={budgetId} details={d} held={held.data ?? []}
                        startingOn={starting.data?.date ?? null} today={today} onReview={onReview} />
          {d.kind === 'investment' && !d.on_budget && !d.closed_at ? <BrokerCard budgetId={budgetId} accountId={d.id} /> : null}
          {!d.closed_at ? (
            <section className="border-t border-line pt-5">
              <Button variant="danger" className="w-full" onClick={onCloseAccount}>Close account…</Button>
            </section>
          ) : null}
        </div>
      )}
    </Sheet>
  )
}

function SettingsForm({ budgetId, details, held, startingOn, today, onReview }: {
  budgetId: string; details: AccountDetails; held: HeldRow[]; startingOn: IsoDate | null; today: IsoDate; onReview?: () => void
}) {
  const [name, setName] = useState(details.name)
  const [note, setNote] = useState(details.note ?? '')
  const [openedOn, setOpenedOn] = useState(details.opened_on)
  const [rebase, setRebase] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const { notify } = useNotice()
  const closed = details.closed_at !== null
  const save = useBudgetWrite(budgetId, (db, a: { name: string; note: string | null; openedOn: IsoDate | null }) =>
    updateAccount(db, details.id, a))
  const apply = useBudgetWrite(budgetId, (db, r: boolean) => applyAccountHeldRows(db, details.id, r))

  // what the stored opening date lets in now, what still waits for an earlier one, and a migrated
  // account's rows from before its cutover, which only the review list settles
  const cutover = details.cutover_on
  const review = cutover ? held.filter((h) => h.date < cutover) : []
  const rest = cutover ? held.filter((h) => h.date >= cutover) : held
  const ready = rest.filter((h) => h.date >= details.opened_on)
  const waiting = rest.filter((h) => h.date < details.opened_on)
  const earliest = waiting[0]?.date ?? null
  // the starting balance counts only the rows dated before it (rules §7)
  const counted = startingOn ? ready.filter((h) => h.date < startingOn) : ready
  const changed = name.trim() !== details.name || (note.trim() || null) !== details.note || openedOn !== details.opened_on

  function submit() {
    if (name.trim() === '') return setError('Give the account a name.')
    if (!openedOn) return setError('Choose the opening date.')
    if (openedOn > today) return setError('The opening date cannot be after today.')
    setError(null)
    save.mutate({ name: name.trim(), note: note.trim() || null, openedOn: closed ? null : openedOn }, {
      onSuccess: (r) => notify(r.held_ready > 0
        ? `Saved. ${r.held_ready} held row${r.held_ready === 1 ? '' : 's'} can now be imported.`
        : 'Saved.', 'success'),
    })
  }

  return (
    <div className="space-y-4">
      <Field label="Name">
        <input className={inputClass} value={name} maxLength={100} onChange={(e) => setName(e.target.value)} aria-label="Name" />
      </Field>
      <Field label="Note">
        <textarea className={`${inputClass} min-h-20 py-2`} value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)}
                  aria-label="Note" />
      </Field>
      <Field label="Opened on" hint={closed ? 'A closed account keeps its dates.'
        : 'An earlier date lets in rows an import held back; a later one is refused while rows exist before it.'}>
        <input type="date" className={inputClass} value={openedOn} max={today} disabled={closed}
               onChange={(e) => setOpenedOn(e.target.value)} aria-label="Opened on" />
      </Field>
      <ErrorText error={error} />
      <Button variant="primary" size="lg" className="w-full" disabled={!changed || save.isPending} onClick={submit}>
        {save.isPending ? 'Saving…' : 'Save settings'}
      </Button>

      {held.length > 0 ? (
        <section className="space-y-3 rounded-card bg-caution-soft px-4 py-3">
          <h3 className="text-body font-semibold text-caution">
            {rest.length > 0 ? 'Held back: dated before the account opened' : 'Held back: dated before the move from YNAB'}
          </h3>
          {review.length > 0 ? (
            <div className="space-y-2 text-footnote text-ink" data-testid="held-review">
              <p>
                {review.length} bank row{review.length === 1 ? ' is' : 's are'} dated before {dayYearLabel(cutover!)}, when this account
                came over from YNAB. YNAB’s history already covers those days, so {review.length === 1 ? 'it waits' : 'each waits'} on
                the Review list: already in the budget, or import as new.
              </p>
              {onReview ? <Button size="sm" onClick={onReview}>Go to Review</Button> : null}
            </div>
          ) : null}
          {waiting.length > 0 ? (
            <div className="space-y-2 text-footnote text-ink" data-testid="held-waiting">
              <p>
                {waiting.length} imported row{waiting.length === 1 ? ' is' : 's are'} dated before {dayLabel(details.opened_on)},
                the earliest on {dayLabel(earliest!)}. Move the opening date back to let {waiting.length === 1 ? 'it' : 'them'} in.
              </p>
              {!closed && openedOn !== earliest ? (
                <Button size="sm" onClick={() => setOpenedOn(earliest!)}>Use {dayLabel(earliest!)} as the opening date</Button>
              ) : null}
            </div>
          ) : null}
          {ready.length > 0 ? (
            <div className="space-y-2 text-footnote text-ink" data-testid="held-ready">
              <p>
                {ready.length} row{ready.length === 1 ? '' : 's'} ({formatCents(ready.reduce((s, h) => s + h.amount, 0), details.currency)} in
                all) can be imported now.
              </p>
              {counted.length > 0 ? (
                <Check checked={rebase} onChange={(e) => setRebase(e.target.checked)}
                       label={counted.length === ready.length ? 'Take them out of the starting balance'
                         : `Take the ${counted.length} row${counted.length === 1 ? '' : 's'} dated before ${dayYearLabel(startingOn!)} out of the starting balance`}
                       hint={startingOn
                         ? `The starting balance of ${dayYearLabel(startingOn)} already counts the rows dated before it. Keep this on and the account's balance today stays the same.`
                         : "Keep this on when the starting balance was the balance after these rows, so the account's balance today stays the same."} />
              ) : (
                <p className="text-ink-2" data-testid="held-adds">
                  They add to the balance: the starting balance of {dayYearLabel(startingOn!)} comes before them, so it never counted them.
                </p>
              )}
              <Button variant="primary" className="w-full" disabled={apply.isPending || closed}
                      onClick={() => apply.mutate(rebase && counted.length > 0, {
                        onSuccess: (r) => notify(`Imported ${r.new} row${r.new === 1 ? '' : 's'}${r.duplicate ? `, ${r.duplicate} already there` : ''}${r.held ? `, ${r.held} still held` : ''}${r.rebase ? '; the starting balance was adjusted' : ''}.`),
                      })}>
                {apply.isPending ? 'Importing…' : `Import ${ready.length} row${ready.length === 1 ? '' : 's'}`}
              </Button>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  )
}

const BROKER_ERRORS: Record<string, string> = {
  t212_unauthorised: 'Trading 212 refused the key. Check it is active and has the account scope.',
  t212_credentials_missing: 'The Trading 212 key and secret are not stored yet; ask your instance owner.',
  t212_rate_limited: 'Trading 212 asked to slow down; the next run tries again.',
  t212_unreachable: 'Trading 212 could not be reached; the next run tries again.',
  t212_currency_mismatch: 'The Trading 212 account is in another currency than this account.',
  t212_format: 'Trading 212 answered in an unexpected format.',
}
const brokerError = (code: string) => BROKER_ERRORS[code] ?? (code.startsWith('t212_http_') ? 'Trading 212 answered with an error; the next run tries again.' : code)

const whenLabel = (at: string) => new Date(at).toLocaleString('en-IE', {
  timeZone: 'Europe/Dublin', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
})

function BrokerCard({ budgetId, accountId }: { budgetId: string; accountId: string }) {
  const db = useDb()
  const link = useQuery({ queryKey: accountKeys.broker(budgetId, accountId), queryFn: () => fetchBrokerLink(db, accountId) })
  return (
    <section className="space-y-3 rounded-card border border-line px-4 py-3">
      <h3 className="text-body font-semibold">Trading 212</h3>
      {link.isPending ? <Loading rows={1} /> : link.error ? <ErrorText error={messageOf(link.error)} />
        : link.data ? <LinkedBroker budgetId={budgetId} link={link.data} /> : <LinkBrokerForm budgetId={budgetId} accountId={accountId} />}
    </section>
  )
}

function LinkedBroker({ budgetId, link }: { budgetId: string; link: BrokerLink }) {
  const [confirm, setConfirm] = useState(false)
  const { notify } = useNotice()
  const remove = useBudgetWrite(budgetId, (db, id: string) => unlinkBroker(db, id))
  return (
    <div className="space-y-2 text-footnote" data-testid="broker-linked">
      <p>Linked with the keys {link.secret_prefix}. The value updates each morning.</p>
      <p className="text-ink-2">
        {link.last_balance_at ? `Last value read ${whenLabel(link.last_balance_at)}.` : 'No value read yet.'}
      </p>
      {link.last_error_code ? <Banner tone="caution" role="alert">Last run: {brokerError(link.last_error_code)}</Banner> : null}
      <Button variant="danger" disabled={remove.isPending}
              onClick={() => (confirm ? remove.mutate(link.id, { onSuccess: () => notify('Trading 212 unlinked.') }) : setConfirm(true))}>
        {confirm ? 'Tap again to unlink' : 'Unlink Trading 212'}
      </Button>
    </div>
  )
}

function LinkBrokerForm({ budgetId, accountId }: { budgetId: string; accountId: string }) {
  const keys = brokerKeysFor(useMyProfile().data)
  const [chosenKey, setKey] = useState<BrokerKey | ''>('')
  const key = keys.find((k) => k.name === chosenKey)?.name ?? keys[0]!.name
  const { notify } = useNotice()
  const run = useBudgetWrite(budgetId, async (db, k: BrokerKey) => {
    try {
      return await linkBroker(db, accountId, k)
    } catch (e) {
      if (e instanceof DbError && e.code === '23505') {
        throw new Error('This account already has a Trading 212 link; perhaps another member made it.')
      }
      if (e instanceof DbError && e.code === '42501') throw new Error('Those are another member\'s keys; link your own Trading 212 account.')
      throw e
    }
  })
  return (
    <div className="space-y-3 text-footnote">
      <p className="text-ink-2">
        Every Euro reads this account's total value from Trading 212 each morning and records the change as a balance
        update. The key is read-only and stays in the server's secrets; it never comes to the phone.
      </p>
      <Field label="Whose Trading 212" hint="The instance owner stores each key and secret as Edge Function secrets before the first run.">
        <Select value={key} aria-label="Whose Trading 212" onChange={(e) => setKey(e.target.value as BrokerKey)}>
          {keys.map((k) => <option key={k.name} value={k.name}>{k.label}</option>)}
        </Select>
      </Field>
      <Button variant="primary" className="w-full" disabled={run.isPending}
              onClick={() => run.mutate(key, { onSuccess: () => notify('Trading 212 linked; the value comes with the next morning run.') })}>
        {run.isPending ? 'Linking…' : 'Link Trading 212'}
      </Button>
    </div>
  )
}
