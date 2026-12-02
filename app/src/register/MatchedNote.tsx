// The edit sheet's note on a row the bank's payment joined (docs/bank-sync.md §4 "Rows the app
// wrote meet the bank's"): a row typed by hand or entered by a schedule that a pending or booked
// bank row met (source_ref.matched, read as v_transactions' `matched`). It says what the person
// entered and what the bank sent, and "Not the same payment" (unmatch_transaction, a second tap
// confirms) gives the entry back as typed and makes the bank's payment a row of its own, which
// then waits on the review list. A reconciled row keeps its match.
import { useState } from 'react'
import { unmatchTransaction } from '../api/register'
import type { RegisterRow } from '../api/types'
import { LinkIcon } from '../components/icons'
import { Button, Money, useNotice } from '../components/ui'
import { dayLabel } from '../lib/dates'
import { useBudgetWrite } from './useRegister'

export function MatchedNote({ budgetId, row, onSeparated }: {
  budgetId: string
  row: RegisterRow
  /** after "Not the same payment" went through */
  onSeparated: () => void
}) {
  const { notify } = useNotice()
  const [confirm, setConfirm] = useState(false)
  const separate = useBudgetWrite(budgetId, (db, r: RegisterRow) => unmatchTransaction(db, r.id, r.version))
  const m = row.matched
  if (!m) return null
  const pending = row.bank_status === 'pending'
  return (
    <div className="rounded-card bg-sunken px-4 py-3" data-testid="matched-note">
      <div className="flex items-start gap-3">
        <span className="grid size-8 shrink-0 place-items-center rounded-full bg-accent-soft text-accent-ink"><LinkIcon size={16} /></span>
        <div className="min-w-0 flex-1">
          <p className="text-body font-semibold">{pending ? 'The bank\'s pending payment' : 'The bank\'s payment'} joined your entry</p>
          <p className="mt-0.5 text-footnote text-ink-2">
            You entered <Money cents={Math.abs(m.amount)} currency={row.account_currency} /> on {dayLabel(m.date)}; the bank
            sent <Money cents={Math.abs(m.bank_amount)} currency={row.account_currency} />
            {row.date !== m.date ? <> on {dayLabel(row.date)}</> : null}.
          </p>
        </div>
      </div>
      {row.cleared === 'reconciled' ? (
        <p className="mt-2 text-caption text-ink-2">It is reconciled, so it stays as it is.</p>
      ) : (
        <>
          <Button size="sm" className="mt-3 w-full" disabled={separate.isPending}
                  onClick={() => (confirm ? separate.mutate(row, {
                    onSuccess: () => {
                      notify('Separated: the bank\'s payment is a row of its own; approve it on Review.', 'success')
                      onSeparated()
                    },
                  }) : setConfirm(true))}>
            {separate.isPending ? 'Separating…' : confirm ? 'Tap again to separate them' : 'Not the same payment'}
          </Button>
          {confirm ? (
            <p className="mt-1.5 text-caption text-ink-2">Your entry goes back to how you typed it, and the bank&rsquo;s payment
              becomes a row of its own on Review.</p>
          ) : null}
        </>
      )}
    </div>
  )
}
