// A transfer between two accounts of the budget (rules §5), created or edited in one
// save_transfer() call. Between an on-budget and an off-budget account the on-budget side
// carries a category; between two on-budget accounts there is none.
// A new transfer carries the client id the form generated (once the database takes one) and,
// when the database cannot be reached, waits on the phone with it like a new row
// (TransactionForm, offline/queue.ts); a kept transfer (`queued`) opens here to be changed.
import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { useDb } from '../api/db'
import { fetchTransferSides, registerKeys, saveTransfer, type TransferInput } from '../api/register'
import { enqueue, holdEntry, markAttention, newClientId, removeEntry, type QueuedTransfer } from '../offline/queue'
import { canQueue, isRefusal, KEPT_NOTICE, transferOnce } from '../offline/send'
import { KeptNote } from './TransactionForm'
import type { AccountBalance, Category, CategoryGroup } from '../api/types'
import { ArrowDown } from '../components/icons'
import { Button, ErrorText, Field, inputClass, Loading, Sheet } from '../components/ui'
import type { IsoDate } from '../lib/dates'
import { messageOf } from '../lib/errors'
import { centsToInput, parseAmount } from '../lib/money'
import { AccountSelect, CategoryPicker } from './pickers'
import { useBudgetWrite } from './useRegister'
import { useNotice } from '../components/ui'
import type { Frequency } from '../api/scheduled'
import { RepeatField, saveRepeat } from '../scheduled/parts'
import { useScheduled } from '../scheduled/useScheduled'

export function TransferForm({ budgetId, accountId, transferId, accounts, categories, groups, today, onClose, queued }: {
  budgetId: string
  /** the account the register shows; the default "from" side */
  accountId: string
  transferId: string | null
  accounts: AccountBalance[]
  categories: Category[]
  groups: CategoryGroup[]
  today: IsoDate
  onClose: () => void
  /** a transfer kept on the phone, being changed (transferId is null) */
  queued?: QueuedTransfer
}) {
  const db = useDb()
  const sides = useQuery({
    queryKey: registerKeys.transfer(budgetId, transferId ?? 'new'),
    queryFn: () => fetchTransferSides(db, transferId!),
    enabled: transferId !== null,
  })
  const [ready, setReady] = useState(transferId === null)
  const kept = queued?.input
  const [fromId, setFromId] = useState(kept?.fromAccountId ?? accountId)
  const [toId, setToId] = useState(kept?.toAccountId ?? '')
  const [amountText, setAmountText] = useState(kept ? centsToInput(kept.amount) : '')
  const [toAmountText, setToAmountText] = useState(kept?.toAmount != null ? centsToInput(kept.toAmount) : '')
  const [date, setDate] = useState(kept?.date ?? today)
  const [memo, setMemo] = useState(kept?.memo ?? '')
  const [categoryId, setCategoryId] = useState<string | null>(kept?.categoryId ?? null)
  const [error, setError] = useState<string | null>(null)
  const { notify } = useNotice()
  // a new transfer's id, for the database and the phone's queue
  const [clientId] = useState(() => queued?.id ?? newClientId())
  useEffect(() => (queued ? holdEntry(queued.id) : undefined), [queued])
  const save = useBudgetWrite(budgetId, async (d, t: TransferInput & { repeats?: Frequency | null }): Promise<{ kept: boolean }> => {
    const { repeats = null, ...transfer } = t
    if (transferId !== null) {
      await saveTransfer(d, transfer)
      return { kept: false }
    }
    try {
      await transferOnce(d, transfer, clientId)
    } catch (e) {
      if (!canQueue(e)) {
        if (queued && isRefusal(e)) void markAttention(queued.id, messageOf(e))
        throw e
      }
      try {
        await enqueue({ kind: 'transfer', id: clientId, budgetId, input: transfer, repeat: repeats })
      } catch {
        throw e
      }
      return { kept: true }
    }
    if (queued) await removeEntry(queued.id)
    // a new transfer may repeat: a schedule from its next occurrence (scheduled/parts.tsx)
    if (repeats && transferId === null) {
      await saveRepeat(d, {
        budgetId, frequency: repeats, accountId: t.fromAccountId, date: t.date, amount: -t.amount, payee: null, categoryId: t.categoryId,
        memo: t.memo, transferAccountId: t.toAccountId, transferAmount: t.toAmount,
      }, today, notify)
    }
    return { kept: false }
  })
  const [repeat, setRepeat] = useState<Frequency | null>(queued?.repeat ?? null)
  const canRepeat = useScheduled(budgetId).supported && transferId === null

  useEffect(() => {
    if (ready || !sides.data) return
    const out = sides.data.find((s) => s.amount < 0)
    const into = sides.data.find((s) => s.amount > 0)
    if (out && into) {
      setFromId(out.account_id)
      setToId(into.account_id)
      setAmountText(centsToInput(-out.amount))
      setToAmountText(centsToInput(into.amount))
      setDate(out.date)
      setMemo(out.memo ?? '')
      setCategoryId(out.category_id ?? into.category_id)
    }
    setReady(true)
  }, [ready, sides.data])

  if (!ready) {
    return (
      <Sheet title="Transfer" onClose={onClose}>
        {sides.error ? <ErrorText error={`The transfer did not load: ${messageOf(sides.error)}`} /> : <Loading rows={4} />}
      </Sheet>
    )
  }

  const from = accounts.find((a) => a.account_id === fromId)
  const to = accounts.find((a) => a.account_id === toId)
  const crossCurrency = from && to && from.currency !== to.currency
  const needsCategory = from && to && from.on_budget !== to.on_budget

  function submit() {
    const amount = parseAmount(amountText)
    const toAmount = crossCurrency ? parseAmount(toAmountText) : null
    if (!from || !to) return setError('Choose both accounts.')
    if (amount === null || amount <= 0) return setError('Enter an amount above zero.')
    if (crossCurrency && (toAmount === null || toAmount <= 0)) return setError(`Enter what arrives in ${to.currency}.`)
    setError(null)
    save.mutate({
      budgetId, transferId, date, fromAccountId: from.account_id, toAccountId: to.account_id, amount,
      toAmount: crossCurrency ? toAmount : null, categoryId: needsCategory ? categoryId : null, memo: memo.trim() || null,
      repeats: canRepeat ? repeat : null,
    }, {
      onSuccess: (r) => {
        if (r.kept) notify(KEPT_NOTICE, 'info')
        onClose()
      },
    })
  }

  return (
    <Sheet title={transferId || queued ? 'Edit transfer' : 'Transfer'} onClose={onClose}>
      <div className="space-y-4">
        {queued ? <KeptNote queued={queued} /> : null}
        <Field label="From"><AccountSelect accounts={accounts} value={fromId} onChange={setFromId} label="From account" /></Field>
        <div className="-mt-2 mb-2 flex justify-center text-muted" aria-hidden="true"><ArrowDown size={18} /></div>
        <Field label="To"><AccountSelect accounts={accounts} value={toId} exclude={fromId} onChange={setToId} label="To account" /></Field>
        <Field label={`Amount${from ? ` (${from.currency})` : ''}`}>
          <input className={`${inputClass} num font-display text-title font-bold`} inputMode="decimal" value={amountText} placeholder="0.00" aria-label="Transfer amount"
                 onChange={(e) => setAmountText(e.target.value)} />
        </Field>
        {crossCurrency ? (
          <Field label={`Arrives (${to!.currency})`}>
            <input className={`${inputClass} num`} inputMode="decimal" value={toAmountText} placeholder="0.00" aria-label="Amount arriving"
                   onChange={(e) => setToAmountText(e.target.value)} />
          </Field>
        ) : null}
        {needsCategory ? (
          <Field label="Category" hint="Money leaving the budget is spending; money coming in is income or a refund.">
            <CategoryPicker categories={categories} groups={groups} value={categoryId} onChange={setCategoryId} />
          </Field>
        ) : null}
        <Field label="Date">
          <input type="date" className={inputClass} value={date} max={today} onChange={(e) => setDate(e.target.value)} aria-label="Date" />
        </Field>
        {canRepeat ? <RepeatField value={repeat} onChange={setRepeat} date={date} today={today} /> : null}
        <Field label="Memo"><input className={inputClass} value={memo} onChange={(e) => setMemo(e.target.value)} aria-label="Memo" /></Field>
        <ErrorText error={error} />
        <Button variant="primary" size="lg" className="w-full" disabled={save.isPending} onClick={submit}>
          {save.isPending ? 'Saving…' : 'Save transfer'}
        </Button>
      </div>
    </Sheet>
  )
}
