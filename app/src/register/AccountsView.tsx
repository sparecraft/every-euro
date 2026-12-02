// The budget's accounts with their balances (account_balances), and opening a new one with
// its starting balance (rules §7) in the budget's currency or another one (rules §12; M3a). On a
// desktop "+ Transaction" sits in the header beside "Add account" (the shell floats it elsewhere);
// on the phone "Add account" is a round + beside the title, so the header stays one line.
// An "All accounts" card at the top opens the combined register of every open account, and the
// Cash and Tracking headings open it for their accounts (CombinedRegisterView).
import { useState } from 'react'
import { openAccount, type AccountScope, type OpenAccountInput } from '../api/register'
import type { AccountBalance, AccountKind } from '../api/types'
import { AccountsIcon, BankIcon, ChartIcon, ChevronRight, PlusIcon, TrendIcon } from '../components/icons'
import {
  Button, Card, EmptyState, ErrorText, Field, IconButton, inputClass, LoadError, Loading, Money, PageHeader, SectionLabel, Segmented, Select,
  Sheet,
} from '../components/ui'
import type { IsoDate } from '../lib/dates'
import { useBreakpoint } from '../lib/media'
import { parseAmount } from '../lib/money'
import { AddTransactionButton } from './AddTransactionButton'
import { useAccounts, useBudgetWrite } from './useRegister'

export const KINDS: [AccountKind, string][] = [
  ['checking', 'Current account'], ['savings', 'Savings'], ['cash', 'Cash'], ['investment', 'Investment'],
  ['loan', 'Loan or mortgage'], ['other_asset', 'Other asset'], ['other_liability', 'Other liability'],
]

export function AccountsView({ budgetId, today, onOpen, onNetWorth, onAll }: {
  budgetId: string; today: IsoDate; onOpen: (accountId: string) => void
  /** opens the net worth page */
  onNetWorth?: () => void
  /** opens the combined register of a scope's accounts */
  onAll?: (scope: AccountScope) => void
}) {
  const accounts = useAccounts(budgetId)
  const [adding, setAdding] = useState(false)
  const layout = useBreakpoint()
  const desktop = layout === 'desktop'
  if (accounts.isPending) return <Loading hero rows={4} />
  if (accounts.error) return <LoadError error={accounts.error} />
  const list = accounts.data
  const open = list.filter((a) => !a.closed)
  const cash = open.filter((a) => a.on_budget)
  const tracking = open.filter((a) => !a.on_budget)
  const closed = list.filter((a) => a.closed)
  const sum = (items: AccountBalance[]) => items.reduce((s, a) => s + a.balance_budget, 0)
  // beside "+ Transaction" (the frequent one) it steps back to a secondary button
  const add = (
    <Button variant={desktop && list.length > 0 ? 'secondary' : 'primary'} icon={<PlusIcon size={18} />} onClick={() => setAdding(true)}>
      Add account
    </Button>
  )
  // the title's line is 34 px: the 44 px circle reaches 5 px past it above and below, centred on it;
  // tinted, so it does not read as the floating "+ Transaction" below it
  const headerAdd = layout === 'phone'
    ? <IconButton variant="tinted" label="Add account" icon={<PlusIcon size={20} strokeWidth={2.2} />} className="-my-[5px]"
                  onClick={() => setAdding(true)} />
    : add

  const section = (title: string, items: AccountBalance[], total: boolean, Icon: typeof BankIcon, scope?: AccountScope) => items.length === 0 ? null : (
    <section>
      <SectionLabel trailing={total ? <Money cents={sum(items)} kind="balance" className="pr-[2.625rem] font-semibold" /> : undefined}>
        {scope && onAll ? (
          <button type="button" onClick={() => onAll(scope)}
                  className="-my-3 -ml-1 inline-flex min-h-11 items-center gap-0.5 rounded-control px-1 tracking-wide uppercase transition-colors hover:text-ink active:text-ink">
            {title}<ChevronRight size={15} strokeWidth={2.2} />
          </button>
        ) : title}
      </SectionLabel>
      <ul className="divide-y divide-line overflow-hidden rounded-card bg-surface shadow-card">
        {items.map((a) => (
          <li key={a.account_id}>
            <button type="button" className="flex min-h-15 w-full items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-sunken active:bg-sunken"
                    onClick={() => onOpen(a.account_id)}>
              <span className={`grid size-9 shrink-0 place-items-center rounded-full ${a.closed ? 'bg-sunken text-muted' : 'bg-accent-soft text-accent-ink'}`}>
                <Icon size={18} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-body font-medium">{a.account_name}</span>
                <span className="block text-footnote text-ink-2">
                  {a.currency !== 'EUR' ? `${a.currency} · ` : ''}{a.working_balance !== a.cleared_balance
                    ? <>Cleared <Money cents={a.cleared_balance} currency={a.currency} /></> : 'All cleared'}
                </span>
              </span>
              <Money cents={a.working_balance} currency={a.currency} kind="balance" className="text-body font-semibold" />
              <ChevronRight size={18} className="shrink-0 text-muted" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
  return (
    <div>
      <PageHeader title="Accounts" actions={list.length > 0 ? <>{headerAdd}{desktop ? <AddTransactionButton budgetId={budgetId} /> : null}</> : undefined} />
      {list.length === 0 ? (
        <Card>
          <EmptyState icon={<AccountsIcon size={26} />} title="No accounts yet" action={add}>
            Add the accounts you spend from, then the ones you only track.
          </EmptyState>
        </Card>
      ) : (
        <div className="space-y-5 lg:grid lg:grid-cols-[minmax(0,1fr)_300px] lg:items-start lg:gap-6 lg:space-y-0">
          <div className="space-y-5">
            {onAll && open.length > 0 ? (
              <Card className="overflow-hidden">
                <button type="button" onClick={() => onAll('all')}
                        className="flex min-h-16 w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-sunken active:bg-sunken">
                  <span className="grid size-10 shrink-0 place-items-center rounded-full bg-accent text-on-accent">
                    <AccountsIcon size={20} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-body font-semibold">All accounts</span>
                    <span className="block truncate text-footnote text-ink-2">
                      {open.length === 1 ? '1 open account' : `${open.length} open accounts`}
                    </span>
                  </span>
                  <Money cents={sum(open)} kind="balance" className="text-body font-semibold" />
                  <ChevronRight size={18} className="shrink-0 text-muted" />
                </button>
              </Card>
            ) : null}
            {section('Cash accounts', cash, true, BankIcon, 'cash')}
            {section('Tracking accounts', tracking, true, TrendIcon, 'tracking')}
            {closed.length > 0 ? (
              <details className="group">
                <summary className="hit mb-2 flex min-h-9 cursor-pointer list-none items-center gap-1.5 px-1 text-footnote font-semibold tracking-wide text-ink-2 uppercase">
                  <ChevronRight size={15} className="transition-transform group-open:rotate-90" />Closed accounts ({closed.length})
                </summary>
                {section('Closed', closed, false, BankIcon)}
              </details>
            ) : null}
          </div>
          <Card className="p-5">
            <p className="text-footnote font-semibold tracking-wide text-ink-2 uppercase">All open accounts</p>
            <Money cents={sum(open)} kind="balance" className="mt-1 block font-display text-large font-bold tracking-tight" />
            <dl className="mt-3 space-y-1.5 text-footnote">
              <div className="flex justify-between"><dt className="text-ink-2">Cash</dt><dd><Money cents={sum(cash)} kind="balance" /></dd></div>
              <div className="flex justify-between"><dt className="text-ink-2">Tracking</dt><dd><Money cents={sum(tracking)} kind="balance" /></dd></div>
            </dl>
            {onNetWorth ? (
              <Button variant="tinted" icon={<ChartIcon size={18} />} className="mt-4 w-full" onClick={onNetWorth}>Net worth</Button>
            ) : null}
          </Card>
        </div>
      )}
      {adding ? <OpenAccountSheet budgetId={budgetId} today={today} onClose={() => setAdding(false)} onOpened={onOpen} /> : null}
    </div>
  )
}

function OpenAccountSheet({ budgetId, today, onClose, onOpened }: {
  budgetId: string; today: IsoDate; onClose: () => void; onOpened: (id: string) => void
}) {
  const [name, setName] = useState('')
  const [kind, setKind] = useState<AccountKind>('checking')
  const [onBudget, setOnBudget] = useState(true)
  const [openedOn, setOpenedOn] = useState(today)
  const [balanceText, setBalanceText] = useState('')
  const [currency, setCurrency] = useState('')
  const [error, setError] = useState<string | null>(null)
  const run = useBudgetWrite(budgetId, (db, a: OpenAccountInput) => openAccount(db, a))
  function submit() {
    const balance = balanceText.trim() === '' ? 0 : parseAmount(balanceText)
    if (!name.trim()) return setError('Give the account a name.')
    if (balance === null) return setError('Enter the balance as a number; negative for money owed.')
    const code = currency.trim().toUpperCase()
    if (code !== '' && !/^[A-Z]{3}$/.test(code)) return setError('The currency is a three-letter code, such as EUR or USD.')
    setError(null)
    run.mutate({ budgetId, name: name.trim(), kind, onBudget, openedOn, balance, currency: code || null }, {
      onSuccess: (id) => { onClose(); onOpened(id) },
    })
  }
  return (
    <Sheet title="Add account" onClose={onClose}>
      <div className="space-y-4">
        <Field label="Name"><input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} aria-label="Account name" /></Field>
        <Field label="Type">
          <Select value={kind} onChange={(e) => setKind(e.target.value as AccountKind)} aria-label="Account type">
            {KINDS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </Select>
        </Field>
        <div>
          <p className="mb-1.5 text-footnote font-medium text-ink-2">Budget</p>
          <Segmented label="Budget" value={onBudget ? 'on' : 'off'} onChange={(v) => setOnBudget(v === 'on')}
                     options={[{ value: 'on', label: 'On budget' }, { value: 'off', label: 'Off budget' }]} />
        </div>
        <p className="-mt-2 text-caption text-ink-2">On budget: money you spend from, counted in Ready to Assign. Off budget: tracking only
          (investments, mortgage). This cannot change later.</p>
        <Field label="Currency" hint="Leave empty for the budget's currency. An account in another currency needs that currency's ECB rates.">
          <input className={inputClass} value={currency} placeholder="EUR" maxLength={3} autoCapitalize="characters"
                 onChange={(e) => setCurrency(e.target.value.toUpperCase())} aria-label="Currency" />
        </Field>
        <Field label="Balance today" hint="Negative for an overdraft or a debt.">
          <input className={`${inputClass} num`} inputMode="decimal" value={balanceText} placeholder="0.00"
                 onChange={(e) => setBalanceText(e.target.value)} aria-label="Opening balance" />
        </Field>
        <Field label="Opened on">
          <input type="date" className={inputClass} value={openedOn} max={today} onChange={(e) => setOpenedOn(e.target.value)}
                 aria-label="Opened on" />
        </Field>
        <ErrorText error={error} />
        <Button variant="primary" size="lg" className="w-full" disabled={run.isPending} onClick={submit}>Add account</Button>
      </div>
    </Sheet>
  )
}
