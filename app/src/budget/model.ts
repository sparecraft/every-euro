// The budget screen's shape, computed from what the server sends: groups of categories with
// assigned, activity and available for one month, the Uncategorised line, and the status strips
// (budget-rules.md §2 and §13). No budget number is computed here; the engine's numbers are only
// grouped and summed. A snoozed target (§13) is never underfunded: the engine sends 0, and the
// list leaves it out by its state too. assignsDirectly and coverSources say how the Underfunded
// list's "+" funds a row. The stored targets only say what kind each is and, for a weekly one, how
// many weeks its month has, for the bar (SpendingBar).
import type { Target } from '../api/targets'
import type { Assignment, Category, CategoryGroup, CategoryMonth, MonthSummary, TargetState } from '../api/types'
import { monthOf, type Month } from '../lib/dates'

export interface CategoryLine {
  id: string
  name: string
  groupId: string | null
  /** the group's name, null when it has none (shown under "Other") */
  groupName: string | null
  hidden: boolean
  /** what the category brought into the month (rules §3) */
  carryIn: number
  assigned: number
  activity: number
  available: number
  /** the assignment row's version, null when there is none yet (assign() takes it) */
  version: number | null
  underfunded: number | null
  /** the engine's view of the category's target this month (rules §13), null without one */
  target: TargetView | null
}

export interface TargetView {
  state: TargetState
  needed: number
  underfunded: number
  progress: number
  /** T, or T_m for a weekly target */
  amount: number | null
  /** what the target still lacks, T − funded − assigned (at least 0): an overdue target's shortfall,
   *  which the engine no longer asks for (rules §13) */
  shortfall: number
  dueMonth: string | null
  monthsLeft: number | null
  /** spending (monthly, weekly, by date: spending counts against it) or balance (a balance to build) */
  kind: 'spending' | 'balance'
  /** the bar's sections: a weekly target's weeks in the month (T_m / T), else 1 */
  sections: number
}

export interface GroupBlock {
  id: string | null
  name: string
  categories: CategoryLine[]
  assigned: number
  activity: number
  available: number
}

export interface BudgetView {
  groups: GroupBlock[]
  hidden: CategoryLine[]
  /** shown when it holds anything (rules §3: computed like a category with nothing assigned) */
  uncategorised: { activity: number; available: number } | null
  /** every assignable category, for pickers */
  all: CategoryLine[]
  /** visible categories whose target asks for more this month, in screen order */
  underfunded: CategoryLine[]
  underfundedTotal: number
  /** visible categories whose target is snoozed this month (rules §13: it asks for nothing), in screen order */
  snoozed: CategoryLine[]
}

const sum = (lines: CategoryLine[], k: 'assigned' | 'activity' | 'available') => lines.reduce((s, l) => s + l[k], 0)

export function buildBudgetView(
  groups: CategoryGroup[], categories: Category[], months: CategoryMonth[], assignments: Assignment[],
  targets: Pick<Target, 'category_id' | 'type' | 'amount'>[] = [],
): BudgetView {
  const byCategory = new Map(months.map((m) => [m.category_id, m]))
  const stored = new Map(targets.map((t) => [t.category_id, t]))
  const versions = new Map(assignments.map((a) => [a.category_id, a.version]))
  const hiddenGroups = new Set(groups.filter((g) => g.hidden).map((g) => g.id))
  const groupNames = new Map(groups.map((g) => [g.id, g.name]))
  const lines: CategoryLine[] = categories
    .filter((c) => !c.is_inflow)
    .map((c) => {
      const m = byCategory.get(c.id)
      return {
        id: c.id, name: c.name, groupId: c.group_id, groupName: c.group_id ? groupNames.get(c.group_id) ?? null : null,
        hidden: c.hidden || (c.group_id !== null && hiddenGroups.has(c.group_id)),
        carryIn: m?.carry_in ?? 0, assigned: m?.assigned ?? 0, activity: m?.activity ?? 0, available: m?.available ?? 0,
        version: versions.get(c.id) ?? null, underfunded: m?.underfunded ?? null, target: targetOf(m, stored.get(c.id)),
      }
    })
  const visible = lines.filter((l) => !l.hidden)
  const shown: { id: string | null; name: string; categories: CategoryLine[] }[] = groups
    .filter((g) => !g.hidden)
    .map((g) => ({ id: g.id, name: g.name, categories: visible.filter((l) => l.groupId === g.id) }))
  const blocks: GroupBlock[] = shown
    .concat([{
      id: null, name: 'Other',
      categories: visible.filter((l) => l.groupId === null || !groups.some((g) => g.id === l.groupId)),
    }])
    .filter((b) => b.id !== null || b.categories.length > 0)
    .map((b) => ({ ...b, assigned: sum(b.categories, 'assigned'), activity: sum(b.categories, 'activity'),
                   available: sum(b.categories, 'available') }))
  const u = byCategory.get(null)
  const shownLines = blocks.flatMap((b) => b.categories)
  const underfunded = shownLines.filter((l) => (l.target?.underfunded ?? 0) > 0 && l.target?.state !== 'snoozed')
  return {
    groups: blocks,
    hidden: lines.filter((l) => l.hidden),
    uncategorised: u && (u.activity !== 0 || u.available !== 0) ? { activity: u.activity, available: u.available } : null,
    all: lines,
    underfunded,
    underfundedTotal: underfunded.reduce((s, l) => s + (l.target?.underfunded ?? 0), 0),
    snoozed: shownLines.filter((l) => l.target?.state === 'snoozed'),
  }
}

function targetOf(m: CategoryMonth | undefined, t: Pick<Target, 'type' | 'amount'> | undefined): TargetView | null {
  if (!m || m.state === null || m.state === undefined) return null
  const weeks = t?.type === 'spending_weekly' && t.amount > 0 ? Math.round((m.target_amount ?? 0) / t.amount) : 1
  return {
    state: m.state, needed: m.needed ?? 0, underfunded: m.underfunded ?? 0, progress: m.progress ?? 0,
    amount: m.target_amount ?? null, dueMonth: m.due_month ?? null, monthsLeft: m.months_left ?? null,
    shortfall: Math.max(0, (m.target_amount ?? 0) - (m.funded ?? 0) - m.assigned),
    kind: t?.type === 'balance' || t?.type === 'balance_by_date' ? 'balance' : 'spending',
    sections: Math.min(6, Math.max(1, weeks)),
  }
}

/** The pseudo-category Ready to Assign in a move: money comes from it (assigning) or goes back to it. */
// a leading emoji: a pictograph with its variation, skin tone and joined parts, or a flag
export const LEADING_EMOJI = /^((?:\p{Extended_Pictographic}|\p{Emoji_Component}(?=\uFE0F?\u20E3))(?:\uFE0F|\u20E3|\p{Emoji_Modifier}|\u200D\p{Extended_Pictographic})*|\p{Regional_Indicator}{2})\s*/u

/** A category's name in a sentence ("Assigned €50.00 to Groceries."): without its leading emoji. */
export function plainName(name: string): string {
  const rest = name.replace(LEADING_EMOJI, '')
  return rest === '' ? name : rest
}

export const READY = 'ready-to-assign'
export type MoveEnd = CategoryLine | typeof READY

/** The two assign() writes of a move (Example 10), one when Ready to Assign is an end, or why it cannot be made. */
export function planMove(from: MoveEnd | undefined, to: MoveEnd | undefined, amount: number | null):
  { ok: true } | { ok: false; reason: string } {
  if (!from || !to) return { ok: false, reason: 'Pick both ends.' }
  if (from === to || (from !== READY && to !== READY && from.id === to.id)) return { ok: false, reason: 'Pick two different ends.' }
  if (amount === null || amount <= 0) return { ok: false, reason: 'Enter an amount above zero.' }
  return { ok: true }
}

// Covering an underfunded category (the Underfunded list's "+") --------------------------------------

/**
 * How "+ €X" funds a category: straight from Ready to Assign when it holds X, else the person
 * chooses where the money comes from (CoverSheet). Never an over-assignment without asking.
 */
export function assignsDirectly(rta: number | null, amount: number): boolean {
  return rta !== null && rta >= amount
}

export interface CoverSource {
  line: CategoryLine
  /** what this source gives: all that is missing, or all it has */
  gives: number
  /** what the source keeps afterwards */
  left: number
}

/** The categories that can give to `to`: money available, not `to` itself, most available first. */
export function coverSources(lines: CategoryLine[], to: CategoryLine, missing: number): CoverSource[] {
  return lines
    .filter((l) => l.id !== to.id && l.available > 0)
    .sort((a, b) => b.available - a.available || a.name.localeCompare(b.name))
    .map((line) => {
      const gives = Math.min(missing, line.available)
      return { line, gives, left: line.available - gives }
    })
}

// The month's status strips (rules §2 and §13) ----------------------------------------------------

export type StripKind = 'over_assigned' | 'overspent' | 'ready' | 'underfunded' | 'later_over_assigned'

export interface Strip {
  kind: StripKind
  tone: 'positive' | 'negative' | 'caution'
  /** cents, positive; null while a later month's figure is still loading */
  amount: number | null
  /** overspent: how many categories (Uncategorised included) */
  count?: number
  /** later_over_assigned: the first later month with a negative RTA */
  month?: Month
}

/** At most this many strips show; the rest wait until the ones above are dealt with. */
export const MAX_STRIPS = 3

export interface MonthStatus {
  /** this month's Ready to Assign, null before the budget starts */
  rta: number | null
  overspent: { amount: number; count: number }
  /** what the month's targets still ask for */
  underfunded: number
  /** the first later month with a negative RTA (over_assigned_months) and its RTA, if loaded */
  later: { month: Month; rta: number | null } | null
}

/** What this month asks of the person, most urgent first: b, c, a, d, e of the budget screen, at most three. */
export function statusStrips(s: MonthStatus): Strip[] {
  const out: Strip[] = []
  if (s.rta !== null && s.rta < 0) out.push({ kind: 'over_assigned', tone: 'negative', amount: -s.rta })
  if (s.overspent.count > 0) out.push({ kind: 'overspent', tone: 'negative', amount: s.overspent.amount, count: s.overspent.count })
  if (s.rta !== null && s.rta > 0) out.push({ kind: 'ready', tone: 'positive', amount: s.rta })
  if (s.underfunded > 0) out.push({ kind: 'underfunded', tone: 'caution', amount: s.underfunded })
  if (s.later) {
    out.push({ kind: 'later_over_assigned', tone: 'caution', month: s.later.month,
               amount: s.later.rta !== null && s.later.rta < 0 ? -s.later.rta : null })
  }
  return out.slice(0, MAX_STRIPS)
}

/** "All money assigned": nothing to assign and nothing else to act on. */
export function allAssigned(rta: number | null, strips: Strip[]): boolean {
  return rta === 0 && strips.length === 0
}

/**
 * The month's overspending (available < 0, Uncategorised included; rules §2's overspent(m)) and
 * the first overspent category in screen order, for "Fix".
 */
export function overspentOf(view: BudgetView): { amount: number; count: number; first: CategoryLine | null } {
  const lines = [...view.groups.flatMap((g) => g.categories), ...view.hidden].filter((l) => l.available < 0)
  const u = view.uncategorised && view.uncategorised.available < 0 ? -view.uncategorised.available : 0
  return {
    amount: lines.reduce((s, l) => s - l.available, u),
    count: lines.length + (u > 0 ? 1 : 0),
    first: lines[0] ?? null,
  }
}

/** The first later month whose RTA is negative (rules §2: warn whenever any later month is over-assigned). */
export function laterOverAssigned(summary: MonthSummary | null): Month | null {
  const first = summary?.over_assigned_months[0]
  return first ? monthOf(first) : null
}
