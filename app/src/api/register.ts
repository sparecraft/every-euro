// Accounts and the register (data-model.md §4, budget-rules.md §5–§10). Every edit that carries
// a version goes through an RPC that compares it (EE409 when stale). The review list reads the
// register rows of its splits here too (fetchSplitRows), since v_review does not say which they are.
import { check, CONFLICT } from '../lib/errors'
import type { IsoDate } from '../lib/dates'
import type { Db } from './db'
import type { AccountBalance, AccountKind, Cleared, Payee, RegisterRow } from './types'

export const registerKeys = {
  accounts: (budgetId: string) => ['budget', budgetId, 'accounts'] as const,
  register: (budgetId: string, accountId: string) => ['budget', budgetId, 'register', accountId] as const,
  /** the combined register of a scope's open accounts, the newest `limit` rows */
  combined: (budgetId: string, scope: AccountScope, accountIds: string[], limit: number) =>
    ['budget', budgetId, 'register', 'combined', scope, accountIds.join(','), limit] as const,
  /** the budget-currency amounts of the uncleared rows of a scope's foreign-currency accounts */
  unclearedForeign: (budgetId: string, accountIds: string[]) => ['budget', budgetId, 'uncleared-foreign', accountIds.join(',')] as const,
  payees: (budgetId: string) => ['budget', budgetId, 'payees'] as const,
  split: (budgetId: string, txnId: string) => ['budget', budgetId, 'split', txnId] as const,
  transfer: (budgetId: string, transferId: string) => ['budget', budgetId, 'transfer', transferId] as const,
  /** the rows a row could be linked with as a transfer (transfer_partners) */
  partners: (budgetId: string, txnId: string, amount: number | null = null, date: IsoDate | null = null) =>
    ['budget', budgetId, 'transfer-partners', txnId, amount, date] as const,
  /** every row of the budget, for the register's search (fetchSearchPool; never in the offline snapshot) */
  searchPool: (budgetId: string) => ['budget', budgetId, 'search-pool'] as const,
}

export const REGISTER_LIMIT = 200
/** The combined register loads this many rows at a time ("Load more" asks for the next ones). */
export const COMBINED_PAGE = 100

/** The combined register's scopes: every open account, the on-budget ones, or the off-budget ones. */
export type AccountScope = 'all' | 'cash' | 'tracking'
export const SCOPES: AccountScope[] = ['all', 'cash', 'tracking']

/** The combined register's ?scope= (all, the default, has none), as the router validates it. */
export function scopeSearch(search: Record<string, unknown>): { scope?: 'cash' | 'tracking' } {
  return search.scope === 'cash' || search.scope === 'tracking' ? { scope: search.scope } : {}
}

/** An open account of the scope (closed accounts are in no combined register). */
export function inScope(a: AccountBalance, scope: AccountScope): boolean {
  return !a.closed && (scope === 'all' || a.on_budget === (scope === 'cash'))
}

const REGISTER_COLUMNS = 'id, date, account_id, account_name, on_budget, account_currency, payee_id, payee_name, ' +
  'category_id, category_name, role, transfer_id, transfer_account_id, transfer_account_name, amount, amount_budget, ' +
  'fx_rate_micro, memo, cleared, approved, kind, is_split, lines, version, bank_payee_raw, bank_status, needs_review, auto_approved, ' +
  // how the person had a row before the bank's payment joined it (bank-sync.md §4 "Rows the app wrote meet the bank's")
  'matched:source_ref->matched'

/** account_balances() as of today in Dublin (the server's wrapper). */
export async function fetchAccounts(db: Db, budgetId: string): Promise<AccountBalance[]> {
  return check(await db.rpc('account_balances', { p_budget: budgetId })) as AccountBalance[]
}

/** account_balances() through another day: the cleared balance to compare with a bank balance of that day. */
export async function fetchAccountsAsOf(db: Db, budgetId: string, asOf: IsoDate): Promise<AccountBalance[]> {
  return check(await db.rpc('account_balances', { p_budget: budgetId, p_as_of: asOf })) as AccountBalance[]
}

/** The newest rows of one account, always filtered and limited (CLAUDE.md: egress). */
export async function fetchRegister(db: Db, budgetId: string, accountId: string, limit = REGISTER_LIMIT): Promise<RegisterRow[]> {
  return check(await db.from('v_transactions').select(REGISTER_COLUMNS)
    .eq('budget_id', budgetId).eq('account_id', accountId)
    .order('date', { ascending: false }).order('created_at', { ascending: false }).limit(limit)) as unknown as RegisterRow[]
}

/** The register's search reads at most this many rows, newest first (every row of the real budgets fits). */
export const SEARCH_CAP = 10_000
const SEARCH_PAGE = 1000 // PostgREST's max_rows (supabase/config.toml): a page asks for exactly this many
/** A pool older than this is read again in full when a search opens; younger, only what changed. A
 *  renamed category, payee or account touches no transaction, so its new name reaches the pool
 *  with the next full read. */
export const SEARCH_POOL_FRESH_MS = 10 * 60_000
const CHUNK = 200 // ids per in.(…) filter, so the URL stays short
// updated_at is now(), the writing transaction's start: a long write (a bank sync) that began
// before the last delta and committed after it carries an older stamp, so each delta looks this
// far back (the rows it reads again are merged in unchanged)
const DELTA_OVERLAP_MS = 2 * 60_000

/** Every row of a budget for the register's search, and how far it has caught up. */
export interface SearchPool {
  rows: RegisterRow[]
  /** the newest updated_at the pool has seen (transactions), the start of the next delta */
  syncedAt: string | null
  /** when the pool was last read in full (ms) */
  loadedAt: number
  /** the history went on past SEARCH_CAP */
  capped: boolean
}

// the register's columns and each row's stamp, so a delta knows which rows it holds already
const POOL_COLUMNS = `${REGISTER_COLUMNS}, updated_at`

const newestFirst = (a: RegisterRow, b: RegisterRow) => (a.date === b.date ? (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) : a.date < b.date ? 1 : -1)

async function rowsById(db: Db, budgetId: string, ids: string[]): Promise<RegisterRow[]> {
  const out: RegisterRow[] = []
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK)
    out.push(...(check(await db.from('v_transactions').select(POOL_COLUMNS).eq('budget_id', budgetId).in('id', chunk)
      .limit(chunk.length)) as unknown as RegisterRow[] | null ?? []))
  }
  return out
}

/**
 * The lines of every split of the budget, paged by id: a line's change (categorised on Review, a
 * merge of categories, a transfer ended) stamps no row, so each delta reads them again. Only the
 * ids and the lines: a few hundred splits are one short request.
 */
async function splitLines(db: Db, budgetId: string): Promise<Pick<RegisterRow, 'id' | 'lines'>[]> {
  const out: Pick<RegisterRow, 'id' | 'lines'>[] = []
  for (;;) {
    let q = db.from('v_transactions').select('id, lines').eq('budget_id', budgetId).eq('is_split', true)
    if (out.length > 0) q = q.gt('id', out[out.length - 1]!.id)
    const page = (check(await q.order('id').limit(SEARCH_PAGE)) as Pick<RegisterRow, 'id' | 'lines'>[] | null) ?? []
    out.push(...page)
    if (page.length < SEARCH_PAGE || out.length >= SEARCH_CAP) return out
  }
}

/**
 * Every row of the budget, newest first, for the register's search (RegisterSearch.tsx), which
 * filters it on the phone. Read in full the first time and once `previous` is older than
 * SEARCH_POOL_FRESH_MS: pages of SEARCH_PAGE by keyset on (date, id), so rows sharing a date and a
 * creation time (a YNAB load) are neither skipped nor read twice, up to SEARCH_CAP. Otherwise only
 * what changed since `previous.syncedAt` (transactions.updated_at, soft deletes included; rows are
 * never deleted for good) and the splits, whose lines change unstamped, are read again and merged
 * in; when nothing did, `previous` itself comes back.
 */
export async function fetchSearchPool(db: Db, budgetId: string, previous?: SearchPool, now = Date.now()): Promise<SearchPool> {
  const stamp = async (): Promise<string | null> => (check(await db.from('transactions').select('updated_at').eq('budget_id', budgetId)
    .order('updated_at', { ascending: false }).limit(1)) as { updated_at: string }[] | null)?.[0]?.updated_at ?? null
  // an empty budget (no stamp yet) is read in full again: that costs one short request
  if (previous && previous.syncedAt !== null && now - previous.loadedAt < SEARCH_POOL_FRESH_MS) {
    const since = new Date(Date.parse(previous.syncedAt) - DELTA_OVERLAP_MS).toISOString()
    const [changedRes, splits] = await Promise.all([
      db.from('transactions').select('id, deleted_at, updated_at').eq('budget_id', budgetId)
        .gt('updated_at', since).order('updated_at').limit(SEARCH_PAGE),
      splitLines(db, budgetId),
    ])
    const changed = (check(changedRes) as { id: string; deleted_at: string | null; updated_at: string }[] | null) ?? []
    // as many as a page: more may have changed than were read, so the whole history is read again
    if (changed.length < SEARCH_PAGE) {
      const byId = new Map(previous.rows.map((r) => [r.id, r]))
      const gone = changed.filter((c) => c.deleted_at !== null && byId.has(c.id)).map((c) => c.id)
      // the overlap reads the newest changes again: a row already held at its stamp is not
      const stale = new Set(changed.filter((c) => c.deleted_at === null && byId.get(c.id)?.updated_at !== c.updated_at).map((c) => c.id))
      // a split not held yet comes whole; a held one whose lines changed takes the new lines
      const relined = splits.filter((x) => {
        const held = byId.get(x.id)
        if (!held) stale.add(x.id)
        return held && !stale.has(x.id) && JSON.stringify(held.lines) !== JSON.stringify(x.lines)
      })
      const syncedAt = changed.reduce((m, c) => (c.updated_at > m ? c.updated_at : m), previous.syncedAt)
      if (gone.length === 0 && relined.length === 0 && stale.size === 0) {
        return syncedAt === previous.syncedAt ? previous : { ...previous, syncedAt }
      }
      const fresh = await rowsById(db, budgetId, [...stale])
      for (const id of gone) byId.delete(id)
      for (const x of relined) byId.set(x.id, { ...byId.get(x.id)!, lines: x.lines })
      for (const r of fresh) byId.set(r.id, r)
      return { ...previous, rows: [...byId.values()].sort(newestFirst), syncedAt }
    }
  }
  const syncedAt = await stamp()
  const seen = new Map<string, RegisterRow>()
  let last: RegisterRow | null = null
  let capped = false
  for (;;) {
    let q = db.from('v_transactions').select(POOL_COLUMNS).eq('budget_id', budgetId)
    if (last) q = q.or(`date.lt.${last.date},and(date.eq.${last.date},id.lt.${last.id})`)
    const page = (check(await q.order('date', { ascending: false }).order('id', { ascending: false }).limit(SEARCH_PAGE)) as unknown as
      RegisterRow[] | null) ?? []
    for (const r of page) seen.set(r.id, r)
    if (page.length < SEARCH_PAGE) break
    if (seen.size >= SEARCH_CAP) {
      capped = true
      break
    }
    last = page[page.length - 1]!
  }
  return { rows: [...seen.values()].sort(newestFirst), syncedAt, loadedAt: now, capped }
}

/** The newest rows of several accounts together, filtered and limited like one account's. */
export async function fetchCombinedRegister(db: Db, budgetId: string, accountIds: string[], limit: number): Promise<RegisterRow[]> {
  return check(await db.from('v_transactions').select(REGISTER_COLUMNS)
    .eq('budget_id', budgetId).in('account_id', accountIds)
    .order('date', { ascending: false }).order('created_at', { ascending: false }).limit(limit)) as unknown as RegisterRow[]
}

/** The register rows of the given transactions that are splits (the review list's split rows), limited. */
export async function fetchSplitRows(db: Db, budgetId: string, ids: string[]): Promise<RegisterRow[]> {
  return (check(await db.from('v_transactions').select(REGISTER_COLUMNS)
    .eq('budget_id', budgetId).in('id', ids).eq('is_split', true).limit(ids.length)) as unknown as RegisterRow[] | null) ?? []
}

/**
 * Per foreign-currency account, the budget-currency sum of its uncleared rows (rules §12: each at
 * its own rate), so the combined register's cleared total in the budget currency is exact.
 * Uncleared rows are few; the read is still limited.
 */
export async function fetchUnclearedBudget(db: Db, accountIds: string[]): Promise<Map<string, number>> {
  const rows = check(await db.from('transactions').select('account_id, amount_budget')
    .in('account_id', accountIds).eq('cleared', 'uncleared').is('deleted_at', null).limit(2000)) as
    { account_id: string; amount_budget: number }[] | null
  const out = new Map<string, number>()
  for (const r of rows ?? []) out.set(r.account_id, (out.get(r.account_id) ?? 0) + r.amount_budget)
  return out
}

export interface ScopeTotals {
  /** the sum of balance_budget: the figure the sidebar and the accounts page show */
  balance: number
  cleared: number
  uncleared: number
}

/**
 * A scope's balances in the budget currency. Balance is account_balances' balance_budget summed;
 * Cleared takes a budget-currency account's cleared balance as it is and a foreign one's
 * balance_budget less its uncleared rows' amount_budget; Uncleared is the difference.
 */
export function scopeTotals(accounts: AccountBalance[], budgetCurrency: string, unclearedForeign: Map<string, number>): ScopeTotals {
  let balance = 0
  let cleared = 0
  for (const a of accounts) {
    balance += a.balance_budget
    cleared += a.currency === budgetCurrency ? a.cleared_balance : a.balance_budget - (unclearedForeign.get(a.account_id) ?? 0)
  }
  return { balance, cleared, uncleared: balance - cleared }
}

export async function fetchPayees(db: Db, budgetId: string): Promise<Payee[]> {
  return check(await db.from('payees').select('id, name').eq('budget_id', budgetId).order('name').limit(1000)) as Payee[]
}

export interface SplitLineRow {
  id: string
  amount: number
  category_id: string | null
  transfer_id: string | null
  memo: string | null
  sort_order: number
}
export interface SplitDetail {
  lines: (SplitLineRow & { transfer_account_id: string | null })[]
}

/** A split's lines with each transfer line's partner account (to keep partners by id). */
export async function fetchSplit(db: Db, txnId: string): Promise<SplitDetail> {
  const lines = check(await db.from('transaction_lines').select('id, amount, category_id, transfer_id, memo, sort_order')
    .eq('transaction_id', txnId).order('sort_order')) as SplitLineRow[]
  const transferIds = lines.map((l) => l.transfer_id).filter((x): x is string => x !== null)
  const partners = transferIds.length === 0 ? [] : check(await db.from('transactions').select('transfer_id, account_id')
    .in('transfer_id', transferIds).is('deleted_at', null)) as { transfer_id: string; account_id: string }[]
  return {
    lines: lines.map((l) => ({
      ...l, transfer_account_id: partners.find((p) => p.transfer_id === l.transfer_id)?.account_id ?? null,
    })),
  }
}

export interface TransferSide {
  id: string
  account_id: string
  amount: number
  category_id: string | null
  memo: string | null
  date: IsoDate
}

export async function fetchTransferSides(db: Db, transferId: string): Promise<TransferSide[]> {
  return check(await db.from('transactions').select('id, account_id, amount, category_id, memo, date')
    .eq('transfer_id', transferId).is('deleted_at', null).order('amount')) as TransferSide[]
}

export interface TransactionInput {
  accountId: string
  date: IsoDate
  amount: number
  payee: string | null
  categoryId: string | null
  memo: string | null
  cleared: Cleared
  approved: boolean
  /**
   * A foreign-currency row's budget-currency amount set by hand (rules §12), signed like the
   * amount; absent or null keeps the stored one (or reprices it when the amount or date moves).
   */
  amountBudget?: number | null
}

/**
 * How long an add that carries a client id waits for an answer before the form keeps it on the
 * phone instead (a weak signal on the tram can hang a request for a minute). Sending it again is
 * safe: the database answers a known client id with the row it already has.
 */
export const ADD_TIMEOUT_MS = 15_000

/** The query with a time limit, when the client supports one (the test client does not). */
function timed<Q>(query: Q): Q {
  const q = query as Q & { abortSignal?: (signal: AbortSignal) => Q }
  return typeof q.abortSignal === 'function' && typeof AbortSignal.timeout === 'function'
    ? q.abortSignal(AbortSignal.timeout(ADD_TIMEOUT_MS)) : query
}

/**
 * add_transaction. `clientId`, when the database takes one (offline/queue.ts), is the new row's
 * id and makes sending the same add twice leave one row (data-model.md §4 "Offline adds").
 */
export async function addTransaction(db: Db, t: TransactionInput, clientId?: string): Promise<string> {
  const args: Record<string, unknown> = {
    p_account: t.accountId, p_date: t.date, p_amount: t.amount, p_payee: t.payee, p_category: t.categoryId,
    p_memo: t.memo, p_cleared: t.cleared, p_approved: t.approved,
  }
  if (clientId === undefined) return check(await db.rpc('add_transaction', args)) as string
  return check(await timed(db.rpc('add_transaction', { ...args, p_client_id: clientId }))) as string
}

/** The whole editable state with the version read; returns the new version. */
export async function updateTransaction(db: Db, id: string, version: number, t: TransactionInput): Promise<number> {
  const args: Record<string, unknown> = {
    p_txn: id, p_version: version, p_account: t.accountId, p_date: t.date, p_amount: t.amount, p_payee: t.payee,
    p_category: t.categoryId, p_memo: t.memo, p_cleared: t.cleared, p_approved: t.approved,
  }
  if (t.amountBudget != null) args.p_amount_budget = t.amountBudget
  return check(await db.rpc('update_transaction', args)) as number
}

/** A register row's current state as update_transaction takes it. */
export function stateOf(row: RegisterRow): TransactionInput {
  return {
    accountId: row.account_id, date: row.date, amount: row.amount, payee: row.payee_name, categoryId: row.category_id,
    memo: row.memo, cleared: row.cleared, approved: row.approved,
  }
}

// Many rows at once (the registers' selection) ------------------------------------------------------

/** One row's change in a bulk write: the version read, the state to write and the state to put back. */
export interface RowWrite {
  id: string
  version: number
  next: TransactionInput
  prev: TransactionInput
}

/** A row as a bulk write left it: its new version, and the states for an Undo. */
export interface RowWritten {
  id: string
  version: number
  next: TransactionInput
  prev: TransactionInput
}

/**
 * A bulk write that changed nothing in the end: a row had changed since it was read (code EE409,
 * so isConflict says "try again"), or a write was refused (the first refusal's code and message).
 * `stuck` counts rows written before the refusal that could not be put back (normally none).
 */
export class BulkWriteError extends Error {
  readonly code: string | undefined
  readonly stuck: number
  constructor(message: string, code: string | undefined, stuck = 0) {
    super(message)
    this.name = 'BulkWriteError'
    this.code = code
    this.stuck = stuck
  }
}

/** The current version and review flag of rows (a bulk write's check that nothing changed), limited. */
export async function fetchRowStates(db: Db, budgetId: string, ids: string[]): Promise<Map<string, { version: number; needs_review: string | null }>> {
  // CHUNK ids at a time: a search's results can be thousands of rows, past the URL's and max_rows' limits
  const out = new Map<string, { version: number; needs_review: string | null }>()
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK)
    const rows = (check(await db.from('v_transactions').select('id, version, needs_review')
      .eq('budget_id', budgetId).in('id', chunk).limit(chunk.length)) as { id: string; version: number; needs_review: string | null }[] | null) ?? []
    for (const r of rows) out.set(r.id, { version: r.version, needs_review: r.needs_review ?? null })
  }
  return out
}

/** Rows whose version is not the one read (or that are gone): a bulk write refuses them all. */
export function staleOf(reads: { id: string; version: number }[], states: Map<string, { version: number }>): string[] {
  return reads.filter((r) => states.get(r.id)?.version !== r.version).map((r) => r.id)
}

const CONCURRENT = 4

/** Runs `job` over `items`, a few at a time, settling every one. */
async function settleAll<T, R>(items: T[], job: (item: T) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  const out: PromiseSettledResult<R>[] = new Array(items.length)
  let next = 0
  const lane = async () => {
    while (next < items.length) {
      const i = next++
      try { out[i] = { status: 'fulfilled', value: await job(items[i]!) } } catch (e) { out[i] = { status: 'rejected', reason: e } }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENT, items.length) }, lane))
  return out
}

const codeOf = (e: unknown) => (typeof e === 'object' && e !== null && typeof (e as { code?: unknown }).code === 'string'
  ? (e as { code: string }).code : undefined)

/**
 * update_transaction for every row, all or nothing: first the versions are read again and any row
 * that changed since refuses the whole write (nothing is written); then the rows are written a few
 * at a time, and if one is refused (a change that came in between) the ones already written are
 * put back with the versions they got. Returns each row's new version.
 */
export async function writeRows(db: Db, budgetId: string, writes: RowWrite[]): Promise<RowWritten[]> {
  if (writes.length === 0) return []
  const stale = staleOf(writes, await fetchRowStates(db, budgetId, writes.map((w) => w.id)))
  if (stale.length > 0) {
    throw new BulkWriteError(`${stale.length === 1 ? 'A row' : `${stale.length} rows`} changed since the register was read`, CONFLICT)
  }
  const results = await settleAll(writes, (w) => updateTransaction(db, w.id, w.version, w.next))
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
  const done: RowWritten[] = writes.flatMap((w, i) => {
    const r = results[i]!
    return r.status === 'fulfilled' ? [{ id: w.id, version: r.value, next: w.next, prev: w.prev }] : []
  })
  if (!failed) return done
  // put back what was written, newest version first
  const back = await settleAll(done, (d) => updateTransaction(db, d.id, d.version, d.prev))
  const stuck = back.filter((r) => r.status === 'rejected').length
  const reason: unknown = failed.reason
  throw new BulkWriteError(reason instanceof Error ? reason.message : String(reason), codeOf(reason), stuck)
}

/** What a bulk categorise does with the rows chosen: the ones it writes, and the ones it leaves. */
export interface CategorisePlan {
  /** plain on-budget rows not already in the category */
  change: RegisterRow[]
  /** plain on-budget rows already in it */
  same: RegisterRow[]
  /** a split's categories are on its lines */
  splits: number
  transfers: number
  /** rows of tracking (off-budget) accounts take no category */
  offBudget: number
}

export function planCategorise(rows: RegisterRow[], categoryId: string | null): CategorisePlan {
  const plan: CategorisePlan = { change: [], same: [], splits: 0, transfers: 0, offBudget: 0 }
  for (const r of rows) {
    if (!r.on_budget) plan.offBudget += 1
    else if (r.is_split) plan.splits += 1
    else if (r.transfer_id !== null) plan.transfers += 1
    else if (r.category_id === categoryId) plan.same.push(r)
    else plan.change.push(r)
  }
  return plan
}

/** Sets the category of the plan's rows (update_transaction, the rest as it was), all or nothing. */
export async function categoriseRows(db: Db, budgetId: string, rows: RegisterRow[], categoryId: string | null): Promise<RowWritten[]> {
  return writeRows(db, budgetId, rows.map((r) => ({ id: r.id, version: r.version, prev: stateOf(r), next: { ...stateOf(r), categoryId } })))
}

/** Puts back what categoriseRows wrote (its Undo), with the versions it returned: all or nothing. */
export async function restoreRows(db: Db, budgetId: string, written: RowWritten[]): Promise<RowWritten[]> {
  return writeRows(db, budgetId, written.map((w) => ({ id: w.id, version: w.version, next: w.prev, prev: w.next })))
}

export interface ApproveResult {
  approved: number
  /** rows with a review flag (a reverted payment, a possible duplicate or transfer): they wait for a look in Review */
  flagged: number
  /** chosen rows that were approved already */
  already: number
}

/**
 * Approves the chosen rows that are not approved yet in one approve() call (all or nothing), after
 * reading their versions again: a row changed since refuses them all (EE409). A row with a review
 * flag is left for Review, as its "Approve all" does.
 */
export async function approveRows(db: Db, budgetId: string, rows: RegisterRow[]): Promise<ApproveResult> {
  const waiting = rows.filter((r) => !r.approved)
  const already = rows.length - waiting.length
  if (waiting.length === 0) return { approved: 0, flagged: 0, already }
  const states = await fetchRowStates(db, budgetId, waiting.map((r) => r.id))
  const stale = staleOf(waiting, states)
  if (stale.length > 0) {
    throw new BulkWriteError(`${stale.length === 1 ? 'A row' : `${stale.length} rows`} changed since the register was read`, CONFLICT)
  }
  const flagged = waiting.filter((r) => states.get(r.id)?.needs_review)
  const ids = waiting.filter((r) => !states.get(r.id)?.needs_review).map((r) => r.id)
  if (ids.length > 0) check(await db.rpc('approve', { p_ids: ids }))
  return { approved: ids.length, flagged: flagged.length, already }
}

export async function deleteTransaction(db: Db, id: string, version: number): Promise<number> {
  return check(await db.rpc('delete_transaction', { p_txn: id, p_version: version })) as number
}

export interface TransferInput {
  budgetId: string
  transferId: string | null
  date: IsoDate
  fromAccountId: string
  toAccountId: string
  /** positive, leaves the from account */
  amount: number
  /** positive, arrives in the to account when its currency differs */
  toAmount: number | null
  categoryId: string | null
  memo: string | null
}

/** save_transfer; a new transfer's `clientId` works as addTransaction's. */
export async function saveTransfer(db: Db, t: TransferInput, clientId?: string): Promise<string> {
  const args: Record<string, unknown> = {
    p_budget: t.budgetId, p_transfer: t.transferId, p_date: t.date, p_from_account: t.fromAccountId,
    p_to_account: t.toAccountId, p_amount: t.amount, p_to_amount: t.toAmount, p_category: t.categoryId, p_memo: t.memo,
    p_amount_budget: null,
  }
  if (clientId === undefined) return check(await db.rpc('save_transfer', args)) as string
  return check(await timed(db.rpc('save_transfer', { ...args, p_client_id: clientId }))) as string
}

/** A row transfer_partners() offers to link (bank-sync.md §7 "Transfers in the payee field"). */
export interface TransferPartner {
  id: string
  date: IsoDate
  bank_date: IsoDate | null
  account_id: string
  account_name: string
  payee_name: string | null
  bank_payee_raw: string | null
  amount: number
  amount_budget: number
  memo: string | null
  category_id: string | null
  category_name: string | null
  /** the bank has not booked it yet */
  pending: boolean
  /** a bank feed or a CSV import confirmed it */
  from_bank: boolean
}

/** For the row as saved, or with the amount and date the edit form has (null: the saved ones). */
export async function fetchTransferPartners(db: Db, txnId: string, amount: number | null = null,
                                            date: IsoDate | null = null): Promise<TransferPartner[]> {
  const args: Record<string, unknown> = { p_txn: txnId }
  if (amount !== null) args.p_amount = amount
  if (date !== null) args.p_date = date
  return (check(await db.rpc('transfer_partners', args)) as TransferPartner[] | null) ?? []
}

export interface SetTransferInput {
  txnId: string
  version: number
  /** the other account */
  accountId: string
  /** a row there to link; null: a new other side is made there */
  partnerId: string | null
  /** on the on-budget side of an on/off-budget transfer; null otherwise */
  categoryId: string | null
  /** positive, what moves in the other account when its currency differs (a new side only) */
  otherAmount: number | null
}

export interface SetTransferResult {
  transfer_id: string
  partner_id: string
  /** the other side was made, not linked */
  created: boolean
  version: number
}

/** set_transfer: the row becomes a transfer with the account (a transfer with another one is ended first). */
export async function setTransfer(db: Db, t: SetTransferInput): Promise<SetTransferResult> {
  return check(await db.rpc('set_transfer', {
    p_txn: t.txnId, p_version: t.version, p_account: t.accountId, p_partner: t.partnerId, p_category: t.categoryId,
    p_other_amount: t.otherAmount,
  })) as SetTransferResult
}

export interface UndoTransferResult {
  version: number
  /** the row's date now (a side the transfer re-dated has its own back) */
  date: IsoDate
  partner_id: string | null
  /** the other side went with it: only the transfer had made it */
  partner_deleted: boolean
}

/** What unmatch_transaction did: the person's row, its version, and the bank's part as a row of its own. */
export interface UnmatchResult {
  id: string
  version: number
  new_id: string
}

/** "Not the same payment": the row gets back what the person had entered, and the bank's payment
 *  becomes a row of its own, unapproved (bank-sync.md §4 "Rows the app wrote meet the bank's"). */
export async function unmatchTransaction(db: Db, txnId: string, version: number): Promise<UnmatchResult> {
  return check(await db.rpc('unmatch_transaction', { p_txn: txnId, p_version: version })) as UnmatchResult
}

/** undo_transfer: the row stops being a transfer (budget-rules.md §5 "Ending a transfer"). */
export async function undoTransfer(db: Db, txnId: string, version: number): Promise<UndoTransferResult> {
  return check(await db.rpc('undo_transfer', { p_txn: txnId, p_version: version })) as UndoTransferResult
}

export interface SplitLineInput {
  id?: string
  amount: number
  category_id: string | null
  transfer_account_id: string | null
  memo: string | null
}

/** What became of a transfer line's other side when save_split ended its transfer (rules §6). */
export interface EndedSide {
  partner_id: string
  account_id: string
  account_name: string
  /** it went with the line: only the transfer had made it */
  partner_deleted: boolean
}

/**
 * The whole list of lines; an empty list un-splits the row. A split's date changes only here,
 * with its lines (update_transaction refuses it), so a foreign-currency split is repriced and
 * its lines reallocated together. A transfer line removed, given a category instead or moved to
 * another account ends its transfer (rules §6): returns what became of each other side. A
 * database before migration 20261026100000 answers with the id alone, and nothing is said.
 */
export async function saveSplit(db: Db, txnId: string, lines: SplitLineInput[], date: IsoDate | null = null): Promise<EndedSide[]> {
  const r = check(await db.rpc('save_split', { p_txn: txnId, p_lines: lines, p_amount: null, p_date: date })) as
    { ended?: EndedSide[] } | string | null
  return r !== null && typeof r === 'object' && Array.isArray(r.ended) ? r.ended : []
}

export interface AdjustmentResult {
  adjustment_id: string | null
  adjustment: number
  reconciled?: number
  fx_adjustment_id?: string | null
  fx_adjustment?: number
}

export async function reconcileAccount(db: Db, accountId: string, bankBalance: number, asOf: IsoDate): Promise<AdjustmentResult> {
  return check(await db.rpc('reconcile_account', { p_account: accountId, p_bank_balance: bankBalance, p_as_of: asOf })) as AdjustmentResult
}

export async function setOffBudgetBalance(db: Db, accountId: string, balance: number, asOf: IsoDate): Promise<AdjustmentResult> {
  return check(await db.rpc('set_offbudget_balance', { p_account: accountId, p_balance: balance, p_as_of: asOf })) as AdjustmentResult
}

export async function closeAccount(db: Db, accountId: string, asOf: IsoDate): Promise<AdjustmentResult> {
  return check(await db.rpc('close_account', { p_account: accountId, p_as_of: asOf })) as AdjustmentResult
}

export interface OpenAccountInput {
  budgetId: string
  name: string
  kind: AccountKind
  onBudget: boolean
  openedOn: IsoDate
  balance: number
  /** ISO code; null or absent: the budget's currency */
  currency?: string | null
}

export async function openAccount(db: Db, a: OpenAccountInput): Promise<string> {
  return check(await db.rpc('open_account', {
    p_budget: a.budgetId, p_name: a.name, p_kind: a.kind, p_on_budget: a.onBudget, p_opened_on: a.openedOn,
    p_balance: a.balance, p_currency: a.currency ?? null,
  })) as string
}
