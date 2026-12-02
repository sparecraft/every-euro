// The combined register (/b/$budgetId/accounts/all?scope=…): the rows of every open account of a
// scope together, newest first — all of them, the cash (on-budget) ones or the tracking
// (off-budget) ones — so the New rows of several accounts are gone through in one place instead
// of account by account. The rows are the single register's (RegisterRows) with each row's
// account named: a column between Date and Payee on the table, the start of the subtitle on the
// phone. Every row action is the single register's: edit and categorise, clear or unclear,
// approve (saving a New row), split, transfer, delete, the desktop keyboard and the table's
// category cell (a category in place, or "Split…"; a split's "Split (n)" opens its sheet).
// The balance cards are the scope's totals in the budget currency (scopeTotals: Balance is the
// sidebar's figure). Add opens the transaction sheet with its account picker on the account last
// used here (within the scope); Transfer stays; Import, Reconcile and Settings belong to one
// account and are on its own register. Rows load COMBINED_PAGE at a time, with "Load more".
//   phone, tablet  the scope's segmented control in the action row, beside Add and Transfer;
//                  rows by day, each subtitle starting with its account
//   desktop        the scope control and the actions at the right of the title; the table with
//                  an Account column
// "Select" (beside Add and Transfer on a desktop, the accent word beside the title on the phone)
// ticks rows of any account to categorise or approve together (SelectionBar); the ticks go when
// the scope changes, and after each action.
// Adds made offline and kept on the phone (offline/) show at their dates with "Waiting to sync"
// (a transfer between two of the scope's accounts on both sides), the balance card says how many
// wait, and a tap opens their own sheet; they are never ticked.
// The search (RegisterSearch) finds rows in the scope's whole history, "Account is" among its
// chips; "Load more" is not needed while it is open. On the phone and a tablet the balances, the
// scope control and Upcoming step aside while searching.
import { useMemo, useState } from 'react'
import {
  COMBINED_PAGE, SCOPES, stateOf, updateTransaction, type AccountScope, type TransactionInput,
} from '../api/register'
import type { RegisterRow } from '../api/types'
import { AccountsIcon, PlusIcon, TransferIcon, TrendIcon } from '../components/icons'
import { Button, Card, EmptyState, IconButton, LoadError, Loading, Segmented } from '../components/ui'
import type { IsoDate } from '../lib/dates'
import { useBreakpoint } from '../lib/media'
import { recall } from '../lib/storage'
import { useBudgets } from '../pages/AppShell'
import { startAccount } from './QuickAdd'
import { Balances, DayList, RegisterTable, fxLine } from './RegisterRows'
import { RegisterSearch, SearchResults } from './RegisterSearch'
import { useRegisterSearch } from './useRegisterSearch'
import { UpcomingSection } from '../scheduled/Upcoming'
import { SelectionBar, SelectToggle } from './SelectionBar'
import { chosenOf, useRowSelection } from './selection'
import { SplitEditor } from './SplitEditor'
import { TransactionForm, lastAccountKey } from './TransactionForm'
import { TransferForm } from './TransferForm'
import { useBudgetWrite, useCombinedRegisterData } from './useRegister'
import { useQueue } from '../offline/queue'
import { QueuedEntrySheet } from '../offline/QueuedSheets'
import { queuedRows, waitingSummary, withQueued, type ListRow } from '../offline/rows'

export const SCOPE_TITLES: Record<AccountScope, string> = {
  all: 'All accounts', cash: 'Cash accounts', tracking: 'Tracking accounts',
}
const SCOPE_LABELS: Record<AccountScope, string> = { all: 'All', cash: 'Cash', tracking: 'Tracking' }
const NONE: Record<AccountScope, [string, string]> = {
  all: ['No open accounts', 'Add the accounts you spend from on the Accounts screen.'],
  cash: ['No cash accounts', 'Cash accounts are the on-budget ones you spend from.'],
  tracking: ['No tracking accounts', 'Tracking accounts are the off-budget ones: investments, pensions, loans.'],
}

type Panel =
  | { kind: 'add' } | { kind: 'edit'; row: RegisterRow } | { kind: 'split'; row: RegisterRow }
  | { kind: 'transfer'; transferId: string | null; accountId: string } | { kind: 'queued'; budgetId: string; id: string }

export function CombinedRegisterView({ budgetId, scope, today, onScope }: {
  budgetId: string; scope: AccountScope; today: IsoDate
  /** shows another scope */
  onScope: (scope: AccountScope) => void
}) {
  const budgetCurrency = (useBudgets().data ?? []).find((b) => b.id === budgetId)?.currency ?? 'EUR'
  // the page size grows with "Load more" and starts again in another scope
  const [page, setPage] = useState({ scope, limit: COMBINED_PAGE })
  const limit = page.scope === scope ? page.limit : COMBINED_PAGE
  const data = useCombinedRegisterData(budgetId, scope, limit, budgetCurrency)
  const [panel, setPanel] = useState<Panel | null>(null)
  const layout = useBreakpoint()
  const toggle = useBudgetWrite(budgetId, (db, { row, next }: { row: RegisterRow; next: TransactionInput }) =>
    updateTransaction(db, row.id, row.version, next))
  const selecting = useRowSelection(scope)
  const queue = useQueue()
  // the database's rows with the adds kept on the phone at their dates
  const scopeKey = data.scoped.map((a) => a.account_id).join(',')
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the scope's accounts are named by scopeKey
  const scopedIds = useMemo(() => new Set(data.scoped.map((a) => a.account_id)), [scopeKey])
  const queued = useMemo(() => queuedRows(queue.entries, queue.sending, budgetId, scopedIds, data.accounts, data.categories),
    [queue.entries, queue.sending, budgetId, scopedIds, data.accounts, data.categories])
  const all = useMemo<ListRow[]>(() => withQueued(data.rows, queued), [data.rows, queued])
  const { search, found } = useRegisterSearch(budgetId, scope, {
    loaded: all, queued, inScope: (r) => scopedIds.has(r.account_id), scopeKey, today, categories: data.categories, budgetAmounts: true,
  })

  if (data.loading) return <Loading rows={8} />
  if (data.error) return <LoadError error={data.error} />
  const close = () => setPanel(null)
  // a new row starts on the account last used here if it is in the scope, else the scope's first
  const start = startAccount(data.scoped, recall(lastAccountKey(budgetId)))
  const accountOf = (row: RegisterRow) => data.accounts.find((a) => a.account_id === row.account_id)
  const formProps = {
    budgetId, accounts: data.accounts, categories: data.categories, groups: data.groups, payees: data.payees, today,
    budgetCurrency, onClose: close,
    onSplit: (row: RegisterRow) => setPanel({ kind: 'split', row }),
    onTransfer: (row: RegisterRow) => setPanel({ kind: 'transfer', transferId: row.transfer_id, accountId: row.account_id }),
  }
  const waiting = waitingSummary(all)
  const rows = found.rows
  // the phone searches on a page of its own: the balances, the scope control and Upcoming step aside
  const aside = search.active && layout !== 'desktop'
  const tickable = rows.filter((r) => !r.queued)
  const listProps = {
    rows, disabled: toggle.isPending, showAccount: true, fx: fxLine(budgetCurrency, data.setByHand),
    onEdit: (row: RegisterRow) => setPanel({ kind: 'edit', row }),
    onToggle: (row: RegisterRow) => toggle.mutate({
      row, next: { ...stateOf(row), cleared: row.cleared === 'cleared' ? 'uncleared' : 'cleared' },
    }),
    categories: data.categories, groups: data.groups, onSplit: formProps.onSplit,
    onCategory: (row: RegisterRow, categoryId: string | null) => toggle.mutate({ row, next: { ...stateOf(row), categoryId } }),
    selection: selecting.on ? selecting.over(tickable) : undefined,
    onQueued: (row: ListRow) => setPanel({ kind: 'queued', budgetId, id: row.queued!.id }),
  }
  const chosen = chosenOf(tickable, selecting.ids)
  const hasRows = data.rows.length > 0 && !data.rowsLoading
  const selectToggle = (desktop: boolean) => hasRows ? (
    <SelectToggle on={selecting.on} desktop={desktop} onToggle={selecting.on ? selecting.stop : selecting.start}
                  allTicked={tickable.length > 0 && chosen.length === tickable.length} onAll={(on) => listProps.selection?.setAll(on)} />
  ) : null
  const count = data.scoped.length
  const scopeControl = (phone: boolean) => (
    <Segmented label="Accounts shown" value={scope} onChange={onScope} size={phone ? 'sm' : 'md'}
               className={phone ? 'min-w-0 flex-1 sm:max-w-sm' : 'w-72'}
               options={SCOPES.map((s) => ({ value: s, label: SCOPE_LABELS[s] }))} />
  )
  const add = () => setPanel({ kind: 'add' })
  const transfer = () => setPanel({ kind: 'transfer', transferId: null, accountId: start?.account_id ?? '' })

  return (
    <div>
      <header className="mb-5 animate-rise">
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
          <div className="min-w-0">
            <p className="text-footnote font-medium text-ink-2">
              {count === 1 ? '1 open account' : `${count} open accounts`} · {budgetCurrency}
            </p>
            <h1 className="truncate font-display text-large font-bold tracking-tight">{SCOPE_TITLES[scope]}</h1>
          </div>
          {layout === 'desktop' ? (
            <div className="flex flex-wrap items-center gap-2">
              {scopeControl(false)}
              {start ? (
                <>
                  <Button variant="primary" className="shrink-0" icon={<PlusIcon size={18} />} onClick={add}>Add</Button>
                  <Button className="shrink-0" icon={<TransferIcon size={18} />} onClick={transfer}>Transfer</Button>
                </>
              ) : null}
              {selectToggle(true)}
            </div>
          ) : <div className="-mr-2 self-end">{selectToggle(false)}</div>}
        </div>
        {count > 0 && !aside ? (
          <Balances balance={data.totals.balance} cleared={data.totals.cleared} currency={budgetCurrency}
                    waiting={{ count: waiting.count, total: waiting.currencies.size === 1 && waiting.currencies.has(budgetCurrency) ? waiting.total : null }} />
        ) : null}
        {layout !== 'desktop' && !aside ? (
          <div className="mt-4 flex items-center gap-2">
            {scopeControl(true)}
            {start ? (
              <>
                <IconButton variant="primary" label="Add" icon={<PlusIcon size={20} strokeWidth={2.2} />} onClick={add} />
                <IconButton variant="secondary" label="Transfer" icon={<TransferIcon size={19} />} onClick={transfer} />
              </>
            ) : null}
          </div>
        ) : null}
      </header>
      {!aside ? (
        <UpcomingSection budgetId={budgetId} accountIds={data.scoped.map((a) => a.account_id)} today={today} accounts={data.accounts}
                         categories={data.categories} groups={data.groups} payees={data.payees} showAccount={data.scoped.length > 1}
                         selecting={selecting.on} />
      ) : null}

      {count === 0 ? (
        <Card>
          <EmptyState icon={<AccountsIcon size={26} />} title={NONE[scope][0]}>{NONE[scope][1]}</EmptyState>
        </Card>
      ) : data.rowsLoading ? <Loading rows={8} /> : all.length === 0 ? (
        <Card>
          <EmptyState icon={<TrendIcon size={26} />} title="No transactions yet">
            Add one by hand, or bring in a statement from an account's own register.
          </EmptyState>
        </Card>
      ) : (
        <>
          <RegisterSearch search={search} count={found.count} label="Search these accounts"
                          placeholder={layout === 'phone' ? 'Search these accounts' : 'Search payee, account, category, amount, date…'}
                          ctx={{
                            today, categories: data.categories, groups: data.groups, payees: data.payees, accounts: data.scoped,
                            currency: budgetCurrency, payeeUse: found.payeeUse,
                          }} />
          <SearchResults found={found} currency={budgetCurrency}>
            {layout === 'desktop' ? (
              // with one account in the scope an Account column would say the same on every row
              <RegisterTable {...listProps} showAccount={data.scoped.length > 1} />
            ) : <DayList {...listProps} />}
          </SearchResults>
          {!found.searching && data.rows.length >= limit ? (
            <div className="flex flex-col items-center gap-1.5 p-3">
              <Button size="sm" variant="tinted" disabled={data.fetching}
                      onClick={() => setPage({ scope, limit: limit + COMBINED_PAGE })}>
                {data.fetching ? 'Loading…' : 'Load more'}
              </Button>
              <p className="text-caption text-ink-2">Showing the newest {data.rows.length} rows. Search finds the older ones.</p>
            </div>
          ) : null}
        </>
      )}

      {selecting.on && hasRows ? (
        <SelectionBar budgetId={budgetId} chosen={chosen} categories={data.categories} groups={data.groups}
                      onDone={selecting.clear} onCancel={selecting.stop} />
      ) : null}

      {panel?.kind === 'add' && start ? <TransactionForm {...formProps} account={start} row={null} pickAccount /> : null}
      {panel?.kind === 'edit' && accountOf(panel.row) ? (
        <TransactionForm {...formProps} account={accountOf(panel.row)!} row={panel.row} overridden={data.setByHand.has(panel.row.id)} />
      ) : null}
      {panel?.kind === 'split' ? (
        <SplitEditor budgetId={budgetId} row={panel.row} accounts={data.accounts} categories={data.categories}
                     groups={data.groups} today={today} onClose={close} />
      ) : null}
      {panel?.kind === 'queued' ? <QueuedEntrySheet budgetId={panel.budgetId} entryId={panel.id} onClose={close} /> : null}
      {panel?.kind === 'transfer' ? (
        <TransferForm budgetId={budgetId} accountId={panel.accountId} transferId={panel.transferId} accounts={data.accounts}
                      categories={data.categories} groups={data.groups} today={today} onClose={close} />
      ) : null}
    </div>
  )
}
