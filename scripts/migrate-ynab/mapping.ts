// YNAB plan → rows of our tables (docs/data-model.md §7, docs/bank-sync.md §11 steps 2–5,
// budget-rules.md §13 for targets). Pure: no database. The same mapping feeds `load` (what to
// write) and `report` (which of our rows each YNAB entity became), so row ids are name-based
// UUIDs (RFC 4122 version 5) of the budget id and the YNAB id: the report finds every row from
// the export and the budget id alone, and a reload of a staging budget writes the same ids.
import { createHash } from 'node:crypto'
import {
  MigrationError,
  type ExportFile,
  type Milli,
  type YnabCategory,
  type YnabSubtransaction,
  type YnabTransaction,
} from './ynab.ts'

export type AccountKind = 'checking' | 'savings' | 'cash' | 'investment' | 'loan' | 'other_asset' | 'other_liability'
export type TransactionKind = 'normal' | 'starting_balance' | 'reconciliation_adjustment' | 'balance_adjustment'
export type TargetType = 'spending_monthly' | 'spending_weekly' | 'spending_by_date' | 'balance' | 'balance_by_date'

export interface GroupRow { id: string; name: string; hidden: boolean; sort_order: number }
export interface CategoryRow {
  id: string; group_id: string | null; name: string; hidden: boolean; note: string | null; sort_order: number; ynab_id: string
}
export interface AccountRow {
  id: string; name: string; kind: AccountKind; on_budget: boolean; opened_on: string; cutover_on: string; note: string | null
  sort_order: number; ynab_id: string; ynab_type: string; closed: boolean; balance: number
}
export interface PayeeRow { id: string; name: string }
export interface TransferRow { id: string; date: string }
export interface TxnRow {
  id: string; account_id: string; date: string; payee_id: string | null; amount: number; category_id: string | null
  transfer_id: string | null; is_split: boolean; cleared: 'cleared' | 'uncleared' | 'reconciled'; approved: boolean
  kind: TransactionKind; memo: string | null; source_id: string; source_ref: Record<string, string> | null
}
export interface LineRow {
  id: string; transaction_id: string; amount: number; category_id: string | null; transfer_id: string | null
  memo: string | null; sort_order: number
}
export interface AssignmentRow { category_id: string; month: string; amount: number }
export interface TargetRow {
  category_id: string; type: TargetType; amount: number; mode: 'set_aside' | 'refill' | null; weekday: number | null
  due_month: string | null; repeat: 'yearly' | 'once' | null; created_month: string
}
/** A YNAB goal the engine cannot reproduce (rules §13): listed for manual set-up, skipped by the report. */
export interface Fixup { category: string; ynab_id: string; reason: string; migrated: boolean }

export type CategoryRef =
  | { kind: 'inflow' }
  | { kind: 'uncategorized' }
  | { kind: 'internal' }
  | { kind: 'category'; id: string }

export interface Mapped {
  budgetId: string
  inflowId: string
  today: string
  firstMonth: string
  groups: GroupRow[]
  categories: CategoryRow[]
  accounts: AccountRow[]
  payees: PayeeRow[]
  transfers: TransferRow[]
  transactions: TxnRow[]
  lines: LineRow[]
  assignments: AssignmentRow[]
  targets: TargetRow[]
  /** Loan accounts: one balance_adjustment where Σ transactions ≠ YNAB's balance (rules §16 check 6). */
  adjustments: TxnRow[]
  fixups: Fixup[]
  warnings: string[]
  categoryOf: Map<string, CategoryRef>
  accountOf: Map<string, string>
}

/** Groups YNAB keeps for itself; their categories are system buckets, never ours. */
export const INTERNAL_GROUPS = new Set(['Internal Master Category', 'Credit Card Payments'])
const INFLOW_NAME = /^Inflow: (Ready to Assign|To be Budgeted)$/
const UNCATEGORIZED = 'Uncategorized'
const KIND_BY_PAYEE: Record<string, TransactionKind> = {
  'Starting Balance': 'starting_balance',
  'Reconciliation Balance Adjustment': 'reconciliation_adjustment',
  'Manual Balance Adjustment': 'balance_adjustment',
}
export const LOAN_TYPES = new Set(['mortgage', 'autoLoan', 'studentLoan', 'personalLoan', 'medicalDebt', 'otherDebt'])
const KIND_BY_TYPE: Record<string, AccountKind> = {
  checking: 'checking', savings: 'savings', cash: 'cash', otherAsset: 'other_asset', otherLiability: 'other_liability',
  mortgage: 'loan', autoLoan: 'loan', studentLoan: 'loan', personalLoan: 'loan', medicalDebt: 'loan', otherDebt: 'loan',
}
/** otherAsset becomes investment when the name says so; the kind changes no number and is editable in the app. */
const INVESTMENT_NAME = /invest|broker|pension|share|stock|etf|fund|trading|degiro|crypto/i
export const ADJUSTMENT_PAYEE = 'Manual Balance Adjustment'

/** RFC 4122 version 5 UUID of `name` in the namespace `namespace` (a UUID). */
export function uuidV5(namespace: string, name: string): string {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex')
  if (ns.length !== 16) throw new Error(`not a UUID: ${namespace}`)
  const h = createHash('sha1').update(ns).update(name, 'utf8').digest()
  h[6] = (h[6]! & 0x0f) | 0x50
  h[8] = (h[8]! & 0x3f) | 0x80
  const x = h.subarray(0, 16).toString('hex')
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`
}

/** Milliunits to cents; anything that is not a whole number of cents aborts the load (rules §16 check 4). */
export function cents(milli: Milli, what: string): number {
  if (!Number.isSafeInteger(milli) || milli % 10 !== 0) {
    throw new MigrationError(`${what} is ${milli} milliunits, not a whole number of cents; nothing was loaded (budget-rules.md §16 check 4)`)
  }
  return milli / 10
}

export const monthOf = (date: string): string => `${date.slice(0, 7)}-01`
export const cleanName = (name: string | null | undefined): string => (name ?? '').replace(/\s+/g, ' ').trim()
const blankToNull = (s: string | null | undefined): string | null => (s == null || s.trim() === '' ? null : s)

/**
 * A YNAB goal as one of our targets (budget-rules.md §13 table), or the reason it needs a hand.
 * Unsupported: cadences other than monthly, weekly, yearly and once, any frequency above 1,
 * goals without the date or day they need. A snoozed goal is migrated without the snooze (the
 * app snoozes a month of its own, budget-rules.md §13) and listed too, so the report skips it.
 */
export function mapGoal(c: YnabCategory, categoryId: string, fallbackMonth: string): { target: TargetRow | null; fixup: string | null } {
  const type = c.goal_type
  if (!type) return { target: null, fixup: null }
  const fix = (reason: string) => ({ target: null, fixup: reason })
  const target = c.goal_target ?? 0
  if (!Number.isSafeInteger(target) || target % 10 !== 0 || target < 0) {
    return fix(`goal_target ${target} milliunits is not a whole, non-negative number of cents`)
  }
  const amount = target / 10
  const created = c.goal_creation_month ? monthOf(c.goal_creation_month) : fallbackMonth
  const dueDate = c.goal_target_date ?? c.goal_target_month ?? null
  const due = dueDate ? monthOf(dueDate) : null
  // null on NEED goals older than YNAB's set-aside/refill choice: YNAB computes them as refill
  const mode = c.goal_needs_whole_amount === true ? 'set_aside' : 'refill'
  const base = { category_id: categoryId, amount, mode: null, weekday: null, due_month: null, repeat: null, created_month: created }
  let t: TargetRow
  switch (type) {
    case 'TB':
      t = { ...base, type: 'balance' }
      break
    case 'TBD':
      if (!due) return fix('TBD (balance by date) without a target date')
      t = { ...base, type: 'balance_by_date', due_month: due }
      break
    case 'MF':
    case 'DEBT':
      t = { ...base, type: 'spending_monthly', mode: 'set_aside' }
      break
    case 'NEED': {
      const cadence = c.goal_cadence
      const freq = c.goal_cadence_frequency ?? 1
      if (cadence == null) return fix('NEED without a goal_cadence')
      if (cadence >= 3 && cadence <= 12) return fix(`NEED every ${cadence - 1} months (goal_cadence ${cadence}) is not supported`)
      if (cadence === 14) return fix('NEED every 2 years (goal_cadence 14) is not supported')
      if (cadence !== 0 && freq !== 1) {
        const unit = cadence === 1 ? 'months' : cadence === 2 ? 'weeks' : 'years'
        return fix(`NEED every ${freq} ${unit} (goal_cadence ${cadence}, frequency ${freq}) is not supported`)
      }
      if (cadence === 1) {
        t = { ...base, type: 'spending_monthly', mode }
      } else if (cadence === 2) {
        if (c.goal_day == null || c.goal_day < 0 || c.goal_day > 6) return fix('NEED weekly without a weekday (goal_day)')
        t = { ...base, type: 'spending_weekly', mode, weekday: c.goal_day === 0 ? 7 : c.goal_day }
      } else if (cadence === 13) {
        if (!due) return fix('NEED yearly without a target date')
        t = { ...base, type: 'spending_by_date', mode, due_month: due, repeat: 'yearly' }
      } else if (cadence === 0) {
        if (!due) return fix('NEED with no repeat and no target date')
        t = { ...base, type: 'spending_by_date', mode, due_month: due, repeat: 'once' }
      } else {
        return fix(`NEED with goal_cadence ${cadence} is not supported`)
      }
      break
    }
    default:
      return fix(`goal_type ${String(type)} is not known`)
  }
  if (c.goal_snoozed_at) return { target: t, fixup: 'snoozed in YNAB; migrated without the snooze (snooze it again in the app if still wanted)' }
  return { target: t, fixup: null }
}

interface Side {
  key: string // the YNAB id of the transaction or subtransaction
  isLine: boolean
  txn: YnabTransaction // the transaction, or the split parent of a line
  account: string
  amount: Milli
  target: string // transfer_account_id
  partner: string | null // transfer_transaction_id
}

/**
 * Maps one plan for budget `budgetId`, whose Inflow: Ready to Assign is `inflowId`. `today` is
 * the export's date: migrated accounts open on it and keep it as their cutover (cutover_on holds
 * import_rows' before-opening line whatever the opening date later says, bank-sync.md §4 step 0)
 * and loan adjustments are dated on it.
 */
export function mapPlan(exp: ExportFile, budgetId: string, inflowId: string, today: string = exp.today): Mapped {
  const plan = exp.plan
  const iso = plan.currency_format?.iso_code
  if (iso !== 'EUR') throw new MigrationError(`the plan's currency is ${iso ?? 'unknown'}; every budget here is in EUR`)
  const id = (kind: string, ynabId: string) => uuidV5(budgetId, `ynab:${kind}:${ynabId}`)
  const warnings: string[] = []
  const firstMonth = monthOf(plan.first_month)

  // Category groups and categories; deleted ones recovered from the delta become hidden.
  const groupsById = new Map(plan.category_groups.filter((g) => !g.deleted).map((g) => [g.id, { ...g }]))
  for (const g of exp.delta.category_groups) {
    if (!groupsById.has(g.id)) groupsById.set(g.id, { ...g, hidden: true })
  }
  const groups: GroupRow[] = []
  const ourGroup = new Map<string, string>()
  let order = 0
  for (const g of groupsById.values()) {
    if (INTERNAL_GROUPS.has(g.name)) continue
    const gid = id('group', g.id)
    ourGroup.set(g.id, gid)
    groups.push({ id: gid, name: cleanName(g.name) || 'Unnamed group', hidden: g.hidden || g.deleted, sort_order: order++ })
  }
  const catsById = new Map<string, YnabCategory>(plan.categories.filter((c) => !c.deleted).map((c) => [c.id, c]))
  for (const c of exp.delta.categories) if (!catsById.has(c.id)) catsById.set(c.id, c)
  const categoryOf = new Map<string, CategoryRef>()
  const categories: CategoryRow[] = []
  order = 0
  for (const c of catsById.values()) {
    const group = groupsById.get(c.category_group_id)
    const internal = group ? INTERNAL_GROUPS.has(group.name) : INTERNAL_GROUPS.has(c.category_group_name ?? '')
    if (INFLOW_NAME.test(c.name)) {
      categoryOf.set(c.id, { kind: 'inflow' })
    } else if (c.name === UNCATEGORIZED) {
      categoryOf.set(c.id, { kind: 'uncategorized' })
    } else if (internal) {
      categoryOf.set(c.id, { kind: 'internal' })
    } else {
      const cid = id('category', c.id)
      categoryOf.set(c.id, { kind: 'category', id: cid })
      categories.push({
        id: cid, group_id: ourGroup.get(c.category_group_id) ?? null, name: cleanName(c.name) || 'Unnamed category',
        hidden: c.hidden || c.deleted, note: blankToNull(c.note), sort_order: order++, ynab_id: c.id,
      })
    }
  }

  // Accounts (data-model.md §7): credit accounts are out of scope (rules §15).
  const accountOf = new Map<string, string>()
  const accounts: AccountRow[] = []
  const onBudget = new Map<string, boolean>()
  const live = plan.accounts.filter((a) => !a.deleted)
  for (const [i, a] of live.entries()) {
    if (a.type === 'creditCard' || a.type === 'lineOfCredit') {
      throw new MigrationError(`account "${a.name}" is a ${a.type}; credit accounts are out of scope (budget-rules.md §15); nothing was loaded`)
    }
    let kind = KIND_BY_TYPE[a.type]
    if (!kind) throw new MigrationError(`account "${a.name}" has the unknown YNAB type ${a.type}; nothing was loaded`)
    if (a.type === 'otherAsset' && INVESTMENT_NAME.test(a.name)) kind = 'investment'
    const aid = id('account', a.id)
    accountOf.set(a.id, aid)
    onBudget.set(a.id, a.on_budget)
    accounts.push({
      id: aid, name: cleanName(a.name) || 'Unnamed account', kind, on_budget: a.on_budget, opened_on: today, cutover_on: today,
      note: blankToNull(a.note), sort_order: i, ynab_id: a.id, ynab_type: a.type, closed: a.closed,
      balance: cents(a.balance, `account "${a.name}" balance`),
    })
  }

  // Payees, merged by name; YNAB's "Transfer : …" payees are not payees here.
  const liveTxns = plan.transactions.filter((t) => !t.deleted)
  const usedPayees = new Set(liveTxns.map((t) => t.payee_id).filter((p): p is string => !!p))
  const payeeOf = new Map<string, string>()
  const payeeNameOf = new Map<string, string>()
  const payees = new Map<string, PayeeRow>()
  const payeeByName = (name: string): string => {
    let p = payees.get(name)
    if (!p) {
      p = { id: uuidV5(budgetId, `ynab:payee:${name}`), name }
      payees.set(name, p)
    }
    return p.id
  }
  for (const p of plan.payees) {
    if (p.deleted && !usedPayees.has(p.id)) continue
    if (p.transfer_account_id || /^Transfer : /.test(p.name)) continue
    const name = cleanName(p.name)
    if (!name) continue
    payeeOf.set(p.id, payeeByName(name))
    payeeNameOf.set(p.id, name)
  }

  const rowCategory = (ynabCat: string | null, accountOnBudget: boolean, where: string): string | null => {
    if (!ynabCat) return null
    const ref = categoryOf.get(ynabCat)
    if (!accountOnBudget) {
      if (ref && ref.kind !== 'uncategorized') warnings.push(`${where}: off-budget rows have no category; YNAB's was dropped`)
      return null
    }
    if (!ref) {
      warnings.push(`${where}: unknown YNAB category ${ynabCat}; imported as Uncategorised`)
      return null
    }
    if (ref.kind === 'inflow') return inflowId
    if (ref.kind === 'category') return ref.id
    if (ref.kind === 'internal') warnings.push(`${where}: YNAB internal category; imported as Uncategorised`)
    return null
  }

  // Splits: live subtransactions per parent.
  const subsOf = new Map<string, YnabSubtransaction[]>()
  for (const s of plan.subtransactions) {
    if (s.deleted) continue
    const list = subsOf.get(s.transaction_id) ?? []
    list.push(s)
    subsOf.set(s.transaction_id, list)
  }

  // Transfers: every side (a plain row or a split line) with a transfer account, paired by
  // transfer_transaction_id into one transfers row. YNAB gives neither half of a transfer made
  // from a split line a transfer_transaction_id; such a side pairs with a side in the other
  // account that has none either, the opposite amount and the same date. The pair shares one
  // date: the outflow's, the other side noting its own in the memo (rules §5).
  const sides: Side[] = []
  const sideById = new Map<string, Side>()
  const txnById = new Map(liveTxns.map((t) => [t.id, t]))
  for (const t of liveTxns) {
    if (!accountOf.has(t.account_id)) throw new MigrationError(`transaction ${t.id} is in an unknown account; nothing was loaded`)
    const subs = subsOf.get(t.id) ?? []
    if (subs.length >= 2) {
      for (const s of subs) {
        if (!s.transfer_account_id) continue
        const side: Side = { key: s.id, isLine: true, txn: t, account: t.account_id, amount: s.amount, target: s.transfer_account_id, partner: s.transfer_transaction_id }
        sides.push(side)
        sideById.set(s.id, side)
      }
    } else {
      const one = subs[0]
      const target = one ? one.transfer_account_id : t.transfer_account_id
      if (!target) continue
      const side: Side = { key: t.id, isLine: false, txn: t, account: t.account_id, amount: t.amount, target,
        partner: one ? one.transfer_transaction_id : t.transfer_transaction_id }
      sides.push(side)
      sideById.set(t.id, side)
      if (one) sideById.set(one.id, side)
    }
  }
  const transferOf = new Map<string, string>() // side key → our transfer id
  const redate = new Map<string, string>() // YNAB transaction id → the transfer's date
  const transfers: TransferRow[] = []
  const unlinked = new Map<string, Side[]>() // account|target|amount|date → sides with no partner id
  const unlinkedKey = (account: string, target: string, amount: Milli, date: string) => `${account}|${target}|${amount}|${date}`
  for (const s of sides) {
    if (s.partner) continue
    const k = unlinkedKey(s.account, s.target, s.amount, s.txn.date)
    unlinked.set(k, [...(unlinked.get(k) ?? []), s])
  }
  for (const s of sides) {
    if (transferOf.has(s.key)) continue
    let p = s.partner ? sideById.get(s.partner) : undefined
    if (!p && s.partner && txnById.has(s.partner)) {
      p = sides.find((x) => x.isLine && x.txn.id === s.partner && x.account === s.target && x.target === s.account && x.amount === -s.amount)
    }
    if (!s.partner) {
      p = (unlinked.get(unlinkedKey(s.target, s.account, -s.amount, s.txn.date)) ?? []).find((x) => x !== s && !transferOf.has(x.key))
    }
    if (!p || p === s || transferOf.has(p.key) || p.account !== s.target || p.target !== s.account || p.amount !== -s.amount
        || p.account === s.account) {
      warnings.push(`transaction ${s.txn.id}: its transfer has no matching other side; imported as a plain row`)
      continue
    }
    const out = s.amount < 0 ? s : p
    const inn = out === s ? p : s
    let date = out.txn.date
    if (inn.txn.date !== date) {
      if (!inn.isLine) redate.set(inn.txn.id, date)
      else if (!out.isLine) {
        date = inn.txn.date
        redate.set(out.txn.id, date)
      } else {
        warnings.push(`transaction ${s.txn.id}: a transfer between two split lines on different dates; imported as plain lines`)
        continue
      }
    }
    const tid = id('transfer', [s.key, p.key].sort().join(':'))
    transfers.push({ id: tid, date })
    transferOf.set(s.key, tid)
    transferOf.set(p.key, tid)
  }
  const transferCategory = (side: Side, ynabCat: string | null, where: string): string | null => {
    const mine = onBudget.get(side.account)!
    const theirs = onBudget.get(side.target)
    if (mine && theirs) {
      if (ynabCat && categoryOf.get(ynabCat)?.kind !== 'uncategorized') {
        warnings.push(`${where}: a transfer between two on-budget accounts has no category; YNAB's was dropped`)
      }
      return null
    }
    return rowCategory(ynabCat, mine, where)
  }

  // Transactions and split lines.
  const transactions: TxnRow[] = []
  const lines: LineRow[] = []
  for (const t of liveTxns) {
    const acct = accountOf.get(t.account_id)!
    const on = onBudget.get(t.account_id)!
    const where = `transaction ${t.id}`
    const amount = cents(t.amount, `${where} amount`)
    const subs = subsOf.get(t.id) ?? []
    const isSplit = subs.length >= 2
    const tid = id('transaction', t.id)
    const payeeName = t.payee_id ? payeeNameOf.get(t.payee_id) : undefined
    let date = t.date
    let memo = blankToNull(t.memo)
    const moved = redate.get(t.id)
    if (moved && moved !== t.date) {
      memo = [memo, `(dated ${t.date})`].filter(Boolean).join(' ')
      date = moved
    }
    let category: string | null = null
    let transfer: string | null = null
    let kind: TransactionKind = 'normal'
    if (isSplit) {
      const sum = subs.reduce((n, s) => n + s.amount, 0)
      if (sum !== t.amount) throw new MigrationError(`${where}: its subtransactions do not sum to it; nothing was loaded`)
      for (const [i, s] of subs.entries()) {
        const side = sideById.get(s.id)
        const lineTransfer = side ? transferOf.get(side.key) ?? null : null
        lines.push({
          id: id('subtransaction', s.id), transaction_id: tid, amount: cents(s.amount, `subtransaction ${s.id} amount`),
          category_id: lineTransfer && side ? transferCategory(side, s.category_id, `subtransaction ${s.id}`)
                                            : rowCategory(s.category_id, on, `subtransaction ${s.id}`),
          transfer_id: lineTransfer, memo: blankToNull(s.memo), sort_order: i,
        })
      }
    } else {
      const one = subs[0]
      if (one) {
        warnings.push(`${where}: a split with one line; imported as a plain row`)
        if (!memo) memo = blankToNull(one.memo)
      }
      const side = sideById.get(t.id)
      transfer = side ? transferOf.get(side.key) ?? null : null
      const ynabCat = one ? one.category_id : t.category_id
      category = transfer && side ? transferCategory(side, ynabCat, where) : rowCategory(ynabCat, on, where)
      if (!transfer && payeeName && KIND_BY_PAYEE[payeeName]) kind = KIND_BY_PAYEE[payeeName]!
    }
    const ref: Record<string, string> = {}
    if (t.import_id) ref.import_id = t.import_id
    if (t.flag_color) ref.flag = t.flag_color
    transactions.push({
      id: tid, account_id: acct, date, payee_id: transfer ? null : (t.payee_id ? payeeOf.get(t.payee_id) ?? null : null),
      amount, category_id: category, transfer_id: transfer, is_split: isSplit, cleared: t.cleared, approved: t.approved,
      kind, memo, source_id: `ynab:${t.id}`, source_ref: Object.keys(ref).length ? ref : null,
    })
  }

  // Loan accounts: YNAB's automatic interest can leave the balance off the transactions' sum.
  const adjustments: TxnRow[] = []
  const sums = new Map<string, number>()
  for (const t of liveTxns) sums.set(t.account_id, (sums.get(t.account_id) ?? 0) + t.amount)
  for (const a of accounts) {
    const sum = (sums.get(a.ynab_id) ?? 0) / 10
    const diff = a.balance - sum
    if (diff === 0) continue
    if (LOAN_TYPES.has(a.ynab_type)) {
      adjustments.push({
        id: id('adjustment', a.ynab_id), account_id: a.id, date: today, payee_id: payeeByName(ADJUSTMENT_PAYEE), amount: diff,
        category_id: a.on_budget ? inflowId : null, transfer_id: null, is_split: false, cleared: 'cleared', approved: true,
        kind: 'balance_adjustment', memo: 'Interest YNAB applied without a transaction (migration)',
        source_id: `ynab:adjustment:${a.ynab_id}`, source_ref: null,
      })
    } else {
      warnings.push(`account "${a.name}": YNAB's balance differs from its transactions' sum (budget-rules.md §16 check 6)`)
    }
  }

  // Assignments: every month's non-zero budgeted per category, deleted ones from the delta too.
  const assignments: AssignmentRow[] = []
  const seen = new Set<string>()
  const monthSources = [...plan.months.filter((m) => !m.deleted), ...exp.delta.months]
  for (const m of monthSources) {
    const month = monthOf(m.month)
    for (const c of m.categories ?? []) {
      if (!c.budgeted) continue
      const ref = categoryOf.get(c.id)
      if (ref?.kind !== 'category') {
        warnings.push(`${month}: ${ref?.kind ?? 'unknown'} category ${c.id} has money assigned, which cannot be migrated`)
        continue
      }
      const key = `${ref.id}:${month}`
      if (seen.has(key)) continue
      seen.add(key)
      assignments.push({ category_id: ref.id, month, amount: cents(c.budgeted, `${month} budgeted for category ${c.id}`) })
    }
  }

  // Targets (rules §13) from the categories' current goal parameters.
  const targets: TargetRow[] = []
  const fixups: Fixup[] = []
  for (const c of plan.categories) {
    const ref = categoryOf.get(c.id)
    if (c.deleted || ref?.kind !== 'category') continue
    const { target, fixup } = mapGoal(c, ref.id, firstMonth)
    if (target) targets.push(target)
    if (fixup) fixups.push({ category: cleanName(c.name), ynab_id: c.id, reason: fixup, migrated: !!target })
  }

  return {
    budgetId, inflowId, today, firstMonth, groups, categories, accounts, payees: [...payees.values()], transfers,
    transactions, lines, assignments, targets, adjustments, fixups, warnings, categoryOf, accountOf,
  }
}
