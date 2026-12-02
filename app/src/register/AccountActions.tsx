// Reconcile (rules §8), an off-budget balance update (§9) and closing (§10, §12). M4: a linked
// bank feed's own balance (v_connection_health) shows beside what Every Euro has on the bank's
// date, with the difference; "Use the bank balance" fills in today's cleared balance plus that
// difference, so reconciling today (rules §8) records exactly the difference.
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { connectionKeys, fetchFeedHealth, type FeedHealth } from '../api/connections'
import { useDb } from '../api/db'
import { closeAccount, fetchAccountsAsOf, reconcileAccount, registerKeys, setOffBudgetBalance } from '../api/register'
import type { AccountBalance } from '../api/types'
import { CheckIcon } from '../components/icons'
import { Button, ErrorText, Field, inputClass, Money, Sheet, Skeleton, useNotice } from '../components/ui'
import { dayLabel, type IsoDate } from '../lib/dates'
import { centsToInput, formatCents, parseAmount } from '../lib/money'
import { useBudgetWrite } from './useRegister'

/** Berlin Group balance types as Enable Banking names them (bank-sync.md §8: CLBD, then ITBD, then CLAV). */
const BALANCE_TYPES: Record<string, string> = {
  CLBD: 'closing booked', ITBD: 'booked so far today', OPBD: 'opening booked', PRCD: 'previous closing booked',
  CLAV: 'available', ITAV: 'available so far today', FWAV: 'forward available', XPCD: 'expected', INFO: 'information',
}
/** An available or expected balance counts the bank's pending payments too. */
const countsPending = (type: string | null) => type !== null && (/AV$/.test(type) || type === 'XPCD')
/** An opening or previous closing balance is the day before's close: none of the date's own rows. */
const dayBefore = (type: string | null) => type === 'OPBD' || type === 'PRCD'

function previousDay(date: IsoDate): IsoDate {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() - 1)
  return d.toISOString().slice(0, 10)
}

export function ReconcileSheet({ budgetId, account, today, onClose }: {
  budgetId: string; account: AccountBalance; today: IsoDate; onClose: () => void
}) {
  const db = useDb()
  const [text, setText] = useState(centsToInput(account.cleared_balance))
  const [error, setError] = useState<string | null>(null)
  const { notify } = useNotice()
  const feeds = useQuery({ queryKey: connectionKeys.feeds, queryFn: () => fetchFeedHealth(db) })
  const feed = feeds.data?.find((f) => f.account_id === account.account_id && f.balance_amount !== null) ?? null
  const run = useBudgetWrite(budgetId, (d, balance: number) => reconcileAccount(d, account.account_id, balance, today))
  function submit(balance: number | null) {
    if (balance === null) return setError('Enter the balance the bank shows.')
    run.mutate(balance, {
      onSuccess: (r) => {
        notify(r.adjustment === 0
          ? `Reconciled ${r.reconciled ?? 0} rows.`
          : `Reconciled ${r.reconciled ?? 0} rows and recorded an adjustment of ${formatCents(r.adjustment, account.currency)}.`, 'success')
        onClose()
      },
    })
  }
  return (
    <Sheet title={`Reconcile ${account.account_name}`} onClose={onClose}>
      <div className="mb-4 rounded-card bg-sunken px-4 py-3">
        <p className="text-footnote font-medium text-ink-2">Cleared balance today</p>
        <Money cents={account.cleared_balance} currency={account.currency} kind="balance" className="font-display text-title font-bold" />
      </div>
      {feed ? (
        <BankBalance budgetId={budgetId} account={account} feed={feed} today={today}
                     onUse={(cents) => { setText(centsToInput(cents)); setError(null) }} />
      ) : null}
      <Button variant="primary" size="lg" icon={<CheckIcon size={18} />} className="mb-6 w-full" disabled={run.isPending}
              onClick={() => submit(account.cleared_balance)}>
        The bank shows the same
      </Button>
      <Field label="Or the balance the bank shows" hint="The difference is recorded as a reconciliation adjustment.">
        <input className={`${inputClass} num`} inputMode="decimal" value={text} onChange={(e) => setText(e.target.value)} aria-label="Bank balance" />
      </Field>
      <ErrorText error={error} />
      <Button className="mt-3 w-full" disabled={run.isPending} onClick={() => submit(parseAmount(text))}>Reconcile to this balance</Button>
    </Sheet>
  )
}

/** The linked feed's balance, what Every Euro has on the bank's date, and the difference. */
function BankBalance({ budgetId, account, feed, today, onUse }: {
  budgetId: string; account: AccountBalance; feed: FeedHealth; today: IsoDate; onUse: (cents: number) => void
}) {
  const db = useDb()
  const type = feed.balance_type
  // the bank's date, never after today (a balance is never from the future, but clocks differ)
  const day = feed.balance_date && feed.balance_date < today ? feed.balance_date : today
  const through = dayBefore(type) ? previousDay(day) : day
  const earlier = useQuery({
    queryKey: [...registerKeys.accounts(budgetId), 'as-of', through], enabled: through !== today,
    queryFn: () => fetchAccountsAsOf(db, budgetId, through),
  })
  const here = through === today ? account : earlier.data?.find((a) => a.account_id === account.account_id)
  const bank = feed.balance_amount!
  const pending = countsPending(type)
  const label = type ? `${type}${BALANCE_TYPES[type] ? `, ${BALANCE_TYPES[type]}` : ''}` : 'type not given'
  const compared = here ? (pending ? here.working_balance : here.cleared_balance) : 0
  const difference = bank - compared
  return (
    <section aria-label="Bank balance" className="mb-4 space-y-1.5 rounded-card border border-line bg-surface px-4 py-3 text-footnote">
      <p className="flex justify-between gap-2">
        <span>The bank ({label}) on {dayLabel(day)}</span>
        <Money cents={bank} currency={account.currency} className="font-semibold" />
      </p>
      {here ? (
        <>
          <p className="flex justify-between gap-2 text-ink-2">
            <span>{pending ? `Here through ${dayLabel(through)}, uncleared rows included` : `Cleared here through ${dayLabel(through)}`}</span>
            <Money cents={compared} currency={account.currency} />
          </p>
          <Difference cents={difference} currency={account.currency} />
          {pending ? (
            <p className="text-caption text-ink-2">This balance counts pending payments, so it is compared with the rows not cleared here too.</p>
          ) : null}
          {through !== today || pending ? (
            <p className="text-caption text-ink-2">
              Using it fills in today’s cleared balance with the difference ({formatCents(account.cleared_balance + difference, account.currency)}),
              taking the rows cleared here since as right.
            </p>
          ) : null}
          <Button variant="tinted" className="mt-2 w-full" onClick={() => onUse(account.cleared_balance + difference)}>Use the bank balance</Button>
        </>
      ) : earlier.error ? <ErrorText error="The balance on the bank’s date could not be read." /> : <Skeleton className="h-5 w-full" />}
    </section>
  )
}

function Difference({ cents, currency }: { cents: number; currency: string }) {
  return (
    <p className="flex justify-between gap-2 border-t border-line pt-1.5 font-semibold">
      <span>Difference</span>
      {cents === 0 ? <span className="text-positive">None</span> : <Money cents={cents} currency={currency} kind="signed" />}
    </p>
  )
}

export function BalanceSheet({ budgetId, account, today, onClose }: {
  budgetId: string; account: AccountBalance; today: IsoDate; onClose: () => void
}) {
  const [text, setText] = useState(centsToInput(account.working_balance))
  const [error, setError] = useState<string | null>(null)
  const run = useBudgetWrite(budgetId, (db, balance: number) => setOffBudgetBalance(db, account.account_id, balance, today))
  function submit() {
    const balance = parseAmount(text)
    if (balance === null) return setError('Enter the current value.')
    run.mutate(balance, { onSuccess: onClose })
  }
  return (
    <Sheet title={`Update ${account.account_name}`} onClose={onClose}>
      <Field label="Current value" hint="The difference is recorded as a balance adjustment; the budget does not change.">
        <input className={`${inputClass} num`} inputMode="decimal" value={text} onChange={(e) => setText(e.target.value)} aria-label="Current value" />
      </Field>
      <ErrorText error={error} />
      <Button variant="primary" size="lg" className="mt-4 w-full" disabled={run.isPending} onClick={submit}>Save</Button>
    </Sheet>
  )
}

export function CloseAccountSheet({ budgetId, account, today, onClose, onClosed }: {
  budgetId: string; account: AccountBalance; today: IsoDate; onClose: () => void; onClosed: () => void
}) {
  const run = useBudgetWrite(budgetId, (db, _: null) => closeAccount(db, account.account_id, today))
  const zero = account.balance_native === 0
  return (
    <Sheet title={`Close ${account.account_name}`} onClose={onClose}>
      {zero ? (
        <>
          <p className="mb-4 text-body text-ink-2">The account disappears from pickers; its history stays.
            {account.balance_budget !== 0 ? <> Its remaining {formatCents(-account.balance_budget)} from exchange rates is
              written off {account.on_budget ? 'to Ready to Assign' : ''} as an FX adjustment.</> : null}</p>
          <Button variant="danger" className="w-full" disabled={run.isPending}
                  onClick={() => run.mutate(null, { onSuccess: () => { onClose(); onClosed() } })}>Close account</Button>
        </>
      ) : (
        <p className="text-body text-ink-2">Move the balance of <Money cents={account.balance_native} currency={account.currency} /> out first: an account closes
          at zero.</p>
      )}
    </Sheet>
  )
}
