// Add or edit a row by hand: date, payee, category, outflow or inflow, memo, cleared. A transfer
// side and a split hand over to their own editors for what only those may change: a transfer's
// accounts, amount and date (save_transfer), a split's lines, amount and date (save_split).
// Splitting (rules §6), as in YNAB: the category picker's first entry is "Split…", and "Split
// across categories" sits under the save button. A saved plain row opens the split sheet
// (onSplit). A new row is split in the form itself (SplitLines in place of the category) and
// saved in two steps, since no one writer adds a split: add_transaction without a category,
// then save_split with the lines. When the second step fails the row stays saved (Uncategorised,
// so the review list shows it), the form says so with the reason and keeps the lines open with
// the row's other fields locked; trying again only repeats save_split for the row already added,
// so a retry never adds it twice. A saved split lists its lines' categories and amounts.
// Renaming the payee of an imported row offers "Always rename rows like this" (bank-sync.md §5).
// Transfers live in the payee field, as in YNAB (PayeeField.tsx; bank-sync.md §7 "Transfers in the
// payee field"): "Transfer to/from <account>" makes the row a transfer. The category then follows
// the other account (rules §5): "No category needed" between two on-budget accounts, the on-budget
// side's category when one is off-budget. A saved row is linked to a row there or gets a new other
// side (TransferMatch, set_transfer): its own changes are saved first (update_transaction), and the
// rows offered are those for the amount and date the form has; a retry after the link failed goes
// on from the version that save left. A new row adds both sides (save_transfer, kept on the phone
// offline as the Transfer sheet's are); an add already kept offline offers no transfers (it may be
// in already). An ordinary payee for a transfer side ends the transfer (undo_transfer: its other
// side goes unless the bank sent it), then saves the row as usual, without the "(dated …)" note.
// A plain row of a foreign-currency account shows its budget-currency amount and the rate, and
// can take a budget-currency amount by hand, for example the bank's own conversion (rules §12).
// Offline (data-model.md §4 "Offline adds"): a new row, a new split, carries the client id the
// form generated when it opened, once the database takes one; if the database cannot be reached
// the form closes as if saved and the add waits on the phone (offline/queue.ts) with that id, so
// sending it later, or again, adds it once. A split whose row went in but whose lines did not
// waits the same way (the row again is the same row, then the lines). A queued add opened from
// its register row (`queued`) starts from what was kept and, saved, is sent at once with its id:
// in, it leaves the phone; refused, it stays with the database's words; still offline, it is
// kept again in its place in the order. Edits and deletes are never kept (they carry versions).
// A row the bank's payment joined (bank-sync.md §4 "Rows the app wrote meet the bank's") shows
// MatchedNote above Delete, with "Not the same payment".
import { useMutation } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useDb } from '../api/db'
import {
  deleteTransaction, saveSplit, setTransfer, stateOf, undoTransfer, updateTransaction, type SplitLineInput, type TransactionInput,
  type TransferInput, type UndoTransferResult,
} from '../api/register'
import { alwaysRename } from '../api/review'
import type { AccountBalance, Category, CategoryGroup, Payee, RegisterRow } from '../api/types'
import { CloudOffIcon, SplitIcon, TransferIcon } from '../components/icons'
import { Banner, Button, Check, ErrorText, Field, inputClass, Money, Segmented, Sheet, useNotice } from '../components/ui'
import { useInvalidateBudget } from '../budget/useBudget'
import { isNetworkError, messageOf } from '../lib/errors'
import { RuleOptions, type RuleChoice } from '../review/RuleOptions'
import type { IsoDate } from '../lib/dates'
import { formatRate } from '../api/accounts'
import { centsToInput, formatCents, parseAmount } from '../lib/money'
import { remember } from '../lib/storage'
import { MatchedNote } from './MatchedNote'
import { AccountSelect, CategoryPicker } from './pickers'
import { blankLine, firstLines, lineInputs, linesError, SplitLines, type DraftLine } from './SplitEditor'
import { enqueue, holdEntry, markAttention, newClientId, removeEntry, type QueuedTransaction } from '../offline/queue'
import { addOnce, canQueue, isRefusal, KEPT_NOTICE, transferOnce } from '../offline/send'
import { PayeeField, TransferMatch, type MatchChoice } from './PayeeField'
import { useBudgetWrite } from './useRegister'
import type { Frequency } from '../api/scheduled'
import { RepeatField, saveRepeat } from '../scheduled/parts'
import { useScheduled } from '../scheduled/useScheduled'

export interface FormProps {
  budgetId: string
  account: AccountBalance
  accounts: AccountBalance[]
  categories: Category[]
  groups: CategoryGroup[]
  payees: Payee[]
  today: IsoDate
  /** null: a new row */
  row: RegisterRow | null
  /** a new row's first values in place of the blank ones (a quick-add link, quickadd/) */
  prefill?: Partial<TransactionInput>
  onClose: () => void
  onSplit?: (row: RegisterRow) => void
  onTransfer?: (row: RegisterRow) => void
  /** the budget's currency; a row of an account in another one shows both amounts */
  budgetCurrency?: string
  /** the row's budget-currency amount was set by hand */
  overridden?: boolean
  /** a new row may go to another account than `account` (the floating "+ Transaction") */
  pickAccount?: boolean
  /** an add kept on the phone, being changed: the form starts from it and sends it with its client id */
  queued?: QueuedTransaction
}

/** A kept split's lines as the form edits them. */
const draftsOf = (lines: SplitLineInput[]): DraftLine[] => lines.map((l) => blankLine({
  text: centsToInput(Math.abs(l.amount)), categoryId: l.category_id, transferAccountId: l.transfer_account_id ?? '', memo: l.memo ?? '',
  transferOpen: l.transfer_account_id !== null,
}))

/** A memo without the "(dated …)" note linking a transfer added (rules §5); null when nothing is left. */
export const withoutDatedNote = (memo: string | null) => memo?.replace(/\s*\(dated \d{4}-\d{2}-\d{2}\)$/, '') || null

/** `value`, once it has stayed the same for `ms`. */
function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return settled
}

/** The account a new row was last added to, per budget, on this device. */
export const lastAccountKey = (budgetId: string) => `last-account:${budgetId}`

export function TransactionForm({ budgetId, account, accounts, categories, groups, payees, today, row, prefill, onClose, onSplit,
  onTransfer, budgetCurrency = 'EUR', overridden = false, pickAccount = false, queued }: FormProps) {
  const start: TransactionInput = row ? stateOf(row) : {
    accountId: account.account_id, date: today, amount: 0, payee: null, categoryId: null, memo: null, cleared: 'uncleared',
    approved: true, ...prefill, ...queued?.input,
  }
  const [accountId, setAccountId] = useState(start.accountId)
  const [date, setDate] = useState(start.date)
  const [payee, setPayee] = useState(start.payee ?? '')
  const [categoryId, setCategoryId] = useState(start.categoryId)
  const [inflow, setInflow] = useState(start.amount > 0)
  const [amountText, setAmountText] = useState(start.amount === 0 ? '' : centsToInput(Math.abs(start.amount)))
  const [memo, setMemo] = useState(start.memo ?? '')
  const [cleared, setCleared] = useState(start.cleared)
  const [error, setError] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  // null: keep (or reprice) the stored budget-currency amount
  const [budgetText, setBudgetText] = useState<string | null>(null)
  const [rule, setRule] = useState<RuleChoice>({ always: false, categoryId: null, autoApprove: false })
  // the rule's category follows the form's until the rule's own picker is used
  const [ruleCategoryChosen, setRuleCategoryChosen] = useState(false)
  const { notify } = useNotice()
  const raw = row?.bank_payee_raw ?? null
  // a new row being split: its lines (null: one category)
  const [lines, setLines] = useState<DraftLine[] | null>(queued?.lines ? draftsOf(queued.lines) : null)
  // a new row's id, for the database and for the phone's queue (offline/)
  const [clientId] = useState(() => queued?.id ?? newClientId())
  // a kept add open here is not sent by the queue meanwhile: this form sends it
  useEffect(() => (queued ? holdEntry(queued.id) : undefined), [queued])
  // the row add_transaction made when save_split then failed: a retry splits this one
  const created = useRef<string | null>(null)
  const [createdId, setCreatedId] = useState<string | null>(null)
  const splitRef = useRef<HTMLElement>(null)
  const splitting = lines !== null
  const locked = createdId !== null
  const db = useDb()
  const invalidate = useInvalidateBudget(budgetId)
  // a new row may repeat (a schedule from its next occurrence), once the database has schedules
  const [repeat, setRepeat] = useState<Frequency | null>(queued?.repeat ?? null)
  const canRepeat = useScheduled(budgetId).supported && row === null
  // the payee field's transfer: the other account (null: an ordinary payee), the row there that
  // becomes its other side (null: a new one; undefined until they load), and across currencies
  // what moves there
  const [transferTo, setTransferTo] = useState<string | null>(row?.transfer_id ? row.transfer_account_id : null)
  const [match, setMatch] = useState<MatchChoice | undefined>(undefined)
  const [otherAmountText, setOtherAmountText] = useState('')
  // what a link saved before set_transfer, so a retry starts from there
  const linkSaved = useRef<{ version: number; state: TransactionInput } | null>(null)

  /** Keeps the add on the phone when the database cannot be reached; rejects with `e` when nothing can be kept. */
  const keep = async (e: unknown, input: TransactionInput, splitLines: SplitLineInput[] | null, repeats: Frequency | null) => {
    try {
      await enqueue({ kind: 'transaction', id: clientId, budgetId, input, lines: splitLines, repeat: repeats })
    } catch {
      throw e
    }
  }
  /** A kept add the database refused again: it stays, with the new words. */
  const refused = (e: unknown) => {
    if (queued && isRefusal(e)) void markAttention(queued.id, messageOf(e))
  }
  const save = useBudgetWrite(budgetId, async (db, { input, always, repeats = null }: { input: TransactionInput; always: RuleChoice | null; repeats?: Frequency | null }) => {
    if (row) {
      await updateTransaction(db, row.id, row.version, input)
      const changed = always && raw && input.payee
        ? await alwaysRename(db, budgetId, raw, input.payee, always.categoryId, always.autoApprove)
        : null
      return { changed, kept: false }
    }
    try {
      await addOnce(db, input, clientId)
    } catch (e) {
      if (!canQueue(e)) {
        refused(e)
        throw e
      }
      await keep(e, input, null, repeats)
      return { changed: null, kept: true }
    }
    if (queued) await removeEntry(queued.id)
    if (repeats) await saveRepeat(db, { ...input, budgetId, frequency: repeats }, today, notify)
    return { changed: null, kept: false }
  })
  const remove = useBudgetWrite(budgetId, (db, r: RegisterRow) => deleteTransaction(db, r.id, r.version))
  // the row becomes a transfer with `to`: a saved row is linked or gets a new other side (its own
  // date, amount, account, memo and cleared state saved first when they changed); a new row adds
  // both sides at once, kept on the phone when the database cannot be reached
  const link = useBudgetWrite(budgetId, async (db, { input, to, partner, categoryId: transferCategory, otherAmount, repeats = null }: {
    input: TransactionInput; to: string; partner: MatchChoice; categoryId: string | null; otherAmount: number | null; repeats?: Frequency | null
  }): Promise<{ created: boolean; kept: boolean }> => {
    if (row) {
      const was = linkSaved.current?.state ?? stateOf(row)
      let version = linkSaved.current?.version ?? row.version
      if (input.date !== was.date || input.amount !== was.amount || input.accountId !== was.accountId || input.memo !== was.memo
          || input.cleared !== was.cleared) {
        const state = { ...was, date: input.date, amount: input.amount, accountId: input.accountId, memo: input.memo, cleared: input.cleared }
        version = await updateTransaction(db, row.id, version, state)
        linkSaved.current = { version, state }
      }
      const r = await setTransfer(db, {
        txnId: row.id, version, accountId: to, partnerId: partner, categoryId: transferCategory, otherAmount: partner === null ? otherAmount : null,
      })
      return { created: r.created, kept: false }
    }
    const abs = Math.abs(input.amount)
    const outflow = input.amount < 0
    const t: TransferInput = {
      budgetId, transferId: null, date: input.date, memo: input.memo, categoryId: transferCategory,
      fromAccountId: outflow ? input.accountId : to, toAccountId: outflow ? to : input.accountId,
      amount: outflow ? abs : otherAmount ?? abs, toAmount: otherAmount === null ? null : outflow ? otherAmount : abs,
    }
    try {
      await transferOnce(db, t, clientId)
    } catch (e) {
      if (!canQueue(e)) {
        refused(e)
        throw e
      }
      try {
        await enqueue({ kind: 'transfer', id: clientId, budgetId, input: t, repeat: repeats })
      } catch {
        throw e
      }
      return { created: true, kept: true }
    }
    if (queued) await removeEntry(queued.id)
    if (repeats) {
      await saveRepeat(db, {
        budgetId, frequency: repeats, accountId: t.fromAccountId, date: t.date, amount: -t.amount, payee: null, categoryId: t.categoryId,
        memo: t.memo, transferAccountId: t.toAccountId, transferAmount: t.toAmount,
      }, today, notify)
    }
    return { created: true, kept: false }
  })
  // a transfer side given an ordinary payee: the transfer ends, then the row is saved as usual with
  // the version and date undo_transfer returned; when that second step fails the row is a plain
  // row already, which the notice says
  const end = useBudgetWrite(budgetId, async (db, input: TransactionInput): Promise<{ undone: UndoTransferResult; failed: string | null }> => {
    const undone = await undoTransfer(db, row!.id, row!.version)
    try {
      await updateTransaction(db, row!.id, undone.version, {
        ...input, date: undone.date, amount: row!.amount, accountId: row!.account_id, memo: withoutDatedNote(input.memo),
      })
    } catch (e) {
      return { undone, failed: messageOf(e) }
    }
    return { undone, failed: null }
  })
  // a new split: the row without a category, then its lines; the row is added once however often this runs
  const addSplit = useMutation({
    mutationFn: async ({ input, splitLines }: { input: TransactionInput; splitLines: SplitLineInput[] }): Promise<{ kept: boolean }> => {
      if (created.current === null) {
        try {
          created.current = await addOnce(db, input, clientId)
        } catch (e) {
          if (!canQueue(e)) {
            refused(e)
            throw e
          }
          await keep(e, input, splitLines, null)
          return { kept: true }
        }
        setCreatedId(created.current)
        remember(lastAccountKey(budgetId), input.accountId)
      }
      try {
        await saveSplit(db, created.current, splitLines)
      } catch (e) {
        // the row is in under the client id: the queue sends the rest (the same row again, then the lines)
        if (created.current === clientId && canQueue(e)) {
          await keep(e, input, splitLines, null)
          return { kept: true }
        }
        // the row is in either way: a kept add is not needed any more
        if (queued) void removeEntry(queued.id)
        throw e
      }
      if (queued) await removeEntry(queued.id)
      return { kept: false }
    },
    onSettled: () => invalidate(),
    onError: (e) => notify(created.current ? 'Saved, but without its split.' : messageOf(e), 'error'),
  })
  useEffect(() => {
    if (splitting) splitRef.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' })
  }, [splitting])

  const target = accounts.find((a) => a.account_id === accountId) ?? account
  const isTransfer = row?.transfer_id != null
  const isSplit = row?.is_split === true
  const other = transferTo !== null ? accounts.find((a) => a.account_id === transferTo) ?? null : null
  // the row's transfer as it was saved; a new one (another account, or a row that was not one); its end
  const sameTransfer = isTransfer && transferTo === row!.transfer_account_id
  const linking = transferTo !== null && !sameTransfer
  const ending = isTransfer && transferTo === null
  // a transfer between an on-budget and an off-budget account: its on-budget side has a category
  const oneOff = other !== null && other.on_budget !== target.on_budget
  // a transfer between two on-budget accounts, a split and an off-budget row carry no category; a
  // new on/off-budget transfer takes one, even chosen on its off-budget side (it goes on the other)
  const categoryAllowed = transferTo === null ? target.on_budget && !isSplit : sameTransfer ? target.on_budget && oneOff : oneOff
  const moneyLocked = isTransfer || isSplit
  // an imported row whose payee is being renamed may make the rename a rule
  const renamed = raw !== null && transferTo === null && payee.trim() !== '' && payee.trim() !== (row?.payee_name ?? '')
  const ruleCategorises = target.on_budget && !isSplit && !isTransfer
  const ruleCategory = ruleCategoryChosen ? rule.categoryId : categoryAllowed ? categoryId : null
  const shownRule: RuleChoice = { ...rule, categoryId: ruleCategory, autoApprove: rule.autoApprove && ruleCategory !== null }
  // update_transaction takes an override on a plain row only; a transfer's goes with save_transfer
  const foreign = row !== null && target.currency !== budgetCurrency
  const canOverride = foreign && !moneyLocked
  // a saved split is edited in its own sheet; transfers, starting balances and adjustments are never split
  const canSplitRow = row !== null && !isSplit && !isTransfer && transferTo === null && row.kind === 'normal' && onSplit !== undefined
  const busy = save.isPending || addSplit.isPending || link.isPending || end.isPending
  // the rows TransferMatch offers follow the form's amount and date once typing settles
  const typedAmount = parseAmount(amountText)
  const matchAmount = useSettled(row && typedAmount !== null && typedAmount > 0 && (inflow ? typedAmount : -typedAmount) !== row.amount
    ? (inflow ? typedAmount : -typedAmount) : null, 400)
  const matchDate = useSettled(row && date && date !== row.date ? date : null, 400)
  const sign: 1 | -1 = inflow ? 1 : -1
  const splitTotal = Math.max(0, parseAmount(amountText) ?? 0) * sign
  const startSplit = () => setLines(firstLines(Math.abs(parseAmount(amountText) ?? 0) || null, categoryAllowed ? categoryId : null))
  const chooseAccount = (id: string) => {
    setAccountId(id)
    // a line never transfers to the row's own account, nor does the row
    setLines((ls) => ls?.map((l) => (l.transferAccountId === id ? { ...l, transferAccountId: '' } : l)) ?? null)
    if (id === transferTo) setTransferTo(null)
  }
  const choosePayee = (v: { payee: string; transferTo: string | null }) => {
    setPayee(v.payee)
    if (v.transferTo === transferTo) return
    setTransferTo(v.transferTo)
    setMatch(undefined)
    setOtherAmountText('')
    if (v.transferTo !== null) setLines(null)
  }

  function submit() {
    const abs = parseAmount(amountText)
    if (abs === null || abs < 0) {
      setError('Enter the amount as a positive number; choose outflow or inflow above.')
      return
    }
    if (!date) {
      setError('Choose a date.')
      return
    }
    if (!accountId) {
      setError('Choose an account.')
      return
    }
    let amountBudget: number | null = null
    if (canOverride && budgetText !== null) {
      const eur = parseAmount(budgetText)
      if (eur === null || eur < 0) {
        setError(`Enter the ${budgetCurrency} amount as a positive number; it takes the direction above.`)
        return
      }
      amountBudget = inflow ? eur : -eur
    }
    if (lines) {
      const problem = linesError(lines, splitTotal, sign)
      if (problem) {
        setError(problem)
        return
      }
      setError(null)
      addSplit.mutate({
        input: {
          accountId, date, amount: inflow ? abs : -abs, payee: payee.trim() || null, categoryId: null, memo: memo.trim() || null,
          cleared, approved: true,
        },
        splitLines: lineInputs(lines, sign, accounts, accountId),
      }, {
        onSuccess: ({ kept }) => {
          if (kept) notify(KEPT_NOTICE, 'info')
          onClose()
        },
      })
      return
    }
    setError(null)
    const input: TransactionInput = {
      accountId, date, amount: inflow ? abs : -abs, payee: payee.trim() || null,
      categoryId: categoryAllowed ? categoryId : null, memo: memo.trim() || null, cleared, approved: true,
      ...(amountBudget !== null ? { amountBudget } : {}),
    }
    if (linking) {
      if (!other) return setError('Choose the account the money moves to or from.')
      let otherAmount: number | null = null
      if (other.currency !== target.currency && (row === null || match === null)) {
        const moved = parseAmount(otherAmountText)
        if (moved === null || moved <= 0) {
          return setError(`Enter what ${inflow ? 'leaves' : 'arrives in'} ${other.account_name}, in ${other.currency}.`)
        }
        otherAmount = moved
      }
      if (row && match === undefined) return setError(`The rows in ${other.account_name} are still loading.`)
      link.mutate({
        input, to: other.account_id, partner: match ?? null, categoryId: oneOff ? categoryId : null, otherAmount,
        repeats: canRepeat ? repeat : null,
      }, {
        onSuccess: ({ created, kept }) => {
          if (kept) notify(KEPT_NOTICE, 'info')
          else if (row) {
            notify(created ? `Saved as a transfer; its other side was added to ${other.account_name}.`
              : `Saved as a transfer with the ${other.account_name} row.`, 'success')
          }
          if (!row) remember(lastAccountKey(budgetId), accountId)
          onClose()
        },
      })
      return
    }
    if (ending) {
      const from = row!.transfer_account_name ?? 'the other account'
      end.mutate(input, {
        onSuccess: ({ undone, failed }) => {
          if (failed) notify(`The transfer is undone, but the rest was not saved: ${failed.replace(/\.?$/, '.')}`, 'error')
          else {
            notify(undone.partner_deleted ? `Transfer undone; its other side in ${from} was removed.`
              : `Transfer undone; the ${from} row stays as a row of its own.`, 'success')
          }
          onClose()
        },
      })
      return
    }
    const always = renamed && shownRule.always
      ? { ...shownRule, categoryId: ruleCategorises ? shownRule.categoryId : null, autoApprove: ruleCategorises && shownRule.autoApprove }
      : null
    save.mutate({
      input,
      always,
      repeats: canRepeat && !splitting ? repeat : null,
    }, {
      onSuccess: ({ changed, kept }) => {
        if (kept) notify(KEPT_NOTICE, 'info')
        else if (changed !== null) {
          notify(changed === 0 ? 'Saved, with a rule for later imports.' : `Saved; the rule changed ${changed} waiting row${changed === 1 ? '' : 's'}.`, 'success')
        }
        if (!row) remember(lastAccountKey(budgetId), accountId)
        onClose()
      },
    })
  }

  const accountField = (
    <Field label="Account">
      <AccountSelect accounts={accounts} value={accountId} onChange={chooseAccount} label="Account" disabled={locked} />
    </Field>
  )
  return (
    <Sheet title={row || queued ? 'Edit transaction' : 'Add transaction'} onClose={onClose}>
      <div className="space-y-4">
        {queued ? <KeptNote queued={queued} /> : null}
        {row?.cleared === 'reconciled' ? (
          <Banner tone="caution" role="alert">
            This row is reconciled: the bank confirmed this balance. Changing it is recorded in the history.
          </Banner>
        ) : null}
        {sameTransfer ? (
          <div className="flex items-center justify-between gap-3 rounded-card bg-sunken px-4 py-3 text-body">
            <span className="flex items-center gap-2"><TransferIcon size={18} className="text-ink-2" />
              Transfer {row!.amount < 0 ? 'to' : 'from'} {row!.transfer_account_name ?? 'another account'}</span>
            {onTransfer ? <Button size="sm" variant="tinted" onClick={() => onTransfer(row!)}>Edit transfer</Button> : null}
          </div>
        ) : null}
        {!row && (pickAccount || queued) ? accountField : null}
        {locked ? (
          <Banner tone="caution" role="alert">
            <p className="font-semibold">Saved, but without its split</p>
            <p className="mt-0.5 text-footnote text-ink-2">
              {addSplit.error ? `${isNetworkError(addSplit.error) ? 'The server could not be reached.' : messageOf(addSplit.error)} ` : ''}
              The transaction is in the register as Uncategorised. Save the split again, or close and split it later from the register.
            </p>
          </Banner>
        ) : null}
        <Segmented label="Direction" value={inflow ? 'in' : 'out'} disabled={moneyLocked || locked} onChange={(v) => setInflow(v === 'in')}
                   options={[{ value: 'out', label: 'Outflow' }, { value: 'in', label: 'Inflow' }]} />
        <Field label="Amount">
          <input className={`${inputClass} num min-h-14 font-display text-title font-bold ${inflow ? 'text-positive' : ''}`}
                 inputMode="decimal" value={amountText} disabled={moneyLocked || locked} placeholder="0.00"
                 aria-label="Amount" onChange={(e) => setAmountText(e.target.value)} />
        </Field>
        {foreign && row ? (
          <div className="rounded-card bg-sunken px-4 py-3 text-footnote" data-testid="fx-detail">
            <p className="flex justify-between gap-2">
              <span>In {budgetCurrency}{overridden ? ' (set by hand)' : ''}</span>
              <span className="num font-semibold">{formatCents(row.amount_budget, budgetCurrency)}</span>
            </p>
            <p className="mt-0.5 text-caption text-ink-2">
              {row.fx_rate_micro
                ? `At 1 ${budgetCurrency} = ${formatRate(row.fx_rate_micro)} ${row.account_currency}${overridden ? ' (implied by the amount set)' : ', the ECB rate of the day'}.`
                : 'No rate recorded.'}
              {overridden ? ' A changed amount goes back to the ECB rate.' : ' A changed amount or date takes the rate of its date.'}
            </p>
            {canOverride ? (budgetText === null ? (
              <Button size="sm" className="mt-2" onClick={() => setBudgetText(centsToInput(Math.abs(row.amount_budget)))}>
                Override {budgetCurrency} amount
              </Button>
            ) : (
              <div className="mt-2">
                <Field label={`${budgetCurrency} amount`} hint="For example the amount the bank converted it to. It replaces the ECB conversion for this row.">
                  <input className={inputClass} inputMode="decimal" value={budgetText} aria-label={`${budgetCurrency} amount`}
                         onChange={(e) => setBudgetText(e.target.value)} />
                </Field>
                <Button variant="ghost" size="sm" className="mt-1" onClick={() => setBudgetText(null)}>Keep the stored amount</Button>
              </div>
            )) : null}
          </div>
        ) : null}
        {/* not a <label>: a tap on it would press the transfer button the field becomes */}
        <div>
          <span className="mb-1.5 block text-footnote font-medium text-ink-2">Payee</span>
          <PayeeField value={{ payee, transferTo }} onChange={choosePayee} payees={payees} accounts={accounts} ownAccountId={accountId}
                      outflow={!inflow} disabled={locked} transfers={!queued} />
        </div>
        {raw !== null ? <p className="-mt-2.5 text-caption text-ink-2">The bank says: {raw}</p> : null}
        {linking && other && row ? (
          <TransferMatch budgetId={budgetId} row={row} account={other} outflow={!inflow} amount={matchAmount} date={matchDate}
                         value={match} onChange={setMatch}
                         otherAmount={otherAmountText} onOtherAmount={setOtherAmountText} />
        ) : linking && other ? (
          <div className="space-y-3">
            {other.currency !== target.currency ? (
              <Field label={`${inflow ? 'Leaves' : 'Arrives'} (${other.currency})`}>
                <input className={`${inputClass} num`} inputMode="decimal" placeholder="0.00" value={otherAmountText}
                       aria-label={`Amount in ${other.currency}`} onChange={(e) => setOtherAmountText(e.target.value)} />
              </Field>
            ) : null}
            <p className="text-caption text-ink-2">Saving adds the other side in {other.account_name}.</p>
          </div>
        ) : null}
        {ending ? (
          <p className="text-caption text-ink-2" role="status">
            Saving undoes the transfer with {row!.transfer_account_name ?? 'the other account'}. Its other side goes too, unless the bank sent it.
          </p>
        ) : null}
        {renamed ? (
          <RuleOptions raw={raw} value={shownRule} categories={categories} groups={groups}
                       onChange={(next) => {
                         if (next.categoryId !== shownRule.categoryId) setRuleCategoryChosen(true)
                         setRule(next)
                       }}
                       canCategorise={ruleCategorises} />
        ) : null}
        {splitting ? (
          <section ref={splitRef} aria-label="Split" className="scroll-mt-2 space-y-3">
            <div className="flex items-center justify-between gap-3">
              <h3 className="flex min-w-0 items-center gap-2 text-body font-semibold">
                <SplitIcon size={18} className="shrink-0 text-ink-2" />Split across categories
              </h3>
              {!locked ? <Button variant="ghost" size="sm" className="shrink-0" onClick={() => setLines(null)}>Undo split</Button> : null}
            </div>
            <SplitLines lines={lines} onChange={setLines} total={splitTotal} sign={sign} accountId={accountId} accounts={accounts}
                        categories={categories} groups={groups} currency={target.currency} disabled={addSplit.isPending} />
          </section>
        ) : categoryAllowed ? (
          <Field label={transferTo !== null && !target.on_budget ? `Category (in ${other?.account_name ?? 'the other account'})` : 'Category'}
                 hint={transferTo !== null ? 'Money leaving the budget is spending; money coming in is income or a refund.' : undefined}>
            <CategoryPicker categories={categories} groups={groups} value={categoryId} onChange={setCategoryId}
                            onSplit={transferTo !== null ? undefined : row === null ? startSplit : canSplitRow ? () => onSplit!(row) : undefined} />
          </Field>
        ) : transferTo !== null && target.on_budget && other?.on_budget ? (
          <div className="flex items-center justify-between gap-3 text-body">
            <span className="text-footnote font-medium text-ink-2">Category</span>
            <span className="text-ink-2" data-testid="no-category">No category needed</span>
          </div>
        ) : null}
        {isSplit ? (
          <div className="rounded-card bg-sunken px-4 py-3 text-footnote" data-testid="split-lines">
            <div className="flex items-center justify-between gap-3">
              <span className="flex items-center gap-2 font-semibold"><SplitIcon size={18} className="shrink-0 text-ink-2" />
                Split into {row!.lines?.length ?? 0} lines</span>
              {onSplit ? <Button size="sm" variant="tinted" onClick={() => onSplit(row!)}>Edit split</Button> : null}
            </div>
            <ul className="mt-2 space-y-1">
              {(row!.lines ?? []).map((l) => (
                <li key={l.id} className="flex justify-between gap-3">
                  <span className="min-w-0 truncate">{l.category_name ?? (l.transfer_id
                    ? `${l.amount < 0 ? 'To' : 'From'} ${l.transfer_account_name ?? 'another account'}` : 'Uncategorised')}</span>
                  <Money cents={l.amount} currency={row!.account_currency} kind="flow" className="shrink-0" />
                </li>
              ))}
            </ul>
            <p className="mt-2 text-caption text-ink-2">Its lines, amount and date change in the split.</p>
          </div>
        ) : null}
        <Field label="Date">
          <input type="date" className={inputClass} value={date} max={today} disabled={moneyLocked || locked}
                 onChange={(e) => setDate(e.target.value)} aria-label="Date" />
        </Field>
        {canRepeat && !splitting ? <RepeatField value={repeat} onChange={setRepeat} date={date} today={today} /> : null}
        <Field label="Memo">
          <input className={inputClass} value={memo} disabled={locked} onChange={(e) => setMemo(e.target.value)} aria-label="Memo" />
        </Field>
        {row && !moneyLocked ? accountField : null}
        <Check checked={cleared !== 'uncleared'} disabled={cleared === 'reconciled' || locked}
               onChange={(e) => setCleared(e.target.checked ? 'cleared' : 'uncleared')} label="Cleared (it shows on the bank statement)" />
        <ErrorText error={error} />
        <Button variant="primary" size="lg" className="w-full" disabled={busy} onClick={submit}>
          {busy ? 'Saving…' : locked ? 'Save split' : row || queued ? 'Save' : 'Add'}
        </Button>
        {canSplitRow ? (
          <Button className="w-full" icon={<SplitIcon size={18} />} onClick={() => onSplit!(row!)}>Split across categories</Button>
        ) : row === null && !splitting && categoryAllowed && transferTo === null ? (
          <Button className="w-full" icon={<SplitIcon size={18} />} onClick={startSplit}>Split across categories</Button>
        ) : null}
        {row?.matched ? <MatchedNote budgetId={budgetId} row={row} onSeparated={onClose} /> : null}
        {row ? (
          <Button variant="ghost" className="w-full text-negative hover:text-negative" disabled={remove.isPending}
                  onClick={() => (confirmDelete ? remove.mutate(row, { onSuccess: onClose }) : setConfirmDelete(true))}>
            {confirmDelete ? 'Tap again to delete' : 'Delete'}
          </Button>
        ) : null}
        {row && confirmDelete && isTransfer ? (
          <p className="-mt-2 text-center text-caption text-ink-2">Its other side goes too, unless the bank sent it.</p>
        ) : null}
      </div>
    </Sheet>
  )
}

/** The top of a kept add's form: where it stands, and what saving does. */
export function KeptNote({ queued }: { queued: { state: 'waiting' | 'attention'; error: string | null } }) {
  if (queued.state === 'attention') {
    return (
      <Banner tone="negative" role="alert">
        <p className="font-semibold">The budget did not take it</p>
        <p className="mt-0.5 text-footnote text-ink-2">{queued.error ? `${queued.error.replace(/\.?$/, '.')} ` : ''}Change it and save to send it again.</p>
      </Banner>
    )
  }
  return (
    <div className="flex items-start gap-3 rounded-card bg-sunken px-4 py-3 text-body">
      <CloudOffIcon size={18} className="mt-0.5 text-ink-2" />
      <p className="min-w-0 flex-1">
        <span className="font-semibold">Saved on this phone, not in the budget yet.</span>{' '}
        <span className="text-ink-2">Saving sends it as soon as the phone is online.</span>
      </p>
    </div>
  )
}
