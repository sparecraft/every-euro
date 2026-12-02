// An account's settings (data-model.md §4 update_account, apply_account_held_rows; budget-rules.md
// §7, §10), its Trading 212 link (broker_links: the owner inserts their own row, delete_broker_link
// removes it) and the net worth view (v_net_worth, rules §12).
import { check } from '../lib/errors'
import type { IsoDate } from '../lib/dates'
import type { Db } from './db'
import { slotsOf, type MyProfile } from './profile'
import type { AccountKind } from './types'

export const accountKeys = {
  details: (budgetId: string, accountId: string) => ['budget', budgetId, 'account', accountId] as const,
  held: (budgetId: string, accountId: string) => ['budget', budgetId, 'account', accountId, 'held'] as const,
  starting: (budgetId: string, accountId: string) => ['budget', budgetId, 'account', accountId, 'starting'] as const,
  broker: (budgetId: string, accountId: string) => ['budget', budgetId, 'account', accountId, 'broker'] as const,
  overridden: (budgetId: string, accountId: string) => ['budget', budgetId, 'account', accountId, 'overridden'] as const,
  overriddenIn: (budgetId: string, accountIds: string[]) => ['budget', budgetId, 'overridden', accountIds.join(',')] as const,
  netWorth: (budgetId: string) => ['budget', budgetId, 'net-worth'] as const,
}

export interface AccountDetails {
  id: string
  name: string
  kind: AccountKind
  on_budget: boolean
  currency: string
  note: string | null
  opened_on: IsoDate
  closed_at: string | null
  /** a migrated account's YNAB export date: rows held from before it are the review list's (bank-sync.md §4) */
  cutover_on: IsoDate | null
}

export async function fetchAccountDetails(db: Db, accountId: string): Promise<AccountDetails | null> {
  const rows = check(await db.from('accounts').select('id, name, kind, on_budget, currency, note, opened_on, closed_at, cutover_on')
    .eq('id', accountId).limit(1)) as AccountDetails[] | null
  return rows?.[0] ?? null
}

/** The account's earliest live starting balance: the rows dated before it are the ones it counts (rules §7). */
export async function fetchStartingBalance(db: Db, accountId: string): Promise<{ date: IsoDate; amount: number } | null> {
  const rows = check(await db.from('transactions').select('date, amount')
    .eq('account_id', accountId).eq('kind', 'starting_balance').is('deleted_at', null)
    .order('date').limit(1)) as { date: IsoDate; amount: number }[] | null
  return rows?.[0] ?? null
}

export interface AccountSaved {
  account_id: string
  name: string
  note: string | null
  opened_on: IsoDate
  cutover_on: IsoDate | null
  /** rows held before_opening that now fall on or after the opening date */
  held_ready: number
  held_ready_from: IsoDate | null
  held_waiting: number
  held_waiting_from: IsoDate | null
  /** a migrated account's rows from before its cutover: the review list's only */
  held_review: number
  held_review_from: IsoDate | null
}

export async function updateAccount(db: Db, accountId: string, a: { name: string; note: string | null; openedOn: IsoDate | null }) {
  return check(await db.rpc('update_account', {
    p_account: accountId, p_name: a.name, p_note: a.note, p_opened_on: a.openedOn,
  })) as AccountSaved
}

export interface HeldApplied {
  applied: number
  new: number
  duplicate: number
  matched: number
  held: number
  sum: number
  /** `rows`: the new rows dated before the starting balance, the only ones taken out of it */
  rebase: { starting_balance_id: string; from: number; to: number; date: IsoDate; rows: number } | null
  held_waiting: number
  held_waiting_from: IsoDate | null
  held_review: number
  held_review_from: IsoDate | null
}

export async function applyAccountHeldRows(db: Db, accountId: string, rebase: boolean): Promise<HeldApplied> {
  return check(await db.rpc('apply_account_held_rows', { p_account: accountId, p_rebase: rebase })) as HeldApplied
}

export interface HeldRow {
  ref_id: string
  date: IsoDate
  amount: number
}

/** The account's rows an import held because they were dated before it opened (v_review). */
export async function fetchHeldBeforeOpening(db: Db, budgetId: string, accountId: string): Promise<HeldRow[]> {
  const rows = check(await db.from('v_review').select('ref_id, date, amount')
    .eq('budget_id', budgetId).eq('item', 'held_row').eq('account_id', accountId).eq('detail', 'before_opening')
    .order('date').limit(500)) as HeldRow[] | null
  return rows ?? []
}

/** The ids of the account's rows whose budget-currency amount a person set (rules §12). */
export async function fetchOverridden(db: Db, accountId: string): Promise<Set<string>> {
  const rows = check(await db.from('transactions').select('id')
    .eq('account_id', accountId).eq('amount_budget_overridden', true).is('deleted_at', null)
    .order('date', { ascending: false }).limit(500)) as { id: string }[] | null
  return new Set((rows ?? []).map((r) => r.id))
}

/** The same for several accounts (the combined register's foreign-currency ones). */
export async function fetchOverriddenIn(db: Db, accountIds: string[]): Promise<Set<string>> {
  const rows = check(await db.from('transactions').select('id')
    .in('account_id', accountIds).eq('amount_budget_overridden', true).is('deleted_at', null)
    .order('date', { ascending: false }).limit(500)) as { id: string }[] | null
  return new Set((rows ?? []).map((r) => r.id))
}

// Trading 212 (bank-sync.md §10 "As built (M6)") ---------------------------------------------------

/** The key names a link may use: the Edge Function secrets <name>_KEY and <name>_SECRET (slots 1–4). */
export type BrokerKey = `T212_${1 | 2 | 3 | 4}`

/** The Trading 212 key choices for the signed-in person: their own slot's, or all four before slots. */
export function brokerKeysFor(profile: MyProfile | null | undefined): { name: BrokerKey; label: string }[] {
  return slotsOf(profile).map(({ slot, owner }) => {
    const name = `T212_${slot}` as BrokerKey
    return { name, label: `${owner}’s Trading 212 (${name})` }
  })
}

export interface BrokerLink {
  id: string
  secret_prefix: string
  last_balance_at: string | null
  last_error_code: string | null
}

/** Only the owner sees a link (row-level security): a link the other person made is not shown. */
export async function fetchBrokerLink(db: Db, accountId: string): Promise<BrokerLink | null> {
  const rows = check(await db.from('broker_links').select('id, secret_prefix, last_balance_at, last_error_code')
    .eq('account_id', accountId).limit(1)) as BrokerLink[] | null
  return rows?.[0] ?? null
}

export async function linkBroker(db: Db, accountId: string, key: BrokerKey): Promise<string> {
  const rows = check(await db.from('broker_links').insert({ account_id: accountId, provider: 'trading212', secret_prefix: key })
    .select('id')) as { id: string }[] | null
  return rows?.[0]?.id ?? ''
}

export async function unlinkBroker(db: Db, linkId: string): Promise<void> {
  check(await db.rpc('delete_broker_link', { p_link: linkId }))
}

// Net worth (v_net_worth) ---------------------------------------------------------------------------

export interface NetWorthRow {
  account_id: string
  account_name: string
  kind: AccountKind
  on_budget: boolean
  currency: string
  balance_native: number
  balance_budget: number
  rate_micro: number | null
  rate_date: IsoDate | null
  /** the native balance at the latest ECB rate, in the budget currency; null without a rate */
  indicative: number | null
  unrealised: number | null
}

export async function fetchNetWorth(db: Db, budgetId: string): Promise<NetWorthRow[]> {
  const rows = check(await db.from('v_net_worth')
    .select('account_id, account_name, kind, on_budget, currency, balance_native, balance_budget, rate_micro, rate_date, indicative, unrealised')
    .eq('budget_id', budgetId).eq('closed', false).order('on_budget', { ascending: false }).order('account_name').limit(200)) as NetWorthRow[] | null
  return rows ?? []
}

/** 1080000 → "1.0800": a rate in micro-units, at least four decimals, never through a float. */
export function formatRate(micro: number): string {
  const whole = Math.floor(micro / 1_000_000)
  const frac = String(micro % 1_000_000).padStart(6, '0').replace(/0{1,2}$/, '')
  return `${whole}.${frac.length < 4 ? frac.padEnd(4, '0') : frac}`
}
