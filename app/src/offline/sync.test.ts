// The offline queue without a screen (fake IndexedDB): what counts as "keep it on the phone" and
// what as a refusal, sending in the order the adds were made with each one's client id, the same
// add sent twice (its answer lost) leaving one row, a refusal that needs attention while the rest
// go on, a split's lines after its row, the probe that finds out whether the database takes client
// ids, and the snapshot of the screens kept for an offline start.
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { QueryClient } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { TransactionInput } from '../api/register'
import { DbError } from '../lib/errors'
import { mockDb, type Result } from '../test/mockDb'
import { idbAll, idbGet, idbPut, resetIdbForTests } from './idb'
import { probeOfflineAdds } from './OfflineSync'
import { BUILD, isPersisted, MAX_AGE_MS, persistQueries, REGISTER_ROWS_KEPT, restoreQueries, snapshotOf } from './persist'
import {
  enqueue, holdEntry, loadQueue, offlineAddsSupport, queueSnapshot, resetQueueForTests, setQueueUser, type NewQueued,
} from './queue'
import { canQueue, isRefusal, isUnreachable } from './send'
import { resetSyncForTests, syncQueue } from './sync'

const B = 'budget-a'
const input = (patch: Partial<TransactionInput> = {}): TransactionInput => ({
  accountId: 'current', date: '2027-02-01', amount: -1285, payee: 'Spar', categoryId: 'groceries', memo: null,
  cleared: 'uncleared', approved: true, ...patch,
})
const txn = (id: string, patch: Partial<TransactionInput> = {}, more: Partial<NewQueued> = {}): NewQueued =>
  ({ kind: 'transaction', id, budgetId: B, input: input(patch), lines: null, repeat: null, ...more }) as NewQueued

const offline: Result = { error: { message: 'TypeError: Failed to fetch', code: '' } }

let clock = 1_000
beforeEach(async () => {
  await resetIdbForTests()
  globalThis.indexedDB = new IDBFactory()
  resetQueueForTests({ user: 'u1', support: true })
  resetSyncForTests()
  localStorage.clear()
  clock = 1_000
  vi.spyOn(Date, 'now').mockImplementation(() => (clock += 10))
})
afterEach(() => { vi.restoreAllMocks() })

const deps = (m: ReturnType<typeof mockDb>, reload: () => Promise<unknown> = vi.fn(async () => undefined)) => ({ db: m.db, notify: vi.fn(), reload })

describe('what waits on the phone', () => {
  test('a failed fetch or a timeout waits; a database refusal does not', () => {
    expect(isUnreachable(new DbError({ message: 'TypeError: Failed to fetch', code: '' }))).toBe(true)
    expect(isUnreachable(new DbError({ message: 'TypeError: Load failed', code: '' }))).toBe(true)
    expect(isUnreachable(new DbError({ message: 'AbortError: signal is aborted without reason', code: '' }))).toBe(true)
    expect(isUnreachable(new DbError({ message: 'TimeoutError: signal timed out', code: '' }))).toBe(true)
    const closed = new DbError({ message: 'account Cash is closed', code: 'P0001' })
    expect(isUnreachable(closed)).toBe(false)
    expect(isRefusal(closed)).toBe(true)
    expect(canQueue(closed)).toBe(false)
    // passing faults wait as well: two writes meeting, a busy server, a lost session
    for (const code of ['EE409', '40001', 'PGRST003', '57P01', '08006']) expect(isRefusal(new DbError({ message: 'x', code }))).toBe(false)
    expect(isRefusal(new DbError({ message: 'a signed-in user is required', code: '42501' }))).toBe(false)
    expect(isRefusal(new DbError({ message: 'permission denied for table accounts', code: '42501' }))).toBe(true)
  })

  test('kept only when the database takes client ids and someone is signed in', () => {
    const e = new DbError({ message: 'TypeError: Failed to fetch', code: '' })
    expect(canQueue(e)).toBe(true)
    resetQueueForTests({ user: 'u1', support: null })
    expect(canQueue(e)).toBe(false)
    resetQueueForTests({ user: null, support: true })
    expect(canQueue(e)).toBe(false)
  })

  test('an entry is on the phone (IndexedDB) and belongs to its login', async () => {
    await enqueue(txn('q1'))
    expect((await idbAll<{ id: string; userId: string }>('queue')).map((e) => [e.id, e.userId])).toEqual([['q1', 'u1']])
    setQueueUser('u2')
    expect(queueSnapshot().entries).toEqual([])
    // a fresh launch reads it back for its login
    resetQueueForTests({ user: 'u1' })
    await loadQueue()
    expect(queueSnapshot().entries.map((e) => e.id)).toEqual(['q1'])
  })
})

describe('sending the queue', () => {
  test('oldest first, each with its client id; the budget reloads before the entry goes', async () => {
    await enqueue(txn('q-b', { payee: 'Spar' }))
    await enqueue(txn('q-a', { payee: 'Insomnia', amount: -420 }))
    const m = mockDb({ add_transaction: (args) => ({ data: args.p_client_id }) })
    const reload = vi.fn(async () => {
      // the kept row is still shown while the register reloads: no gap, no double
      expect(queueSnapshot().entries.length).toBeGreaterThan(0)
    })
    const r = await syncQueue(deps(m, reload))
    expect(m.callsTo('add_transaction').map((c) => [c.args.p_client_id, c.args.p_payee])).toEqual([['q-b', 'Spar'], ['q-a', 'Insomnia']])
    expect(m.callsTo('add_transaction')[1]!.args).toMatchObject({ p_account: 'current', p_amount: -420, p_date: '2027-02-01' })
    expect(r.sent.map((e) => e.id)).toEqual(['q-b', 'q-a'])
    expect(reload).toHaveBeenCalledTimes(2)
    expect(reload).toHaveBeenCalledWith(B)
    expect(queueSnapshot().entries).toEqual([])
    expect(await idbAll('queue')).toEqual([])
  })

  test('the same add sent twice leaves one row: its answer lost, it goes again with the same id', async () => {
    await enqueue(txn('q1'))
    // the server as the migration has it: a client id it already has returns that row
    const rows = new Map<string, Record<string, unknown>>()
    let lose = 1
    const m = mockDb({
      add_transaction: (args) => {
        const id = args.p_client_id as string
        if (!rows.has(id)) rows.set(id, args)
        return lose-- > 0 ? offline : { data: id }
      },
    })
    const first = await syncQueue(deps(m))
    expect(first).toMatchObject({ sent: [], waiting: 1 })
    expect(queueSnapshot().entries.map((e) => e.state)).toEqual(['waiting'])
    const second = await syncQueue(deps(m))
    expect(second.sent.map((e) => e.id)).toEqual(['q1'])
    expect(m.callsTo('add_transaction').map((c) => c.args.p_client_id)).toEqual(['q1', 'q1'])
    expect(rows.size).toBe(1)
    expect(queueSnapshot().entries).toEqual([])
  })

  test('two triggers at once make one run: each add is sent once', async () => {
    await enqueue(txn('q1'))
    const m = mockDb({ add_transaction: (args) => ({ data: args.p_client_id }) })
    const a = syncQueue(deps(m))
    const b = syncQueue(deps(m))
    expect(a).toBe(b)
    await a
    expect(m.callsTo('add_transaction')).toHaveLength(1)
  })

  test('a refusal needs attention with the database\'s words, and the rest still go', async () => {
    await enqueue(txn('q1', { accountId: 'cash', payee: 'Farmers market' }))
    await enqueue(txn('q2'))
    const m = mockDb({
      add_transaction: (args) => (args.p_account === 'cash' ? { error: { code: 'P0001', message: 'account Cash is closed' } } : { data: args.p_client_id }),
    })
    const r = await syncQueue(deps(m))
    expect(r.refused.map((e) => e.id)).toEqual(['q1'])
    expect(r.sent.map((e) => e.id)).toEqual(['q2'])
    expect(queueSnapshot().entries.map((e) => [e.id, e.state, e.error])).toEqual([['q1', 'attention', 'Account Cash is closed']])
    // it is not sent again by itself
    await syncQueue(deps(m))
    expect(m.callsTo('add_transaction')).toHaveLength(2)
  })

  test('still unreachable: the run stops and the order is kept', async () => {
    await enqueue(txn('q1'))
    await enqueue(txn('q2'))
    const m = mockDb({ add_transaction: offline })
    const r = await syncQueue(deps(m))
    expect(m.callsTo('add_transaction')).toHaveLength(1)
    expect(r).toMatchObject({ sent: [], refused: [], waiting: 2 })
  })

  test('an entry open in a form is left to the form', async () => {
    await enqueue(txn('q1'))
    await enqueue(txn('q2'))
    const release = holdEntry('q1')
    const m = mockDb({ add_transaction: (args) => ({ data: args.p_client_id }) })
    await syncQueue(deps(m))
    expect(m.callsTo('add_transaction').map((c) => c.args.p_client_id)).toEqual(['q2'])
    release()
  })

  test('a split: the row with its client id, then its lines on that row', async () => {
    const lines = [{ amount: -1000, category_id: 'groceries', transfer_account_id: null, memo: null },
      { amount: -285, category_id: 'fun', transfer_account_id: null, memo: null }]
    await enqueue(txn('q1', { categoryId: null }, { lines } as Partial<NewQueued>))
    const m = mockDb({ add_transaction: (args) => ({ data: args.p_client_id }), save_split: { data: null } })
    await syncQueue(deps(m))
    expect(m.callsTo('add_transaction')[0]!.args).toMatchObject({ p_client_id: 'q1', p_category: null })
    expect(m.callsTo('save_split')[0]!.args).toMatchObject({ p_txn: 'q1', p_lines: lines })
    expect(queueSnapshot().entries).toEqual([])
  })

  test('a transfer goes through save_transfer with its client id', async () => {
    await enqueue({ kind: 'transfer', id: 't1', budgetId: B, repeat: null, input: {
      budgetId: B, transferId: null, date: '2027-02-02', fromAccountId: 'current', toAccountId: 'cash', amount: 2000, toAmount: null,
      categoryId: null, memo: 'market',
    } })
    const m = mockDb({ save_transfer: (args) => ({ data: args.p_client_id }) })
    await syncQueue(deps(m))
    expect(m.callsTo('save_transfer')[0]!.args).toMatchObject({ p_client_id: 't1', p_transfer: null, p_from_account: 'current', p_amount: 2000 })
  })

  test('a database without the client id (taken back): the add goes without it, and that is remembered', async () => {
    await enqueue(txn('q1'))
    const m = mockDb({
      add_transaction: (args) => ('p_client_id' in args
        ? { error: { code: 'PGRST202', message: 'Could not find the function public.add_transaction' } } : { data: 'server-id' }),
    })
    const r = await syncQueue(deps(m))
    expect(r.sent).toHaveLength(1)
    expect(offlineAddsSupport()).toBe(false)
    expect(localStorage.getItem('every-euro:offline-adds')).toBe('no')
  })
})

describe('the probe', () => {
  test('22004 from the new function: yes; PGRST202: no; no connection: not known', async () => {
    const yes = mockDb({ add_transaction: { error: { code: '22004', message: 'the date is required' } } })
    expect(await probeOfflineAdds(yes.db)).toBe(true)
    expect(yes.callsTo('add_transaction')[0]!.args).toEqual({ p_account: null, p_date: null, p_amount: null, p_client_id: null })
    expect(await probeOfflineAdds(mockDb({ add_transaction: { error: { code: 'PGRST202', message: 'not found' } } }).db)).toBe(false)
    expect(await probeOfflineAdds(mockDb({ add_transaction: offline }).db)).toBe(null)
  })
})

describe('the screens kept for an offline start', () => {
  test('only what an add needs: the lists, the registers and this month; never reports, review, connections or logins', () => {
    expect(isPersisted(['budgets'])).toBe(true)
    for (const part of ['accounts', 'register', 'categories', 'groups', 'payees']) {
      expect(isPersisted(['budget', B, part, 'x'])).toBe(true)
    }
    for (const part of ['month', 'category-months', 'assignments']) {
      expect(isPersisted(['budget', B, part, '2026-10'], '2026-10')).toBe(true)
      expect(isPersisted(['budget', B, part, '2026-09'], '2026-10')).toBe(false)
    }
    for (const key of [['budget', B, 'review'], ['budget', B, 'reports', 'x'], ['budget', B, 'targets'], ['budget', B, 'scheduled'],
                       ['budget', B, 'net-worth'], ['budget', B, 'connections'], ['budget', B, 'account', 'a1', 'broker'], ['session'], ['budgets', 'x']]) {
      expect(isPersisted(key)).toBe(false)
    }
  })

  test('a register goes into the snapshot cut to its newest rows', () => {
    const qc = new QueryClient()
    const rows = Array.from({ length: 200 }, (_, i) => ({ id: `r${i}`, date: '2026-10-01' }))
    qc.setQueryData(['budget', B, 'register', 'a1'], rows)
    qc.setQueryData(['budget', B, 'accounts'], [{ account_id: 'a1' }])
    const state = snapshotOf(qc)
    const register = state.queries.find((q) => q.queryKey[2] === 'register')
    expect((register?.state.data as unknown[]).length).toBe(REGISTER_ROWS_KEPT)
    expect((register?.state.data as { id: string }[])[0]?.id).toBe('r0')
    expect(qc.getQueryData(['budget', B, 'register', 'a1'])).toHaveLength(200) // the live cache is untouched
  })

  test('restored for the same login and build within two days; another login, build or age is dropped', async () => {
    const qc = new QueryClient()
    qc.setQueryData(['budget', B, 'accounts'], [{ account_id: 'current' }])
    qc.setQueryData(['budget', B, 'connections'], ['secret-ish'])
    const state = snapshotOf(qc)
    expect(state.queries.map((q) => q.queryKey)).toEqual([['budget', B, 'accounts']])
    await idbPut('cache', { build: BUILD, savedAt: 1_000, userId: 'u1', state }, 'queries')

    const fresh = new QueryClient()
    expect(await restoreQueries(fresh, 'u2', 2_000)).toBe(false)
    expect(await idbGet('cache', 'queries')).toBeUndefined()

    await idbPut('cache', { build: BUILD, savedAt: 1_000, userId: 'u1', state }, 'queries')
    expect(await restoreQueries(fresh, 'u1', 1_000 + MAX_AGE_MS + 1)).toBe(false)
    await idbPut('cache', { build: 'another', savedAt: 1_000, userId: 'u1', state }, 'queries')
    expect(await restoreQueries(fresh, 'u1', 2_000)).toBe(false)

    await idbPut('cache', { build: BUILD, savedAt: 1_000, userId: 'u1', state }, 'queries')
    expect(await restoreQueries(fresh, 'u1', 2_000)).toBe(true)
    expect(fresh.getQueryData(['budget', B, 'accounts'])).toEqual([{ account_id: 'current' }])
  })

  test('written after a listed query loads, for the signed-in login only', async () => {
    vi.restoreAllMocks()
    const qc = new QueryClient()
    let who: string | null = null
    const stop = persistQueries(qc, () => who, 0)
    await qc.fetchQuery({ queryKey: ['budget', B, 'categories'], queryFn: async () => [{ id: 'groceries' }] })
    await new Promise((r) => setTimeout(r, 20))
    expect(await idbGet('cache', 'queries')).toBeUndefined()
    who = 'u1'
    await qc.fetchQuery({ queryKey: ['budget', B, 'payees'], queryFn: async () => [{ id: 'p1' }] })
    await new Promise((r) => setTimeout(r, 20))
    const snap = await idbGet<{ userId: string; state: { queries: { queryKey: unknown[] }[] } }>('cache', 'queries')
    expect(snap?.userId).toBe('u1')
    expect(snap?.state.queries.map((q) => q.queryKey[2]).sort()).toEqual(['categories', 'payees'])
    stop()
  })
})
