// Linking a bank account to an account (docs/bank-sync.md §3 step 4): an existing account in the
// feed's currency in one of your budgets, or a new one opened through open_account() with the
// feed's currency, offered an opening balance of the bank balance less the fetched rows, dated
// the earliest fetched row (bank_account_summary). map_bank_account() links it and imports the
// first waiting rows; apply_held_rows() takes the rest, 500 at a time. A new account opened once
// is kept: trying again after a failed link links it rather than opening a second one.
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { budgetKeys } from '../api/budget'
import {
  connectionKeys, fetchSummary, importWaiting, mapBankAccount, type BankAccount, type BankAccountSummary,
} from '../api/connections'
import { useDb } from '../api/db'
import { fetchAccounts, openAccount, registerKeys } from '../api/register'
import type { AccountKind, Budget } from '../api/types'
import { Banner, Button, ErrorText, Field, inputClass, Loading, Money, Segmented, Select, Sheet } from '../components/ui'
import { todayDublin, type IsoDate } from '../lib/dates'
import { messageOf } from '../lib/errors'
import { centsToInput, parseAmount } from '../lib/money'
import { useBudgets } from '../pages/AppShell'
import { KINDS } from '../register/AccountsView'

export function MapSheet({ bankAccount, onClose, today = todayDublin() }: { bankAccount: BankAccount; onClose: () => void; today?: IsoDate }) {
  const db = useDb()
  const budgets = useBudgets()
  const summary = useQuery({ queryKey: connectionKeys.summary(bankAccount.id), queryFn: () => fetchSummary(db, bankAccount.id) })
  const title = `Link ${bankAccount.name ?? 'bank account'}`
  if (budgets.isPending || summary.isPending) return <Sheet title={title} onClose={onClose}><Loading rows={3} /></Sheet>
  const failed = budgets.error ?? summary.error
  if (failed || !summary.data) return <Sheet title={title} onClose={onClose}><ErrorText error={messageOf(failed)} /></Sheet>
  return (
    <Sheet title={title} onClose={onClose}>
      <MapForm bankAccount={bankAccount} summary={summary.data} budgets={budgets.data ?? []} today={today} onClose={onClose} />
    </Sheet>
  )
}

function MapForm({ bankAccount, summary, budgets, today, onClose }: {
  bankAccount: BankAccount; summary: BankAccountSummary; budgets: Budget[]; today: IsoDate; onClose: () => void
}) {
  const db = useDb()
  const qc = useQueryClient()
  const currency = bankAccount.currency ?? summary.currency ?? 'EUR'
  const [budgetId, setBudgetId] = useState((budgets.find((b) => !b.is_staging) ?? budgets[0])?.id ?? '')
  const [mode, setMode] = useState<'new' | 'existing'>('new')
  const [accountId, setAccountId] = useState('')
  const [name, setName] = useState(bankAccount.name ?? '')
  const [kind, setKind] = useState<AccountKind>('checking')
  const [onBudget, setOnBudget] = useState(true)
  const [balanceText, setBalanceText] = useState(summary.opening_balance === null ? '' : centsToInput(summary.opening_balance))
  const [openedOn, setOpenedOn] = useState(summary.opened_on ?? today)
  const [opened, setOpened] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const accounts = useQuery({ queryKey: registerKeys.accounts(budgetId), queryFn: () => fetchAccounts(db, budgetId), enabled: budgetId !== '' })
  const candidates = (accounts.data ?? []).filter((a) => !a.closed && a.currency === currency)

  async function link() {
    setError(null)
    let target = mode === 'new' ? opened ?? '' : accountId
    try {
      if (mode === 'new' && !opened) {
        const balance = balanceText.trim() === '' ? 0 : parseAmount(balanceText)
        if (!name.trim()) return setError('Give the account a name.')
        if (balance === null) return setError('Enter the opening balance as a number; negative for money owed.')
        setBusy('Opening the account…')
        target = await openAccount(db, { budgetId, name: name.trim(), kind, onBudget, openedOn, balance, currency })
        setOpened(target)
      } else if (!target) {
        return setError('Choose the account this bank account feeds.')
      }
      setBusy('Linking and importing…')
      const first = await mapBankAccount(db, bankAccount.id, target)
      const { imported, remaining, error: problem } = await importWaiting(db, bankAccount.connection_id, bankAccount.id, {
        start: { imported: first.applied, remaining: first.remaining, error: first.error ?? null },
        onProgress: (left) => setBusy(`Importing… ${left} rows to go`),
      })
      setDone(problem
        ? `Linked. ${imported} rows imported; the rest wait: ${problem}`
        : `Linked. ${imported} ${imported === 1 ? 'row' : 'rows'} imported${remaining > 0 ? `, ${remaining} still waiting` : ''}.`)
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBusy(null)
      void qc.invalidateQueries({ queryKey: connectionKeys.all })
      if (budgetId) void qc.invalidateQueries({ queryKey: budgetKeys.budget(budgetId) })
    }
  }

  if (done) {
    return (
      <div className="space-y-4">
        <Banner tone="positive" role="status">{done}</Banner>
        <Button variant="primary" size="lg" className="w-full" onClick={onClose}>Done</Button>
      </div>
    )
  }
  return (
    <div className="space-y-4">
      <p className="rounded-card bg-sunken px-4 py-3 text-footnote text-ink-2">
        {summary.held_rows} {summary.held_rows === 1 ? 'row waits' : 'rows wait'}
        {summary.earliest ? ` from ${summary.earliest} to ${summary.latest}` : ''} in {currency}.
        {summary.balance_amount !== null ? <> The bank says <Money cents={summary.balance_amount} currency={currency} />
          {summary.balance_type ? ` (${summary.balance_type})` : ''}.</> : null}
      </p>
      <Field label="Budget">
        <Select value={budgetId} aria-label="Budget" disabled={opened !== null}
                onChange={(e) => { setBudgetId(e.target.value); setAccountId('') }}>
          {budgets.map((b) => <option key={b.id} value={b.id}>{b.name}{b.is_staging ? ' (staging)' : ''}</option>)}
        </Select>
      </Field>
      <div>
        <p className="mb-1.5 text-footnote font-medium text-ink-2">Account</p>
        <Segmented label="Account" value={mode} onChange={setMode}
                   options={[{ value: 'new', label: 'A new account' }, { value: 'existing', label: 'An existing one' }]} />
      </div>
      {mode === 'existing' ? (
        <Field label={`Existing account in ${currency}`}>
          <Select value={accountId} aria-label="Existing account" onChange={(e) => setAccountId(e.target.value)}>
            <option value="">Choose…</option>
            {candidates.map((a) => <option key={a.account_id} value={a.account_id}>{a.account_name}</option>)}
          </Select>
        </Field>
      ) : (
        <>
          <Field label="Name"><input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} aria-label="Account name" /></Field>
          <Field label="Type">
            <Select value={kind} onChange={(e) => setKind(e.target.value as AccountKind)} aria-label="Account type">
              {KINDS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
            </Select>
          </Field>
          <div>
            <p className="mb-1.5 text-footnote font-medium text-ink-2">On or off budget</p>
            <Segmented label="On or off budget" value={onBudget ? 'on' : 'off'} onChange={(v) => setOnBudget(v === 'on')}
                       options={[{ value: 'on', label: 'On budget' }, { value: 'off', label: 'Off budget' }]} />
          </div>
          <Field label={`Opening balance (${currency})`} hint="The bank balance less the fetched rows, so the account ends at the bank's balance.">
            <input className={`${inputClass} num`} inputMode="decimal" value={balanceText} onChange={(e) => setBalanceText(e.target.value)}
                   aria-label="Opening balance" />
          </Field>
          <Field label="Opened on" hint="The earliest fetched row; rows before it would wait for review.">
            <input type="date" className={inputClass} value={openedOn} max={today} onChange={(e) => setOpenedOn(e.target.value)}
                   aria-label="Opened on" />
          </Field>
        </>
      )}
      {opened && mode === 'new' ? (
        <p className="text-footnote text-ink-2">The new account is open; linking again uses it rather than opening another.</p>
      ) : null}
      <ErrorText error={error} />
      <Button variant="primary" size="lg" className="w-full" disabled={busy !== null || budgetId === ''} onClick={() => void link()}>
        {busy ?? 'Link and import'}
      </Button>
    </div>
  )
}
