// The parity report of docs/budget-rules.md §16: our engine's numbers for a loaded budget
// against the YNAB export's, month by month. It prints differences only (month, category or
// account, field, ours, YNAB's), never rows. Run by `load` inside its transaction and by
// `report` afterwards; any difference fails it.
//
// Checks, numbered as in §16:
// 1. to_be_budgeted = our L, every month YNAB lists: the API's month figure is the leftover
//    before later assignments are deducted; YNAB's screen shows RTA = L − F (rules §2).
// 2. per category budgeted, activity and balance = our assigned, activity and available;
//    "Inflow: Ready to Assign" has activity = income and balance = cumulative income;
//    "Uncategorized" is our Uncategorised; a category on one side only must be all zero.
// 3. month income, budgeted and activity = our income, assigned_total and activity_total (with
//    check 2 clean, a budgeted or activity difference here is a deleted category's history).
// 4. every YNAB month amount is a whole number of cents (transactions abort the load instead).
// 5. after a month with Uncategorised activity, next month's Uncategorized balance and
//    to_be_budgeted: tagged on the differences of checks 1 and 2.
// 6. every account's balance = the sum of our rows (loan accounts after their adjustment).
// 7. goal_under_funded within ±1 cent of our underfunded, goal_overall_funded = our funded +
//    assigned (balance targets: goal_overall_left = max(0, B − available)), from each target's
//    creation month through the current month; weekly targets' creation month and the fix-up
//    list are skipped.
// All amounts here are milliunits: ours (cents) × 10.
import type { Queryable } from './db.ts'
import { mapPlan, monthOf, type Fixup, type Mapped } from './mapping.ts'
import type { ExportFile, Milli, YnabCategory, YnabMonth } from './ynab.ts'

export interface Diff {
  checks: number[]
  month: string | null
  subject: string | null
  field: string
  ours: Milli | null
  ynab: Milli | null
}

export interface OurMonth { month: string; income: number; assigned_total: number; activity_total: number; l: number; rta: number }
export interface OurCategoryMonth {
  category_id: string | null
  month: string
  assigned: number
  activity: number
  available: number
  underfunded: number | null
  funded: number | null
}
export interface OurNumbers {
  months: OurMonth[]
  categories: OurCategoryMonth[]
  accounts: Map<string, number>
  categoryNames: Map<string, string>
}

export interface Parity {
  diffs: Diff[]
  compared: { months: number; categories: number; accounts: number; targets: number }
  fixups: Fixup[]
  warnings: string[]
}

const n = (v: unknown): number => (v == null ? 0 : Number(v))
const nOrNull = (v: unknown): number | null => (v == null ? null : Number(v))

/** The engine's numbers, read as postgres through the private engine functions (no membership needed). */
export async function ourNumbers(q: Queryable, budgetId: string, today: string, through: string): Promise<OurNumbers> {
  const months = (await q.query<Record<string, unknown>>(
    `select m.month::text as month, m.income, m.assigned_total, m.activity_total, m.l, m.rta
     from private.engine_months($1, $2::date, $3::date) m order by m.month`, [budgetId, today, through])).rows
    .map((r) => ({ month: String(r.month), income: n(r.income), assigned_total: n(r.assigned_total),
                   activity_total: n(r.activity_total), l: n(r.l), rta: n(r.rta) }))
  const categories = (await q.query<Record<string, unknown>>(
    `select c.category_id, c.month::text as month, c.assigned, c.activity, c.available, c.underfunded, c.funded
     from private.engine_targets($1, $2::date, $3::date) c`, [budgetId, today, through])).rows
    .map((r) => ({ category_id: (r.category_id as string | null) ?? null, month: String(r.month), assigned: n(r.assigned),
                   activity: n(r.activity), available: n(r.available), underfunded: nOrNull(r.underfunded),
                   funded: nOrNull(r.funded) }))
  const accounts = new Map((await q.query<{ account_id: string; balance: unknown }>(
    `select a.id as account_id, coalesce(sum(t.amount), 0) as balance
     from public.accounts a left join public.transactions t on t.account_id = a.id and t.deleted_at is null
     where a.budget_id = $1 group by a.id`, [budgetId])).rows.map((r) => [r.account_id, n(r.balance)]))
  const categoryNames = new Map((await q.query<{ id: string; name: string }>(
    `select c.id, c.name from public.categories c where c.budget_id = $1`, [budgetId])).rows.map((r) => [r.id, r.name]))
  return { months, categories, accounts, categoryNames }
}

/** The §16 comparison; pure, so the tests can feed it numbers directly. */
export function compare(exp: ExportFile, mapped: Mapped, ours: OurNumbers): Parity {
  const out = new Map<string, Diff>()
  const add = (check: number, month: string | null, subject: string | null, field: string, o: Milli | null, y: Milli | null) => {
    const key = `${month ?? ''}|${subject ?? ''}|${field}`
    const d = out.get(key)
    if (d) {
      if (!d.checks.includes(check)) d.checks.push(check)
    } else {
      out.set(key, { checks: [check], month, subject, field, ours: o, ynab: y })
    }
  }
  const differ = (check: number, month: string | null, subject: string | null, field: string, oursCents: number, y: Milli) => {
    if (oursCents * 10 !== y) add(check, month, subject, field, oursCents * 10, y)
  }
  const toTag: [number, string, string | null, string][] = []
  const tagged = (check: number, month: string, subject: string | null, field: string) => toTag.push([check, month, subject, field])

  const ourMonth = new Map(ours.months.map((m) => [m.month, m]))
  const ourCat = new Map(ours.categories.map((c) => [`${c.category_id ?? ''}|${c.month}`, c]))
  const zeroCat = (category_id: string | null, month: string): OurCategoryMonth =>
    ({ category_id, month, assigned: 0, activity: 0, available: 0, underfunded: null, funded: null })
  const catRow = (id: string | null, month: string) => ourCat.get(`${id ?? ''}|${month}`) ?? zeroCat(id, month)

  // YNAB's months, with the deleted categories the delta recovered.
  const deltaByMonth = new Map(exp.delta.months.map((m) => [monthOf(m.month), m.categories]))
  const ynabMonths: YnabMonth[] = exp.plan.months
    .filter((m) => !m.deleted)
    .map((m) => {
      const month = monthOf(m.month)
      const listed = new Set(m.categories.map((c) => c.id))
      const extra = (deltaByMonth.get(month) ?? []).filter((c) => !listed.has(c.id))
      return { ...m, month, categories: [...m.categories, ...extra] }
    })
    .sort((a, b) => a.month.localeCompare(b.month))

  // Cumulative income over every month either side knows.
  const allMonths = [...new Set([...ynabMonths.map((m) => m.month), ...ours.months.map((m) => m.month)])].sort()
  const cumIncome = new Map<string, number>()
  let running = 0
  for (const m of allMonths) {
    running += ourMonth.get(m)?.income ?? 0
    cumIncome.set(m, running)
  }

  const nameOf = (c: YnabCategory) => c.name
  const comparedCategories = new Set<string>()
  for (const [i, m] of ynabMonths.entries()) {
    const om = ourMonth.get(m.month) ?? { month: m.month, income: 0, assigned_total: 0, activity_total: 0, l: 0, rta: 0 }
    differ(1, m.month, null, 'to_be_budgeted', om.l, m.to_be_budgeted)
    differ(3, m.month, null, 'income', om.income, m.income)
    differ(3, m.month, null, 'budgeted', om.assigned_total, m.budgeted)
    differ(3, m.month, null, 'activity', om.activity_total, m.activity)
    for (const [field, v] of [['income', m.income], ['budgeted', m.budgeted], ['activity', m.activity],
                              ['to_be_budgeted', m.to_be_budgeted]] as const) {
      if (v % 10 !== 0) add(4, m.month, null, `${field} (not whole cents)`, null, v)
    }

    const seen = new Set<string | null>()
    let uncategorizedActivity = 0
    for (const c of m.categories) {
      for (const [field, v] of [['budgeted', c.budgeted], ['activity', c.activity], ['balance', c.balance]] as const) {
        if (v % 10 !== 0) add(4, m.month, nameOf(c), `${field} (not whole cents)`, null, v)
      }
      const ref = mapped.categoryOf.get(c.id)
      if (ref?.kind === 'inflow') {
        differ(2, m.month, nameOf(c), 'budgeted', 0, c.budgeted)
        differ(2, m.month, nameOf(c), 'activity', om.income, c.activity)
        differ(2, m.month, nameOf(c), 'balance', cumIncome.get(m.month) ?? 0, c.balance)
      } else if (ref?.kind === 'uncategorized') {
        const o = catRow(null, m.month)
        seen.add(null)
        uncategorizedActivity = c.activity
        differ(2, m.month, nameOf(c), 'budgeted', o.assigned, c.budgeted)
        differ(2, m.month, nameOf(c), 'activity', o.activity, c.activity)
        differ(2, m.month, nameOf(c), 'balance', o.available, c.balance)
      } else if (ref?.kind === 'category') {
        const o = catRow(ref.id, m.month)
        seen.add(ref.id)
        comparedCategories.add(ref.id)
        differ(2, m.month, nameOf(c), 'budgeted', o.assigned, c.budgeted)
        differ(2, m.month, nameOf(c), 'activity', o.activity, c.activity)
        differ(2, m.month, nameOf(c), 'balance', o.available, c.balance)
      } else {
        for (const [field, v] of [['budgeted', c.budgeted], ['activity', c.activity], ['balance', c.balance]] as const) {
          if (v !== 0) add(2, m.month, nameOf(c), `${field} (not migrated: ${ref?.kind ?? 'unknown'} category)`, null, v)
        }
      }
    }
    // Our categories YNAB does not list this month must be empty.
    for (const c of ours.categories) {
      if (c.month !== m.month || seen.has(c.category_id)) continue
      const subject = c.category_id ? ours.categoryNames.get(c.category_id) ?? c.category_id : 'Uncategorised'
      if (c.assigned) add(2, m.month, subject, 'budgeted (not in YNAB)', c.assigned * 10, null)
      if (c.activity) add(2, m.month, subject, 'activity (not in YNAB)', c.activity * 10, null)
      if (c.available) add(2, m.month, subject, 'balance (not in YNAB)', c.available * 10, null)
    }
    // Check 5: Uncategorised rolls into next month like overspending (rules §3).
    const next = ynabMonths[i + 1]
    if (uncategorizedActivity !== 0 && next) {
      const u = next.categories.find((c) => mapped.categoryOf.get(c.id)?.kind === 'uncategorized')
      if (u) tagged(5, next.month, nameOf(u), 'balance')
      tagged(5, next.month, null, 'to_be_budgeted')
    }
  }

  for (const [check, month, subject, field] of toTag) {
    const d = out.get(`${month}|${subject ?? ''}|${field}`)
    if (d && !d.checks.includes(check)) d.checks.push(check)
  }

  // Check 6: account balances.
  for (const a of mapped.accounts) {
    differ(6, null, `account "${a.name}"`, 'balance', ours.accounts.get(a.id) ?? 0, a.balance * 10)
  }

  // Check 7: goal fields.
  const currentMonth = monthOf(mapped.today)
  const skip = new Set(mapped.fixups.map((f) => f.ynab_id))
  const ynabIdOf = new Map(mapped.categories.map((c) => [c.id, c.ynab_id]))
  let comparedTargets = 0
  for (const t of mapped.targets) {
    const ynabId = ynabIdOf.get(t.category_id)
    if (!ynabId || skip.has(ynabId)) continue
    comparedTargets += 1
    for (const m of ynabMonths) {
      if (m.month < t.created_month || m.month > currentMonth) continue
      if (t.type === 'spending_weekly' && m.month === t.created_month) continue
      const c = m.categories.find((x) => x.id === ynabId)
      if (!c) continue
      const o = catRow(t.category_id, m.month)
      if (c.goal_under_funded != null) {
        const mine = o.underfunded == null ? null : o.underfunded * 10
        if (mine == null || Math.abs(mine - c.goal_under_funded) > 10) add(7, m.month, c.name, 'goal_under_funded', mine, c.goal_under_funded)
      }
      if (t.type === 'balance' || t.type === 'balance_by_date') {
        // YNAB's goal_overall_funded on a balance target adds up what was assigned, unreduced by
        // spending; its goal_overall_left follows the balance, as our progress does.
        if (c.goal_overall_left != null) {
          const mine = o.funded == null ? null : Math.max(0, t.amount - (o.funded + o.assigned)) * 10
          if (mine !== c.goal_overall_left) add(7, m.month, c.name, 'goal_overall_left', mine, c.goal_overall_left)
        }
      } else if (c.goal_overall_funded != null) {
        const mine = o.funded == null ? null : (o.funded + o.assigned) * 10
        if (mine !== c.goal_overall_funded) add(7, m.month, c.name, 'goal_overall_funded', mine, c.goal_overall_funded)
      }
    }
  }

  const diffs = [...out.values()].sort((a, b) =>
    (a.month ?? '').localeCompare(b.month ?? '') || (a.subject ?? '').localeCompare(b.subject ?? '')
    || a.field.localeCompare(b.field))
  for (const d of diffs) d.checks.sort((x, y) => x - y)
  return {
    diffs,
    compared: { months: ynabMonths.length, categories: comparedCategories.size, accounts: mapped.accounts.length, targets: comparedTargets },
    fixups: mapped.fixups,
    warnings: mapped.warnings,
  }
}

/** Maps the export onto the budget as `load` did, reads our numbers and compares (rules §16). */
export async function parity(q: Queryable, budgetId: string, exp: ExportFile, today: string = exp.today): Promise<Parity> {
  const inflow = (await q.query<{ id: string }>(
    `select c.id from public.categories c where c.budget_id = $1 and c.is_inflow`, [budgetId])).rows[0]
  if (!inflow) throw new Error(`budget ${budgetId} does not exist or has no Inflow: Ready to Assign category`)
  const mapped = mapPlan(exp, budgetId, inflow.id, today)
  const months = exp.plan.months.map((m) => monthOf(m.month)).sort()
  const through = months[months.length - 1] ?? monthOf(today)
  const ours = await ourNumbers(q, budgetId, today, through > monthOf(today) ? through : monthOf(today))
  return compare(exp, mapped, ours)
}

const euro = new Intl.NumberFormat('en-IE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const euro3 = new Intl.NumberFormat('en-IE', { minimumFractionDigits: 3, maximumFractionDigits: 3 })
/** Milliunits as euros: two decimals, three when YNAB's value is not whole cents. */
export function money(milli: Milli | null): string {
  if (milli == null) return '—'
  return milli % 10 === 0 ? euro.format(milli / 1000) : euro3.format(milli / 1000)
}

/** The report as lines of text: a table of differences, the verdict, the fix-up list, warnings. */
export function formatReport(p: Parity, header: string): string[] {
  const lines = [header]
  if (p.diffs.length) {
    const rows = [['check', 'month', 'category / account', 'field', 'ours', 'YNAB'],
      ...p.diffs.map((d) => [d.checks.join(','), d.month ? d.month.slice(0, 7) : '', d.subject ?? '', d.field, money(d.ours), money(d.ynab)])]
    const width = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)))
    for (const r of rows) {
      lines.push(r.map((cell, i) => (i >= 4 ? cell.padStart(width[i]!) : cell.padEnd(width[i]!))).join('  ').trimEnd())
    }
  }
  const { months, categories, accounts, targets } = p.compared
  const scope = `${months} months, ${categories} categories, ${accounts} accounts, ${targets} targets compared`
  if (p.diffs.length) {
    const checks = [...new Set(p.diffs.flatMap((d) => d.checks))].sort((a, b) => a - b).join(', ')
    lines.push(`FAILED: ${p.diffs.length} difference${p.diffs.length === 1 ? '' : 's'} (checks ${checks}); ${scope}.`)
    lines.push('Any failure is a bug in docs/budget-rules.md or the mapping until proven otherwise (§16).')
  } else {
    lines.push(`PASSED: no differences; ${scope}.`)
  }
  if (p.fixups.length) {
    lines.push(`Fix-up list (${p.fixups.length}, not compared; set these targets up by hand in the app):`)
    for (const f of p.fixups) lines.push(`  ${f.category}: ${f.reason}`)
  }
  if (p.warnings.length) {
    lines.push(`Warnings (${p.warnings.length}):`)
    for (const w of p.warnings) lines.push(`  ${w}`)
  }
  return lines
}
