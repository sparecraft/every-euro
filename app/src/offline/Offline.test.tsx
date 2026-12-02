// Offline adds on screen (fake IndexedDB, a mocked client): an add that cannot reach the database
// closes the form and waits on the phone, one the database refuses does not; the kept adds in the
// account register and the combined register at their dates with "Waiting to sync", and the
// balance card's "+ n waiting to sync"; a refused one opened, changed and sent again with its
// client id, or discarded; the strip at the top in its states; the queue sent when the connection
// comes back; an offline start as the login last signed in; the note over Review and Reports; and
// the date fields' one rule for iOS.
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { AuthRetryableFetchError } from '@supabase/supabase-js'
import { onlineManager, QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { TransactionInput } from '../api/register'
import type { AccountBalance, RegisterRow } from '../api/types'
import { DbContext, type Db } from '../api/db'
import { AuthProvider, useAuth } from '../auth/session'
import { NoticeProvider } from '../components/ui'
import exportPage from '../export/ExportPage.tsx?raw'
// its text (vitest.config.ts keeps this one stylesheet for the test)
import css from '../index.css?raw'
import { OfflineBanner } from '../pwa/OfflineBanner'
import { OfflineNote } from '../pwa/OfflineNote'
import quickAddPage from '../quickadd/QuickAddPage.tsx?raw'
import { CombinedRegisterView } from '../register/CombinedRegisterView'
import { RegisterView } from '../register/RegisterView'
import { BUDGET, categories, groups } from '../test/fixtureA'
import { mockDb, type MockDb, type Responder } from '../test/mockDb'
import { pick } from '../test/picker'
import { renderWithDb } from '../test/render'
import { resetViewport, setViewportWidth } from '../test/viewport'
import { idbAll, resetIdbForTests } from './idb'
import { OfflineSync } from './OfflineSync'
import { enqueue, markAttention, queueSnapshot, resetQueueForTests, setSending, type NewQueued } from './queue'
import { KEPT_NOTICE } from './send'
import { resetSyncForTests } from './sync'

const account = (patch: Partial<AccountBalance>): AccountBalance => ({
  account_id: 'current', account_name: 'Current', on_budget: true, currency: 'EUR', closed: false,
  balance_native: 307450, balance_budget: 307450, cleared_balance: 307450, working_balance: 306450, ...patch,
})
const accounts = [account({}), account({ account_id: 'cash', account_name: 'Cash', balance_native: 6500, balance_budget: 6500,
  cleared_balance: 6500, working_balance: 6500 })]
const row = (patch: Partial<RegisterRow>): RegisterRow => ({
  id: 'r1', date: '2027-01-05', account_id: 'current', account_name: 'Current', on_budget: true, account_currency: 'EUR',
  payee_id: 'p1', payee_name: 'SuperValu', category_id: 'groceries', category_name: 'Groceries', role: 'activity',
  transfer_id: null, transfer_account_id: null, transfer_account_name: null, amount: -4550, amount_budget: -4550,
  memo: null, cleared: 'cleared', approved: true, kind: 'normal', is_split: false, lines: null, version: 2, ...patch,
})
// newest first, as v_transactions sends them
const rows = [row({ id: 'r2', date: '2027-02-14', payee_name: 'Coffee', amount: -1000, amount_budget: -1000, category_id: 'fun',
  category_name: 'Fun', cleared: 'uncleared', version: 1 }), row({})]

const input = (patch: Partial<TransactionInput> = {}): TransactionInput => ({
  accountId: 'current', date: '2027-02-01', amount: -1285, payee: 'Spar', categoryId: 'groceries', memo: null,
  cleared: 'uncleared', approved: true, ...patch,
})
const txn = (id: string, patch: Partial<TransactionInput> = {}): NewQueued =>
  ({ kind: 'transaction', id, budgetId: BUDGET, input: input(patch), lines: null, repeat: null })
const transfer: NewQueued = { kind: 'transfer', id: 't1', budgetId: BUDGET, repeat: null, input: {
  budgetId: BUDGET, transferId: null, date: '2027-02-20', fromAccountId: 'current', toAccountId: 'cash', amount: 2000, toAmount: null,
  categoryId: null, memo: 'for the market',
} }
const offline = { error: { message: 'TypeError: Failed to fetch', code: '' } }

beforeEach(async () => {
  await resetIdbForTests()
  globalThis.indexedDB = new IDBFactory()
  resetQueueForTests({ user: 'u1', support: true })
  resetSyncForTests()
  onlineManager.setOnline(true)
})
afterEach(() => {
  act(() => onlineManager.setOnline(true))
  resetViewport()
  localStorage.clear()
})

function mock(rpc: Record<string, Responder> = {}): MockDb {
  return mockDb(
    { account_balances: { data: accounts }, add_transaction: (args) => ({ data: args.p_client_id ?? 'new-id' }), ...rpc },
    {
      budgets: { data: [{ id: BUDGET, name: 'Alice', currency: 'EUR', is_staging: false }] },
      v_transactions: (args) => ({ data: rows.filter((r) => ([] as string[]).concat(args.account_id as string).includes(r.account_id)) }),
      transactions: { data: [] },
      categories: { data: categories }, category_groups: { data: groups }, payees: { data: [{ id: 'p1', name: 'SuperValu' }] },
    },
  )
}
const register = (m: MockDb) => renderWithDb(<RegisterView budgetId={BUDGET} accountId="current" today="2027-02-28" onAccountClosed={vi.fn()} />, m)

async function addOutflow(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Add' }))
  const dialog = screen.getByRole('dialog', { name: 'Add transaction' })
  await user.type(within(dialog).getByRole('textbox', { name: 'Amount' }), '12.30')
  await user.type(within(dialog).getByRole('combobox', { name: 'Payee' }), 'Corner Shop')
  await pick(user, within(dialog).getByRole('combobox', { name: 'Category' }), 'fun')
  await user.click(within(dialog).getByRole('button', { name: 'Add' }))
  return dialog
}

describe('an add without a connection', () => {
  test('a network error closes the form and keeps the add on the phone under the id it was sent with', async () => {
    const m = mock({ add_transaction: offline })
    register(m)
    const user = userEvent.setup()
    await addOutflow(user)
    expect(await screen.findByText(KEPT_NOTICE)).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
    const sent = m.callsTo('add_transaction')[0]!.args
    expect(sent).toMatchObject({ p_account: 'current', p_amount: -1230, p_payee: 'Corner Shop', p_category: 'fun' })
    expect(sent.p_client_id).toMatch(/^[0-9a-f-]{36}$/)
    expect(queueSnapshot().entries.map((e) => [e.id, e.state])).toEqual([[sent.p_client_id, 'waiting']])
    expect((await idbAll<{ id: string }>('queue')).map((e) => e.id)).toEqual([sent.p_client_id])
    // in the register at once, marked, and in the balance card's note
    const kept = await screen.findByRole('button', { name: 'Waiting to sync: Corner Shop on 2027-02-28' })
    expect(within(kept.closest('li')!).getByTestId('queued-badge').textContent).toBe('Waiting to sync')
    expect(screen.getByTestId('balance-waiting').textContent).toBe('+ 1 waiting to sync·-€12.30')
  })

  test('a refusal from the database is said in the form, and nothing is kept', async () => {
    const m = mock({ add_transaction: { error: { code: 'P0001', message: 'account Current is closed' } } })
    register(m)
    const dialog = await addOutflow(userEvent.setup())
    expect(dialog).toBeTruthy()
    expect((await screen.findAllByText(/Account Current is closed/)).length).toBeGreaterThan(0)
    expect(screen.getByRole('dialog', { name: 'Add transaction' })).toBeTruthy()
    expect(queueSnapshot().entries).toEqual([])
    expect(screen.queryByTestId('balance-waiting')).toBe(null)
  })

  test('a database without client ids yet: offline is an error as before, and nothing is kept', async () => {
    resetQueueForTests({ user: 'u1', support: null })
    const m = mock({ add_transaction: offline })
    register(m)
    await addOutflow(userEvent.setup())
    expect((await screen.findAllByText(/^You're offline/)).length).toBeGreaterThan(0)
    expect(screen.getByRole('dialog', { name: 'Add transaction' })).toBeTruthy()
    expect(m.callsTo('add_transaction')[0]!.args).not.toHaveProperty('p_client_id')
    expect(queueSnapshot().entries).toEqual([])
  })
})

describe('kept adds in the registers', () => {
  test('the account register: at their dates, marked, with the waiting total in the balance card', async () => {
    await enqueue(txn('q1'))
    await enqueue(transfer)
    register(mock())
    await screen.findByRole('button', { name: 'Waiting to sync: Spar on 2027-02-01' })
    const order = screen.getAllByRole('button', { name: /^(Edit|Waiting to sync)/ }).map((b) => b.getAttribute('aria-label'))
    expect(order).toEqual([
      'Waiting to sync: Transfer to Cash on 2027-02-20', 'Edit Coffee on 2027-02-14', 'Waiting to sync: Spar on 2027-02-01',
      'Edit SuperValu on 2027-01-05',
    ])
    expect(screen.getAllByTestId('queued-badge')).toHaveLength(2)
    // a kept row has no cleared toggle: it is not in the database yet
    expect(within(screen.getByTestId('row-queued:q1')).queryByRole('button', { name: /cleared/i })).toBe(null)
    expect(screen.getByTestId('balance-waiting').textContent).toBe('+ 2 waiting to sync·-€32.85')
    // the figures themselves are the database's
    expect(screen.getByText('€3,074.50')).toBeTruthy()
  })

  test('the combined register: both sides of a kept transfer, each naming its account; one waiting entry each', async () => {
    await enqueue(txn('q1'))
    await enqueue(transfer)
    renderWithDb(<CombinedRegisterView budgetId={BUDGET} scope="all" today="2027-02-28" onScope={vi.fn()} />, mock())
    expect(await screen.findByTestId('subtitle-queued:t1:from')).toBeTruthy()
    expect(screen.getByTestId('subtitle-queued:t1:from').textContent).toContain('Current')
    expect(screen.getByTestId('subtitle-queued:t1:to').textContent).toContain('Cash')
    expect(screen.getAllByTestId('queued-badge')).toHaveLength(3)
    // the transfer's sides cancel out across all accounts
    expect(screen.getByTestId('balance-waiting').textContent).toBe('+ 2 waiting to sync·-€12.85')
  })

  test('on a wide screen: the table row with its badge and no cleared toggle', async () => {
    setViewportWidth(1280)
    await enqueue(txn('q1'))
    register(mock())
    const tr = await screen.findByTestId('row-queued:q1')
    expect(within(tr).getByTestId('queued-badge').textContent).toBe('Waiting to sync')
    expect(within(tr).queryByRole('button', { name: /cleared/i })).toBe(null)
  })
})

describe('needs attention', () => {
  async function refused() {
    await enqueue(txn('q1', { accountId: 'current', payee: 'Farmers market', amount: -850 }))
    await markAttention('q1', 'Account Current is closed')
  }

  test('opened from its row: the database\'s words; changed and sent again with the same client id', async () => {
    await refused()
    const m = mock()
    register(m)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Needs attention: Farmers market on 2027-02-01' }))
    const sheet = screen.getByRole('dialog', { name: 'Needs attention' })
    expect(within(sheet).getByText('The budget did not take it')).toBeTruthy()
    expect(within(sheet).getByText(/Account Current is closed/)).toBeTruthy()
    await user.click(within(sheet).getByRole('button', { name: 'Change and send again' }))
    const form = await screen.findByRole('dialog', { name: 'Edit transaction' })
    expect(within(form).getByText('The budget did not take it')).toBeTruthy()
    const amount = within(form).getByRole('textbox', { name: 'Amount' })
    await user.clear(amount)
    await user.type(amount, '9.10')
    await user.click(within(form).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('add_transaction')).toHaveLength(1))
    expect(m.callsTo('add_transaction')[0]!.args).toMatchObject({ p_client_id: 'q1', p_amount: -910, p_payee: 'Farmers market' })
    await waitFor(() => expect(queueSnapshot().entries).toEqual([]))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
  })

  test('discarded with a second tap: gone from the phone, never in the budget', async () => {
    await refused()
    const m = mock()
    register(m)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Needs attention: Farmers market on 2027-02-01' }))
    const sheet = screen.getByRole('dialog', { name: 'Needs attention' })
    await user.click(within(sheet).getByRole('button', { name: 'Discard' }))
    expect(queueSnapshot().entries).toHaveLength(1)
    await user.click(within(sheet).getByRole('button', { name: 'Tap again to discard' }))
    expect(await screen.findByText('Discarded. It was never in the budget.')).toBeTruthy()
    expect(queueSnapshot().entries).toEqual([])
    expect(await idbAll('queue')).toEqual([])
    expect(m.callsTo('add_transaction')).toEqual([])
    await waitFor(() => expect(screen.queryByRole('button', { name: /Farmers market/ })).toBe(null))
  })
})

describe('the strip at the top', () => {
  test('offline, with what waits; then online: attention, sending, waiting; nothing kept and online: nothing', async () => {
    renderWithDb(<OfflineBanner placement="header" />, mock())
    expect(screen.queryByTestId('offline-banner')).toBe(null)
    act(() => onlineManager.setOnline(false))
    expect(screen.getByTestId('offline-banner').textContent).toBe('Offline. New transactions are saved on this phone until you are back online.')
    await act(async () => { await enqueue(txn('q1')); await enqueue(txn('q2', { payee: 'Lidl' })) })
    expect(screen.getByTestId('offline-banner').textContent).toBe(
      'Offline. New transactions are saved on this phone until you are back online. 2 waiting')
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '2 waiting' }))
    const list = await screen.findByRole('dialog', { name: 'Saved on this phone' })
    expect(await within(list).findByText('Spar')).toBeTruthy()
    expect(within(list).getByText('Lidl')).toBeTruthy()
    await user.click(within(list).getByRole('button', { name: 'Close' }))

    act(() => onlineManager.setOnline(true))
    act(() => setSending('q1'))
    expect(screen.getByTestId('offline-banner').textContent).toBe('Sending 2 saved transactions… View')
    act(() => setSending(null))
    expect(screen.getByTestId('offline-banner').textContent).toBe('2 transactions waiting to sync. View')
    await act(() => markAttention('q2', 'Account Current is closed'))
    expect(screen.getByTestId('offline-banner').textContent).toBe('1 transaction saved on this phone needs attention. Review')
  })
})

describe('sync on the connection coming back', () => {
  test('a kept add from an earlier launch goes once the phone is online, with its client id', async () => {
    await enqueue(txn('q1'))
    resetQueueForTests({ user: null, support: true })
    const m = mock()
    ;(m.db as unknown as { auth: unknown }).auth = {
      getSession: async () => ({ data: { session: { user: { id: 'u1', app_metadata: {} } } }, error: null }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => undefined } } }),
    }
    onlineManager.setOnline(false)
    renderWithDb(<AuthProvider><OfflineSync /></AuthProvider>, m)
    await waitFor(() => expect(queueSnapshot().entries.map((e) => e.id)).toEqual(['q1']))
    expect(m.callsTo('add_transaction')).toEqual([])
    act(() => onlineManager.setOnline(true))
    await waitFor(() => expect(queueSnapshot().entries).toEqual([]))
    expect(m.callsTo('add_transaction').map((c) => c.args.p_client_id)).toEqual(['q1'])
    expect(await screen.findByText('Spar, saved on this phone, is in the budget now.')).toBeTruthy()
  })
})

describe('an offline start', () => {
  function Who() {
    const { step, userId } = useAuth()
    return <p>{step} {userId ?? '-'}</p>
  }
  function start(withLast: boolean) {
    if (withLast) localStorage.setItem('every-euro:user', 'u1')
    const auth = {
      getSession: async () => ({ data: { session: null }, error: new AuthRetryableFetchError('Failed to fetch', 0) }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => undefined } } }),
    }
    const db = { auth } as unknown as Db
    const qc = new QueryClient()
    render(<DbContext.Provider value={db}><QueryClientProvider client={qc}><AuthProvider><Who /></AuthProvider></QueryClientProvider></DbContext.Provider>)
  }

  test('an expired token without a connection: still the login last signed in here', async () => {
    start(true)
    expect(await screen.findByText('ready u1')).toBeTruthy()
  })

  test('no login remembered: the login screen', async () => {
    start(false)
    expect(await screen.findByText('login -')).toBeTruthy()
  })
})

describe('Review and Reports offline', () => {
  function Screen() {
    useQuery({ queryKey: ['budget', BUDGET, 'review'], queryFn: async () => [] })
    return <OfflineNote prefix={['budget', BUDGET, 'review']} />
  }

  test('what was loaded stays, under a note that says when; online, no note', async () => {
    const qc = new QueryClient()
    render(<QueryClientProvider client={qc}><NoticeProvider><Screen /></NoticeProvider></QueryClientProvider>)
    await waitFor(() => expect(qc.getQueryState(['budget', BUDGET, 'review'])?.status).toBe('success'))
    expect(screen.queryByTestId('offline-note')).toBe(null)
    act(() => onlineManager.setOnline(false))
    expect(screen.getByTestId('offline-note').textContent).toMatch(/^Shown as it was at \d\d:\d\d; it updates when you are back online\.$/)
  })

  test('nothing loaded: no note (the Loading placeholder says it)', () => {
    onlineManager.setOnline(false)
    const qc = new QueryClient()
    render(<QueryClientProvider client={qc}><OfflineNote prefix={['budget', BUDGET, 'reports']} /></QueryClientProvider>)
    expect(screen.queryByTestId('offline-note')).toBe(null)
  })
})

describe('date fields', () => {
  test('one rule for every date input keeps it to its column on iOS; no page keeps its own', () => {
    const rule = /input\[type='date'\]\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''
    expect(rule).toMatch(/display:\s*block/)
    expect(rule).toMatch(/min-width:\s*0/)
    expect(rule).toMatch(/-webkit-appearance:\s*none/)
    expect(rule).toMatch(/(^|[^-])appearance:\s*none/)
    expect(css).toMatch(/input\[type='date'\]::-webkit-date-and-time-value\s*\{\s*text-align:\s*left/)
    for (const page of [exportPage, quickAddPage]) {
      expect(page).not.toMatch(/date-and-time-value|DATE_INPUT|input\[type=date\]/)
    }
  })
})
