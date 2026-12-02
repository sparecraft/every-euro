// The review list (v_review, docs/bank-sync.md §12) and its one-tap actions: approve, set a
// category, rename the payee (optionally as a rule for every row like it, with a category and
// auto-approval), pick the partner of an ambiguous transfer or say it is not one, remove a
// pending row, settle PTSB's possible duplicates (same payment or a separate one), say whether a
// bank row is a payment the person entered (resolve_possible_match), settle a bank row held before
// its account opened (already in the budget, or import it), dismiss an alert. Splitting a row is
// the register's save_split (the split sheet).
// v_review and splits: a split parent's own items (unapproved, needs_review, pending_stale) carry
// no category, since its categories are on its lines; each uncategorised line is an item of its
// own (uncategorised, with line_id), so a split whose every line has a category has none.
import type { IsoDate } from '../lib/dates'
import { check } from '../lib/errors'
import type { Db } from './db'
import { addRule, applyRules } from './rules'

export const reviewKeys = {
  list: (budgetId: string) => ['budget', budgetId, 'review'] as const,
  candidates: (budgetId: string, txnId: string) => ['budget', budgetId, 'transfer-candidates', txnId] as const,
  fxCandidates: (budgetId: string, txnId: string) => ['budget', budgetId, 'fx-transfer-candidates', txnId] as const,
  /** the register rows of the list's splits (v_review does not say which rows are splits) */
  splits: (budgetId: string, ids: string[]) => ['budget', budgetId, 'review', 'splits', ids.join(',')] as const,
}

export type ReviewKind = 'unapproved' | 'uncategorised' | 'needs_review' | 'pending_stale' | 'held_row' | 'alert'
  | 'unmapped_bank_account'

export interface ReviewItem {
  item: ReviewKind
  transaction_id: string | null
  line_id: string | null
  ref_id: string | null
  date: IsoDate | null
  account_id: string | null
  account_name: string | null
  payee_name: string | null
  bank_payee_raw: string | null
  amount: number | null
  amount_budget: number | null
  detail: string | null
  category_id: string | null
  category_name: string | null
  approved: boolean | null
  version: number | null
  on_budget: boolean | null
  transfer_id: string | null
  rule: string | null
  /** the row is a pending one ("Remove" on its card); null before migration 20261026120000 */
  pending?: boolean | null
  /** for a possible_match row: the row the person entered that it may be */
  match?: MatchedEntry | null
}

/** A row typed by hand or entered by a schedule that a bank row may be (bank-sync.md §4 "Rows the app wrote meet the bank's"). */
export interface MatchedEntry {
  id: string
  date: IsoDate
  amount: number
  payee_name: string | null
  memo: string | null
  category_name: string | null
}

const COLUMNS = 'item, transaction_id, line_id, ref_id, date, account_id, account_name, payee_name, bank_payee_raw, ' +
  'amount, amount_budget, detail, category_id, category_name, approved, version, on_budget, transfer_id, rule'
// appended to v_review by migration 20261026120000
const MATCH_COLUMNS = `${COLUMNS}, pending, match`

export const REVIEW_LIMIT = 500

export async function fetchReview(db: Db, budgetId: string): Promise<ReviewItem[]> {
  const read = (columns: string) => db.from('v_review').select(columns).eq('budget_id', budgetId)
    .order('date', { ascending: false }).limit(REVIEW_LIMIT)
  const res = await read(MATCH_COLUMNS)
  // a database without the migration yet (a draft ahead of `db push`): the list without the new columns
  if (res.error?.code === '42703') return check(await read(COLUMNS)) as unknown as ReviewItem[]
  return check(res) as unknown as ReviewItem[]
}

export async function approve(db: Db, ids: string[]): Promise<number> {
  return check(await db.rpc('approve', { p_ids: ids })) as number
}

/** A transaction or a split line; null is Uncategorised. */
export async function setCategory(db: Db, rowId: string, categoryId: string | null): Promise<void> {
  check(await db.rpc('set_category', { p_row: rowId, p_category: categoryId }))
}

export interface RenameInput {
  budgetId: string
  txnId: string
  name: string
  /** the raw bank payee: with it, an exact rule renames every row like this, now and later */
  alwaysFor: string | null
  /** the rule's category (on-budget rows only) and whether it approves them */
  categoryId?: string | null
  autoApprove?: boolean
}

/** Renames the row; with a rule, also the budget's other waiting rows like it: their count, else null. */
export async function renamePayee(db: Db, r: RenameInput): Promise<number | null> {
  check(await db.rpc('set_payee', { p_txn: r.txnId, p_name: r.name }))
  return r.alwaysFor ? alwaysRename(db, r.budgetId, r.alwaysFor, r.name, r.categoryId ?? null, r.autoApprove ?? false) : null
}

/** An exact rule on the raw bank payee, then the rules again over the waiting rows; the rows changed. */
export async function alwaysRename(db: Db, budgetId: string, raw: string, name: string, categoryId: string | null,
                                   autoApprove: boolean): Promise<number> {
  await addRule(db, { budgetId, pattern: raw, kind: 'exact', payee: name, categoryId, autoApprove: autoApprove && categoryId !== null })
  return applyRules(db, budgetId)
}

export interface Candidate {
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
}

export async function fetchCandidates(db: Db, txnId: string): Promise<Candidate[]> {
  return check(await db.rpc('transfer_candidates', { p_txn: txnId })) as Candidate[]
}

/** A partner in an account of another currency (bank-sync.md §7: linked by hand, priced from the EUR side). */
export interface FxCandidate extends Candidate {
  currency: string
}

export async function fetchFxCandidates(db: Db, txnId: string): Promise<FxCandidate[]> {
  return (check(await db.rpc('fx_transfer_candidates', { p_txn: txnId })) as FxCandidate[] | null) ?? []
}

export async function linkTransfer(db: Db, a: string, b: string): Promise<string> {
  return check(await db.rpc('link_transfer', { p_a: a, p_b: b })) as string
}

/** Sets a review flag aside without approving: "Not a transfer" (1 cleared, 0 already clear; EE409 when the flag changed). */
export async function clearReviewFlag(db: Db, txnId: string, flag: string): Promise<number> {
  return check(await db.rpc('clear_review_flag', { p_txn: txnId, p_flag: flag })) as number
}

/** "Remove" on a pending row, stale or not: soft-deleted, its key kept so the bank cannot bring it
 *  back; a pending row the person had entered keeps their entry and loses only the bank's part (bank-sync.md §4). */
export async function dismissPending(db: Db, txnId: string, version: number): Promise<number> {
  return check(await db.rpc('dismiss_pending', { p_txn: txnId, p_version: version })) as number
}

/** A bank row that may be a row the person entered: the same payment (that row takes the bank's
 *  place and keeps its category and memo) or a separate one (the question goes). */
export async function resolvePossibleMatch(db: Db, txnId: string, same: boolean, version: number): Promise<void> {
  check(await db.rpc('resolve_possible_match', { p_txn: txnId, p_same: same, p_version: version }))
}

/** PTSB's possible duplicate of a register row: the same payment, or a separate one to import. */
export async function resolvePossibleDuplicate(db: Db, txnId: string, same: boolean): Promise<void> {
  check(await db.rpc('resolve_possible_duplicate', { p_txn: txnId, p_same: same }))
}

/** What resolve_held_row did: dismissed, or the import's counts (new 1, or matched 1 when a twin turned up). */
export interface HeldResolved {
  row_id: string
  dismissed: boolean
  new: number
  matched: number
  duplicate: number
  held: number
}

/**
 * A bank row held because it is dated before its account opened (bank-sync.md §4 "Migrated history
 * and held rows"): already in the budget (kept aside, never imported), or imported as a new row.
 */
export async function resolveHeldRow(db: Db, rowId: string, importIt: boolean): Promise<HeldResolved> {
  return check(await db.rpc('resolve_held_row', { p_row: rowId, p_import: importIt })) as HeldResolved
}

/** The kinds public.alerts allows (its check constraint, sync_tables migration). */
export type AlertKind = 'sync_failed' | 'consent_expiring' | 'needs_reconsent' | 'unmapped_bank_account' | 'review_pile'
  | 'pending_stale' | 'held_rows' | 'over_assigned' | 'history_gap' | 'possible_duplicate'

export const ALERT_TITLES: Record<AlertKind, string> = {
  sync_failed: 'Bank sync not working',
  consent_expiring: 'Bank access ends soon',
  needs_reconsent: 'Bank access needs renewing',
  unmapped_bank_account: 'Bank account to link',
  review_pile: 'Rows waiting over a week',
  pending_stale: 'Pending too long',
  held_rows: 'Held bank rows',
  over_assigned: 'Over-assigned',
  history_gap: 'Gap in the bank history',
  possible_duplicate: 'Possible duplicate',
}

/** v_review's alert detail is "<kind>: <message>" (the database writes the sentence): a title for
 *  a known kind and the sentence; any other text stays whole, without a title. */
export function splitAlert(detail: string | null): { title: string | null; body: string } {
  const text = detail ?? ''
  const colon = text.indexOf(': ')
  const kind = colon > 0 ? text.slice(0, colon) : ''
  return Object.hasOwn(ALERT_TITLES, kind)
    ? { title: ALERT_TITLES[kind as AlertKind], body: text.slice(colon + 2) }
    : { title: null, body: text }
}

/** The alert kinds fixed from Bank connections (renew, reconnect, link a feed). */
export const CONNECTION_ALERTS: ReadonlySet<AlertKind> = new Set<AlertKind>([
  'consent_expiring', 'needs_reconsent', 'sync_failed', 'history_gap', 'unmapped_bank_account',
])

/** The kind of a v_review alert's detail ("<kind>: <message>"), or null for any other text. */
export function alertKind(detail: string | null): AlertKind | null {
  const text = detail ?? ''
  const colon = text.indexOf(': ')
  const kind = colon > 0 ? text.slice(0, colon) : ''
  return Object.hasOwn(ALERT_TITLES, kind) ? kind as AlertKind : null
}

export async function dismissAlert(db: Db, alertId: string): Promise<void> {
  check(await db.from('alerts').update({ resolved_at: new Date().toISOString() }).eq('id', alertId))
}
