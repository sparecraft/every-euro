// Bank connections (docs/bank-sync.md §3, §8, §9, data-model.md §2): the owner's connections with their
// bank accounts and latest runs (row-level security shows a person only their own), starting a
// consent through eb-auth-start, finishing it from /auth/callback through eb-callback, linking a
// bank account to an account (map_bank_account, then apply_held_rows while rows wait), "Sync now"
// through eb-sync-now (one per 10 minutes), and the duplicate guard of a budget (sync_health).
// M3c: each feed's health (v_connection_health, which also shows another person's feed linked into
// a shared budget), the connections' own alerts, adding a connection (the owner's insert under
// row-level security) and disconnecting one through eb-disconnect.
import { check, DbError } from '../lib/errors'
import type { IsoDate } from '../lib/dates'
import type { Db } from './db'

export const connectionKeys = {
  all: ['connections'] as const,
  list: ['connections', 'list'] as const,
  accounts: ['connections', 'bank-accounts'] as const,
  runs: ['connections', 'runs'] as const,
  summary: (bankAccountId: string) => ['connections', 'summary', bankAccountId] as const,
  health: (budgetId: string) => ['connections', 'health', budgetId] as const,
  feeds: ['connections', 'feeds'] as const,
  alerts: ['connections', 'alerts'] as const,
}

export type ConnectionStatus = 'pending' | 'active' | 'expiring' | 'needs_reconsent' | 'error' | 'revoked'

export interface Connection {
  id: string
  aspsp_name: string
  aspsp_country: string
  /** the owner's Enable Banking application (not a secret) and the name of the secret holding its key */
  eb_application_id?: string
  key_secret_name?: string
  status: ConnectionStatus
  valid_until: string | null
  last_success_at: string | null
  last_error_code: string | null
  created_at: string
}

export interface BankAccount {
  id: string
  connection_id: string
  name: string | null
  iban_masked: string | null
  currency: string | null
  account_id: string | null
  balance_amount: number | null
  balance_type: string | null
  balance_date: IsoDate | null
  /** the newest booked date a completed fetch saw */
  last_booked_date?: IsoDate | null
  /** the linked account, when the owner can see it */
  accounts: { name: string; budget_id: string } | null
}

export interface SyncRun {
  id: string
  job: string
  connection_id: string | null
  status: 'running' | 'ok' | 'partial' | 'error'
  started_at: string
  finished_at: string | null
  error_code: string | null
  rows_new: number
  rows_updated: number
  rows_pending: number
  rows_held: number
  hop: number
}

/** bank_account_summary(): what the mapping screen offers for a new account. */
export interface BankAccountSummary {
  bank_account_id: string
  name: string | null
  currency: string | null
  balance_amount: number | null
  balance_type: string | null
  balance_date: IsoDate | null
  held_rows: number
  booked_rows: number
  earliest: IsoDate | null
  latest: IsoDate | null
  opening_balance: number | null
  opened_on: IsoDate | null
}

/** map_bank_account() and each account of apply_held_rows(). */
export interface ApplyResult {
  applied: number
  remaining: number
  new?: number
  duplicate?: number
  matched?: number
  held?: number
  error?: string
}

export async function fetchConnections(db: Db): Promise<Connection[]> {
  return check(await db.from('bank_connections')
    .select('id, aspsp_name, aspsp_country, eb_application_id, key_secret_name, status, valid_until, last_success_at, last_error_code, created_at')
    .order('created_at')) as Connection[]
}

export async function fetchBankAccounts(db: Db): Promise<BankAccount[]> {
  return check(await db.from('bank_accounts')
    .select('id, connection_id, name, iban_masked, currency, account_id, balance_amount, balance_type, balance_date, last_booked_date, accounts(name, budget_id)')
    .order('name')) as unknown as BankAccount[]
}

/** The newest bank runs (the page shows each connection's latest). */
export async function fetchRuns(db: Db): Promise<SyncRun[]> {
  return check(await db.from('sync_runs')
    .select('id, job, connection_id, status, started_at, finished_at, error_code, rows_new, rows_updated, rows_pending, rows_held, hop')
    .not('connection_id', 'is', null)
    .order('started_at', { ascending: false }).limit(20)) as SyncRun[]
}

export async function fetchSummary(db: Db, bankAccountId: string): Promise<BankAccountSummary> {
  return check(await db.rpc('bank_account_summary', { p_bank_account: bankAccountId })) as BankAccountSummary
}

export async function mapBankAccount(db: Db, bankAccountId: string, accountId: string): Promise<ApplyResult> {
  return check(await db.rpc('map_bank_account', { p_bank_account: bankAccountId, p_account: accountId })) as ApplyResult
}

export async function applyHeldRows(db: Db, connectionId: string): Promise<{ accounts: (ApplyResult & { bank_account_id: string })[]; remaining: number }> {
  return check(await db.rpc('apply_held_rows', { p_connection: connectionId })) as {
    accounts: (ApplyResult & { bank_account_id: string })[]; remaining: number
  }
}

export interface WaitingOutcome {
  imported: number
  remaining: number
  error: string | null
}

/** apply_held_rows() until one bank account has nothing left waiting, an error stops it, or the
 * rounds run out (500 rows a round). `start` is what map_bank_account() already did. */
export async function importWaiting(db: Db, connectionId: string, bankAccountId: string, opts: {
  start?: WaitingOutcome
  onProgress?: (remaining: number) => void
  rounds?: number
} = {}): Promise<WaitingOutcome> {
  let { imported, remaining, error } = opts.start ?? { imported: 0, remaining: 1, error: null }
  for (let round = 0; remaining > 0 && !error && round < (opts.rounds ?? 200); round++) {
    opts.onProgress?.(remaining)
    const next = await applyHeldRows(db, connectionId)
    const mine = next.accounts.find((a) => a.bank_account_id === bankAccountId)
    if (!mine) return { imported, remaining: 0, error }  // nothing of this account waits any more
    imported += mine.applied
    error = mine.error ?? null
    remaining = mine.remaining
  }
  return { imported, remaining, error }
}

/** A failed Edge Function call: `code` is the function's own error code when it gave one, and
 * `payload` the rest of its answer (retry_after, run_id). */
export class FunctionError extends DbError {
  constructor(readonly status: number, code: string, message: string, readonly payload: Record<string, unknown> = {}) {
    super({ code, message })
    this.name = 'FunctionError'
  }
}

async function invoke<T>(db: Db, name: string, body: Record<string, unknown>): Promise<T> {
  const { data, error } = await db.functions.invoke(name, { body })
  if (!error) return data as T
  const response = (error as { context?: unknown }).context
  let status = 0
  let code = 'unreachable'
  let payload: Record<string, unknown> = {}
  if (response instanceof Response) {
    status = response.status
    const parsed = await response.clone().json().catch(() => null) as Record<string, unknown> | null
    if (parsed && typeof parsed === 'object') payload = parsed
    code = typeof payload.error === 'string' ? payload.error : `http_${status}`
  }
  throw new FunctionError(status, code, connectionErrorText(code, payload), payload)
}

const MESSAGES: Record<string, string> = {
  state_invalid: 'This link was already used or has expired. Start again from Bank connections in the app.',
  not_found: 'That bank connection is not one of yours.',
  aspsp_unknown: 'Enable Banking does not list this bank for the connection’s country.',
  eb_key_missing: 'The bank key for this connection is not set up yet; ask your instance owner.',
  unreachable: 'The server could not be reached. Check the connection and try again.',
  not_owner: 'Only the person who connected this bank can sync it.',
  not_active: 'This connection needs its consent renewed before it can sync.',
  busy: 'A fetch of this connection is already running; it shows here as it goes.',
  psu_unknown: 'Your device’s address did not reach the server, so the bank would count this as a background fetch. Try again.',
}
export function connectionErrorText(code: string, payload: Record<string, unknown> = {}): string {
  if (code === 'aspsp_unknown' && Array.isArray(payload.aspsps)) {
    // eb-auth-start sends the names it does list for the country, so a near miss can be fixed
    const names = payload.aspsps.filter((n): n is string => typeof n === 'string')
    if (names.length > 0) {
      const shown = names.slice(0, 12).join(', ')
      return `${MESSAGES.aspsp_unknown} It lists: ${shown}${names.length > 12 ? `, and ${names.length - 12} more` : ''}.`
    }
  }
  if (code === 'cooldown') {
    const seconds = typeof payload.retry_after === 'number' ? payload.retry_after : SYNC_NOW_COOLDOWN_MS / 1000
    return `Sync now works once every 10 minutes; try again in ${Math.max(1, Math.ceil(seconds / 60))} min.`
  }
  return MESSAGES[code] ?? `The bank connection failed (${code}).`
}

/** eb-auth-start: the bank's consent page for one of your connections. */
export async function startConsent(db: Db, connectionId: string): Promise<{ url: string; valid_until: string }> {
  return invoke(db, 'eb-auth-start', { connection_id: connectionId })
}

/** eb-callback: hands the bank's code and the state back; the initial pull (or a renewal's) starts. */
export async function finishConsent(db: Db, code: string, state: string): Promise<{
  run_id: string; accounts: number; renewed?: boolean; history_gap?: { from: IsoDate; to: IsoDate } | null
}> {
  return invoke(db, 'eb-callback', { code, state })
}

/** eb-sync-now refuses a second run within this long (bank-sync.md §8). */
export const SYNC_NOW_COOLDOWN_MS = 10 * 60_000

/** eb-sync-now: a fetch now, with this device's address and user agent; follow the run over Realtime. */
export async function syncNow(db: Db, connectionId: string): Promise<{ run_id: string }> {
  return invoke(db, 'eb-sync-now', { connection_id: connectionId })
}

/** Milliseconds until Sync now is allowed again for a connection (0: now), from its runs. */
export function cooldownLeft(runs: SyncRun[], connectionId: string, nowMs: number): number {
  const last = runs.filter((r) => r.connection_id === connectionId && r.job === 'eb-sync-now')
    .map((r) => Date.parse(r.started_at)).filter((t) => !Number.isNaN(t))
    .reduce((a, b) => Math.max(a, b), Number.NEGATIVE_INFINITY)
  return Math.max(0, last + SYNC_NOW_COOLDOWN_MS - nowMs)
}

/** sync_health(): the duplicate guard of one budget (M3b). */
export interface SyncHealth {
  budget_id: string
  budget_name: string
  duplicate_count: number
  two_bank_id_count: number
  duplicates: { account_id: string; account_name: string; date: IsoDate; amount: number; count: number; transaction_ids: string[] }[]
  two_bank_ids: { transaction_id: string; account_id: string; references: string[] }[]
}

export async function fetchSyncHealth(db: Db, budgetId: string): Promise<SyncHealth | null> {
  return check(await db.rpc('sync_health', { p_budget: budgetId })) as SyncHealth | null
}

/** v_connection_health(): one bank feed and its connection's health (M3c). */
export interface FeedHealth {
  bank_account_id: string
  connection_id: string
  owner_user_id: string
  owner_name: string
  aspsp_name: string
  status: ConnectionStatus
  valid_until: string | null
  days_to_expiry: number | null
  last_success_at: string | null
  last_error_code: string | null
  feed_name: string | null
  iban_masked: string | null
  currency: string | null
  last_booked_date: IsoDate | null
  balance_amount: number | null
  balance_type: string | null
  balance_date: IsoDate | null
  account_id: string | null
  account_name: string | null
  budget_id: string | null
  budget_name: string | null
  waiting_rows: number
  open_alerts: number
}

export async function fetchFeedHealth(db: Db): Promise<FeedHealth[]> {
  return (check(await db.rpc('v_connection_health', {})) as FeedHealth[] | null) ?? []
}

/** An open alert about a connection or one of its feeds (no budget): consent, sync, history gap. */
export interface ConnectionAlert {
  id: string
  kind: string
  message: string
  dedupe_key: string
  created_at: string
}

export async function fetchConnectionAlerts(db: Db): Promise<ConnectionAlert[]> {
  return (check(await db.from('alerts').select('id, kind, message, dedupe_key, created_at')
    .is('budget_id', null).is('resolved_at', null).order('created_at')) as ConnectionAlert[] | null) ?? []
}

/** The connection or feed an alert is about: its dedupe key ends with that id. */
export function alertSubject(a: ConnectionAlert): string {
  return a.dedupe_key.slice(a.dedupe_key.indexOf(':') + 1)
}

export interface NewConnection {
  aspsp_name: string
  aspsp_country: string
  eb_application_id: string
  key_secret_name: string
}

/** A connection of the signed-in person's (the database makes them its owner), not connected yet. */
export async function addConnection(db: Db, values: NewConnection): Promise<{ id: string }> {
  const rows = check(await db.from('bank_connections').insert(values).select('id')) as { id: string }[] | null
  const row = rows?.[0]
  if (!row) throw new DbError({ message: 'The connection was not saved.' })
  return row
}

/** eb-disconnect: closes the bank session, then the connection is revoked (feeds and history kept),
 * or deleted when it never connected. */
export async function disconnectConnection(db: Db, connectionId: string): Promise<{
  status: 'revoked' | 'deleted'; bank_session: 'closed' | 'already_closed' | 'none'
}> {
  return invoke(db, 'eb-disconnect', { connection_id: connectionId })
}

/** Whole days until the consent ends (negative once it has), or null without a session. */
export function daysLeft(validUntil: string | null, nowMs: number): number | null {
  if (!validUntil) return null
  const ms = Date.parse(validUntil)
  return Number.isNaN(ms) ? null : Math.floor((ms - nowMs) / 86_400_000)
}
