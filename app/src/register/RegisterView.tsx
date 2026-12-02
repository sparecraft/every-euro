// One account's register (v_transactions, newest first, limited), with its balances and actions.
// The rows themselves (RegisterRows: by day on the phone, a keyboard-driven table on wider
// screens) are shared with the combined register of several accounts (CombinedRegisterView).
// An account in another currency than the budget's shows each row's budget-currency amount and
// the rate used, and which ones were set by hand (rules §12).
//   phone    rows by day; a row opens its editor as a bottom sheet; the actions are a row of tiles
//            under the balances, the account's settings a gear beside its name
//   tablet   rows by day and the tiles and gear as on the phone (a table, or a row of labelled
//            buttons, has no room beside the sidebar), side sheets
//   desktop  a table: a click selects a row, the arrow keys move, Enter edits it in a side sheet,
//            C clears or unclears it, Escape lets go; the category cell sets a plain row's
//            category in place (update_transaction, the rest as it was) or, with "Split…", opens
//            the split sheet, which a split's "Split (n)" opens too
// Splitting a saved row is the split sheet (SplitEditor); a new row is split in the add form.
// "Select" (a button among the actions on a desktop, the accent word beside the gear on the
// phone) ticks rows to categorise or approve together (SelectionBar); the ticks go when the
// account changes, and after each action.
// Adds made offline and kept on the phone (offline/) show among the rows at their dates with
// "Waiting to sync", and the balance card says how many wait; a tap opens their own sheet. They
// are never ticked: the selection is of the database's rows.
// The search (RegisterSearch) finds rows in the account's whole history by chips: text, statuses,
// amounts, dates, categories, payees. On the phone and a tablet the balances, the tiles and
// Upcoming step aside while it is open; a desktop keeps them. Found rows keep every action.
import { useQuery } from '@tanstack/react-query'
import { useMemo, useState, type ReactNode } from 'react'
import { accountKeys, fetchOverridden } from '../api/accounts'
import { useDb } from '../api/db'
import { stateOf, updateTransaction, REGISTER_LIMIT, type TransactionInput } from '../api/register'
import type { AccountBalance, RegisterRow } from '../api/types'
import {
  GearIcon, ImportIcon, PlusIcon, ScaleIcon, TransferIcon, TrendIcon,
} from '../components/icons'
import { Badge, Button, Card, EmptyState, IconButton, LoadError, Loading, Money } from '../components/ui'
import type { IsoDate } from '../lib/dates'
import { useBreakpoint } from '../lib/media'
import { useBudgets } from '../pages/AppShell'
import { BalanceSheet, CloseAccountSheet, ReconcileSheet } from './AccountActions'
import { AccountSettingsSheet } from './AccountSettings'
import { Balances, DayList, RegisterTable, fxLine } from './RegisterRows'
import { RegisterSearch, SearchResults } from './RegisterSearch'
import { useRegisterSearch } from './useRegisterSearch'
import { UpcomingSection } from '../scheduled/Upcoming'
import { SelectionBar, SelectToggle } from './SelectionBar'
import { chosenOf, useRowSelection } from './selection'
import { SplitEditor } from './SplitEditor'
import { TransactionForm } from './TransactionForm'
import { TransferForm } from './TransferForm'
import { useBudgetWrite, useRegisterData } from './useRegister'
import { useQueue } from '../offline/queue'
import { QueuedEntrySheet } from '../offline/QueuedSheets'
import { queuedRows, waitingSummary, withQueued, type ListRow } from '../offline/rows'

type Panel =
  | { kind: 'add' } | { kind: 'edit'; row: RegisterRow } | { kind: 'split'; row: RegisterRow }
  | { kind: 'transfer'; transferId: string | null } | { kind: 'reconcile' } | { kind: 'balance' } | { kind: 'close' }
  | { kind: 'settings' } | { kind: 'queued'; id: string }

export function RegisterView({ budgetId, accountId, today, onAccountClosed, onImport, onReview }: {
  budgetId: string; accountId: string; today: IsoDate; onAccountClosed: () => void
  /** opens the CSV import for this account */
  onImport?: () => void
  /** opens the review list (a migrated account's rows held from before its cutover are settled there) */
  onReview?: () => void
}) {
  const db = useDb()
  const data = useRegisterData(budgetId, accountId)
  const budgets = useBudgets()
  const budgetCurrency = (budgets.data ?? []).find((b) => b.id === budgetId)?.currency ?? 'EUR'
  const foreign = data.account !== null && data.account.currency !== budgetCurrency
  const overridden = useQuery({
    queryKey: accountKeys.overridden(budgetId, accountId), queryFn: () => fetchOverridden(db, accountId), enabled: foreign,
  })
  const [panel, setPanel] = useState<Panel | null>(null)
  const layout = useBreakpoint()
  const toggle = useBudgetWrite(budgetId, (db, { row, next }: { row: RegisterRow; next: TransactionInput }) =>
    updateTransaction(db, row.id, row.version, next))
  const selecting = useRowSelection(accountId)
  const queue = useQueue()
  // the database's rows with the adds kept on the phone at their dates
  const queued = useMemo(() => queuedRows(queue.entries, queue.sending, budgetId, [accountId], data.accounts, data.categories),
    [queue.entries, queue.sending, budgetId, accountId, data.accounts, data.categories])
  const all = useMemo<ListRow[]>(() => withQueued(data.rows, queued), [data.rows, queued])
  const { search, found } = useRegisterSearch(budgetId, accountId, {
    loaded: all, queued, inScope: (r) => r.account_id === accountId, scopeKey: accountId, today, categories: data.categories,
    budgetAmounts: false,
  })

  if (data.loading) return <Loading rows={8} />
  if (data.error) return <LoadError error={data.error} />
  const account = data.account
  if (!account) return <EmptyState title="Not in this budget">This account is not in this budget.</EmptyState>
  const close = () => setPanel(null)
  const setByHand = overridden.data ?? new Set<string>()
  const formProps = {
    budgetId, account, accounts: data.accounts, categories: data.categories, groups: data.groups, payees: data.payees, today,
    budgetCurrency, onClose: close,
    onSplit: (row: RegisterRow) => setPanel({ kind: 'split', row }),
    onTransfer: (row: RegisterRow) => setPanel({ kind: 'transfer', transferId: row.transfer_id }),
  }

  const waiting = waitingSummary(all)
  const rows = found.rows
  // the phone searches on a page of its own: the header's balances and tiles, and Upcoming, step aside
  const aside = search.active && layout !== 'desktop'
  // only the database's rows can be ticked
  const tickable = rows.filter((r) => !r.queued)
  const toggleCleared = (row: RegisterRow) => toggle.mutate({
    row, next: { ...stateOf(row), cleared: row.cleared === 'cleared' ? 'uncleared' : 'cleared' },
  })
  const fx = fxLine(budgetCurrency, setByHand)
  const listProps = {
    rows, disabled: toggle.isPending || account.closed, onEdit: (row: RegisterRow) => setPanel({ kind: 'edit', row }),
    onToggle: toggleCleared, fx, categories: data.categories, groups: data.groups, onSplit: formProps.onSplit,
    onCategory: (row: RegisterRow, categoryId: string | null) => toggle.mutate({ row, next: { ...stateOf(row), categoryId } }),
    selection: selecting.on ? selecting.over(tickable) : undefined,
    onQueued: (row: ListRow) => setPanel({ kind: 'queued', id: row.queued!.id }),
  }
  const chosen = chosenOf(tickable, selecting.ids)
  const selectToggle = (desktop: boolean) => data.rows.length > 0 ? (
    <SelectToggle on={selecting.on} desktop={desktop} onToggle={selecting.on ? selecting.stop : selecting.start}
                  allTicked={tickable.length > 0 && chosen.length === tickable.length} onAll={(on) => listProps.selection?.setAll(on)} />
  ) : null

  return (
    <div>
      <header className="mb-5 animate-rise">
        <div className={`flex items-start justify-between gap-x-4 gap-y-3 ${layout === 'desktop' ? 'flex-wrap' : ''}`}>
          <div className="min-w-0">
            <p className="text-footnote font-medium text-ink-2">
              {account.on_budget ? 'Cash account' : 'Tracking account'} · {account.currency}
              {account.closed ? <Badge className="ml-2 align-middle">Closed</Badge> : null}
            </p>
            <h1 className="truncate font-display text-large font-bold tracking-tight">{account.account_name}</h1>
          </div>
          {layout === 'desktop' ? <Actions account={account} onImport={onImport} setPanel={setPanel} select={selectToggle(true)} /> : (
            <div className="-mr-2 flex shrink-0 items-center">
              {selectToggle(false)}
              {!selecting.on ? <IconButton label="Settings" icon={<GearIcon size={21} />} onClick={() => setPanel({ kind: 'settings' })} /> : null}
            </div>
          )}
        </div>
        {!aside ? (
          <Balances balance={account.working_balance} cleared={account.cleared_balance} currency={account.currency}
                    waiting={{ count: waiting.count, total: waiting.total }} />
        ) : null}
        {foreign && !aside ? (
          <p className="mt-2 text-footnote text-ink-2" data-testid="balance-budget">
            In {budgetCurrency} at each row's rate: <Money cents={account.balance_budget} currency={budgetCurrency} className="font-semibold text-ink" />
          </p>
        ) : null}
        {layout !== 'desktop' && !aside ? <div className="mt-4"><Actions account={account} onImport={onImport} setPanel={setPanel} tiles /></div> : null}
      </header>
      {!aside ? (
        <UpcomingSection budgetId={budgetId} accountIds={[account.account_id]} today={today} accounts={data.accounts}
                         categories={data.categories} groups={data.groups} payees={data.payees} selecting={selecting.on} />
      ) : null}

      {all.length === 0 ? (
        <Card>
          <EmptyState icon={<TrendIcon size={26} />} title="No transactions yet"
                      action={!account.closed ? (onImport
                        ? <Button variant="tinted" icon={<ImportIcon size={18} />} onClick={onImport}>Import a statement</Button>
                        : undefined) : undefined}>
            Add one by hand, or bring in a statement.
          </EmptyState>
        </Card>
      ) : (
        <>
          <RegisterSearch search={search} count={found.count} label="Search this account"
                          placeholder={layout === 'phone' ? 'Search this account' : 'Search payee, category, amount, date, cleared…'}
                          ctx={{
                            today, categories: data.categories, groups: data.groups, payees: data.payees, accounts: [account],
                            currency: account.currency, payeeUse: found.payeeUse,
                          }} />
          <SearchResults found={found} currency={account.currency}>
            {layout === 'desktop' ? <RegisterTable {...listProps} /> : <DayList {...listProps} />}
          </SearchResults>
          {!found.searching && data.rows.length >= REGISTER_LIMIT ? (
            <p className="p-3 text-center text-caption text-ink-2">Showing the newest {REGISTER_LIMIT} rows. Search finds the older ones.</p>
          ) : null}
        </>
      )}
      {selecting.on && data.rows.length > 0 ? (
        <SelectionBar budgetId={budgetId} chosen={chosen} categories={data.categories} groups={data.groups}
                      onDone={selecting.clear} onCancel={selecting.stop} />
      ) : null}

      {panel?.kind === 'add' ? <TransactionForm {...formProps} row={null} /> : null}
      {panel?.kind === 'edit' ? <TransactionForm {...formProps} row={panel.row} overridden={setByHand.has(panel.row.id)} /> : null}
      {panel?.kind === 'split' ? (
        <SplitEditor budgetId={budgetId} row={panel.row} accounts={data.accounts} categories={data.categories}
                     groups={data.groups} today={today} onClose={close} />
      ) : null}
      {panel?.kind === 'transfer' ? (
        <TransferForm budgetId={budgetId} accountId={accountId} transferId={panel.transferId} accounts={data.accounts}
                      categories={data.categories} groups={data.groups} today={today} onClose={close} />
      ) : null}
      {panel?.kind === 'reconcile' ? <ReconcileSheet budgetId={budgetId} account={account} today={today} onClose={close} /> : null}
      {panel?.kind === 'balance' ? <BalanceSheet budgetId={budgetId} account={account} today={today} onClose={close} /> : null}
      {panel?.kind === 'settings' ? (
        <AccountSettingsSheet budgetId={budgetId} account={account} today={today} onClose={close}
                              onCloseAccount={() => setPanel({ kind: 'close' })} onReview={onReview} />
      ) : null}
      {panel?.kind === 'queued' ? <QueuedEntrySheet budgetId={budgetId} entryId={panel.id} onClose={close} /> : null}
      {panel?.kind === 'close' ? (
        <CloseAccountSheet budgetId={budgetId} account={account} today={today} onClose={close} onClosed={onAccountClosed} />
      ) : null}
    </div>
  )
}

/**
 * The account's actions: a wrapping row of buttons on wide screens; on the phone one row of tiles,
 * an icon over a word, that always fits (the settings are the gear beside the account's name).
 */
/** The account's actions: tiles on the phone and a tablet, labelled buttons beside the name on a desktop.
 *  "Import" opens the statement import, whose sheet says it takes a CSV. */
function Actions({ account, onImport, setPanel, tiles = false, select }: {
  account: AccountBalance; onImport?: () => void; setPanel: (p: Panel) => void; tiles?: boolean
  /** the desktop's "Select" */
  select?: ReactNode
}) {
  if (tiles) {
    if (account.closed) return null
    return (
      <div className="grid auto-cols-fr grid-flow-col gap-2" data-testid="account-tiles">
        <Tile primary icon={<PlusIcon size={20} strokeWidth={2.2} />} label="Add" onClick={() => setPanel({ kind: 'add' })} />
        <Tile icon={<TransferIcon size={20} />} label="Transfer" onClick={() => setPanel({ kind: 'transfer', transferId: null })} />
        {onImport ? <Tile icon={<ImportIcon size={20} />} label="Import" onClick={onImport} /> : null}
        <Tile icon={<ScaleIcon size={20} />} label="Reconcile" onClick={() => setPanel({ kind: 'reconcile' })} />
        {!account.on_budget ? <Tile icon={<TrendIcon size={20} />} label="Update value" onClick={() => setPanel({ kind: 'balance' })} /> : null}
      </div>
    )
  }
  return (
    <div className="flex flex-wrap gap-2">
      {!account.closed ? (
        <>
          <Button variant="primary" className="shrink-0" icon={<PlusIcon size={18} />} onClick={() => setPanel({ kind: 'add' })}>Add</Button>
          <Button className="shrink-0" icon={<TransferIcon size={18} />} onClick={() => setPanel({ kind: 'transfer', transferId: null })}>Transfer</Button>
          {onImport ? <Button className="shrink-0" icon={<ImportIcon size={18} />} onClick={onImport}>Import</Button> : null}
          <Button className="shrink-0" icon={<ScaleIcon size={18} />} onClick={() => setPanel({ kind: 'reconcile' })}>Reconcile</Button>
          {!account.on_budget ? <Button className="shrink-0" onClick={() => setPanel({ kind: 'balance' })}>Update value</Button> : null}
        </>
      ) : null}
      {select}
      <Button variant="ghost" className="shrink-0" icon={<GearIcon size={18} />} onClick={() => setPanel({ kind: 'settings' })}>Settings</Button>
    </div>
  )
}

/**
 * One of the action tiles: the icon over its word, the whole tile the button. The icons sit at
 * one height from the top, so a label that takes two lines ("Update value" on a phone) leaves
 * the row's icons and first lines level.
 */
function Tile({ icon, label, onClick, primary = false }: { icon: ReactNode; label: string; onClick: () => void; primary?: boolean }) {
  return (
    <button type="button" onClick={onClick}
            className={`flex min-h-16 min-w-0 flex-col items-center justify-start gap-1 rounded-card px-1 pt-3 pb-2 text-caption leading-tight font-semibold transition-colors ${primary
              ? 'bg-accent text-on-accent shadow-sm active:bg-accent-hover' : 'bg-surface text-ink shadow-card active:bg-sunken'}`}>
      {icon}
      <span className="text-center">{label}</span>
    </button>
  )
}
