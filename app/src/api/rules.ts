// Payee rules (docs/bank-sync.md §5–§6, data-model.md §4): the aliases on the raw bank payee,
// exact, then prefix, then regex, by priority. A rule is made with add_payee_alias (the same
// pattern again replaces its payee, category and auto-approval), edited through the table
// (row-level security and column grants: priority, category, auto-approval), removed with
// delete_payee_alias; apply_rules re-runs them over the budget's unapproved imported rows.
// rules_health says how they are doing this month (M4).
import type { IsoDate } from '../lib/dates'
import { check, DbError } from '../lib/errors'
import type { Db } from './db'

export const rulesKeys = {
  list: (budgetId: string) => ['budget', budgetId, 'rules'] as const,
  health: (budgetId: string) => ['budget', budgetId, 'rules-health'] as const,
}

export type MatchKind = 'exact' | 'prefix' | 'regex'

export interface PayeeRule {
  id: string
  pattern: string
  match_kind: MatchKind
  /** lower runs first within a kind */
  priority: number
  payee_id: string
  category_id: string | null
  auto_approve: boolean
  hits: number
  created_by: string | null
  created_at: string
}

export const RULES_LIMIT = 500
const KIND_ORDER: Record<MatchKind, number> = { exact: 0, prefix: 1, regex: 2 }

/** The budget's rules in the order they are tried: exact, prefix, regex; by priority, then the oldest. */
export async function fetchRules(db: Db, budgetId: string): Promise<PayeeRule[]> {
  const rows = check(await db.from('payee_aliases')
    .select('id, pattern, match_kind, priority, payee_id, category_id, auto_approve, hits, created_by, created_at')
    .eq('budget_id', budgetId).order('priority').order('created_at').limit(RULES_LIMIT)) as PayeeRule[] | null
  return [...(rows ?? [])].sort((a, b) => KIND_ORDER[a.match_kind] - KIND_ORDER[b.match_kind] || a.priority - b.priority
    || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
}

export interface NewRule {
  budgetId: string
  pattern: string
  kind: MatchKind
  /** the clean payee name, created if new */
  payee: string
  categoryId: string | null
  autoApprove: boolean
}

export async function addRule(db: Db, r: NewRule): Promise<string> {
  return check(await db.rpc('add_payee_alias', {
    p_budget: r.budgetId, p_pattern: r.pattern, p_kind: r.kind, p_payee: r.payee, p_category: r.categoryId,
    p_auto_approve: r.autoApprove,
  })) as string
}

export interface RulePatch {
  priority: number
  category_id: string | null
  auto_approve: boolean
}

export async function updateRule(db: Db, id: string, patch: RulePatch): Promise<void> {
  const rows = check(await db.from('payee_aliases').update(patch).eq('id', id).select('id')) as { id: string }[] | null
  if (!rows || rows.length === 0) throw new DbError({ message: 'This rule is gone; the list is reloaded.' })
}

export async function deleteRule(db: Db, id: string): Promise<void> {
  check(await db.rpc('delete_payee_alias', { p_alias: id }))
}

/** Re-runs the rules over the budget's unapproved imported rows; the rows changed. */
export async function applyRules(db: Db, budgetId: string): Promise<number> {
  return (check(await db.rpc('apply_rules', { p_budget: budgetId })) as number | null) ?? 0
}

/** rules_health(): this month's auto-approvals, what the review list holds, payees the rules miss. */
export interface RulesHealth {
  budget_id: string
  month: IsoDate
  auto_approved: number
  imported: number
  needs_human: number
  unapproved: number
  uncategorised: number
  needs_review: number
  pending_stale: number
  payees_without_default: { payee_id: string; name: string; rows: number; last_date: IsoDate }[]
}

export async function fetchRulesHealth(db: Db, budgetId: string): Promise<RulesHealth | null> {
  return check(await db.rpc('rules_health', { p_budget: budgetId })) as RulesHealth | null
}

/** What the rules page and the rule options say about each kind. */
export const KIND_LABELS: Record<MatchKind, string> = {
  exact: 'is exactly',
  prefix: 'starts with',
  regex: 'matches the pattern',
}
