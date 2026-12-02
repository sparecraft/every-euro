// A quick-add link (/b/<budget>/add?amount=4.50&payee=Coffee&category=Eating%20out) as pure
// functions: what the address asks for, then what that means in the budget.
//   amount    12.40, 12,40 or €12.40; a minus sign or none is an outflow, inflow=1 makes it an
//             inflow (inflow=1 needs an amount: the form's direction follows the amount)
//   payee     as written
//   category  a category's name in any case, with or without its leading emoji, accents optional
//             ("eating out" finds "🍽️ Eating Out"); "Ready to Assign" or "income" is the inflow
//             category; a unique start of a name will do; nothing found → Uncategorised
//   account   an open account's name the same way; nothing found → the account "+ Transaction"
//             starts on (the last one used on this device, else the first cash account)
//   memo      as written
//   date      YYYY-MM-DD, today (in Dublin) when missing; a date after today is today
// What could not be used becomes a sentence in `issues`, for the screen to say.
import type { TransactionInput } from '../api/register'
import type { AccountBalance, Category } from '../api/types'
import { plainName } from '../budget/model'
import type { IsoDate } from '../lib/dates'
import { formatCents, parseAmount } from '../lib/money'
import { fold } from '../register/pickerModel'
import { startAccount } from '../register/QuickAdd'

export interface QuickAddRequest {
  /** cents above zero; null: none given, or not an amount */
  amount: number | null
  inflow: boolean
  payee: string | null
  category: string | null
  account: string | null
  memo: string | null
  /** null: today */
  date: IsoDate | null
  /** what the link gave that cannot be used, in words */
  issues: string[]
}

const MAX_TEXT = 200

/** A search value as text: the router hands numbers and booleans over already parsed. */
function text(value: unknown, max = MAX_TEXT): string | null {
  // a key given twice: the first
  const v = Array.isArray(value) ? value[0] : value
  const s = typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : typeof v === 'boolean' ? String(v) : null
  const t = s?.trim() ?? ''
  return t === '' ? null : t.slice(0, max)
}

function isRealDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const [y, m, d] = s.split('-').map(Number) as [number, number, number]
  const date = new Date(Date.UTC(y, m - 1, d))
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
}

/** What the link's search asks for, read but not yet matched against the budget. */
export function parseQuickAdd(search: Record<string, unknown>, today: IsoDate): QuickAddRequest {
  const issues: string[] = []
  const amountText = text(search.amount)
  let amount: number | null = null
  if (amountText !== null) {
    const cents = parseAmount(amountText)
    if (cents === null) issues.push(`“${amountText}” is not an amount, so the amount is empty.`)
    else if (cents !== 0) amount = Math.abs(cents)
  }
  const inflow = ['1', 'true', 'yes', 'in'].includes((text(search.inflow) ?? '').toLowerCase())
  const dateText = text(search.date)
  let date: IsoDate | null = null
  if (dateText !== null) {
    if (!isRealDate(dateText)) issues.push(`“${dateText}” is not a date (YYYY-MM-DD), so it is today.`)
    else if (dateText > today) issues.push('A date after today cannot be added yet, so it is today.')
    else date = dateText
  }
  return {
    amount, inflow, date, issues,
    payee: text(search.payee), category: text(search.category), account: text(search.account), memo: text(search.memo, 500),
  }
}

/** The one item whose name matches: the same name, then without a leading emoji, then the only one it starts. */
function match<T>(items: T[], nameOf: (t: T) => string, wanted: string): T | undefined {
  const w = fold(wanted)
  const exact = items.find((t) => fold(nameOf(t)) === w)
  if (exact) return exact
  const plain = items.find((t) => fold(plainName(nameOf(t))) === fold(plainName(wanted)))
  if (plain) return plain
  const starts = items.filter((t) => fold(plainName(nameOf(t))).startsWith(fold(plainName(wanted))))
  return starts.length === 1 ? starts[0] : undefined
}

const INFLOW_WORDS = new Set(['ready to assign', 'inflow', 'income', 'inflow: ready to assign'])

export interface QuickAddStart {
  /** the account the form starts on; undefined: the budget has no open account */
  account: AccountBalance | undefined
  /** the form's first values (TransactionForm's prefill) */
  prefill: Partial<TransactionInput>
  issues: string[]
}

/** The request in this budget: its account, its category, and the form's first values. */
export function resolveQuickAdd(req: QuickAddRequest, budget: {
  accounts: AccountBalance[]; categories: Category[]; currency: string
  /** the account last added to on this device */
  last: string | null
}): QuickAddStart {
  const issues = [...req.issues]
  const open = budget.accounts.filter((a) => !a.closed)
  const fallback = startAccount(budget.accounts, budget.last)
  let account = fallback
  if (req.account !== null) {
    const found = match(open, (a) => a.account_name, req.account)
    if (found) account = found
    else if (fallback) issues.push(`No open account is called “${req.account}”, so it goes to ${fallback.account_name}.`)
  }
  let categoryId: string | null = null
  if (req.category !== null) {
    const inflow = budget.categories.find((c) => c.is_inflow)
    const found = INFLOW_WORDS.has(fold(req.category)) && inflow
      ? inflow
      : match(budget.categories.filter((c) => !c.is_inflow), (c) => c.name, req.category)
    if (found) categoryId = found.id
    else issues.push(`No category is called “${req.category}”, so it is Uncategorised.`)
  }
  const prefill: Partial<TransactionInput> = {}
  if (req.amount !== null) prefill.amount = req.inflow ? req.amount : -req.amount
  if (req.payee !== null) prefill.payee = req.payee
  if (categoryId !== null) prefill.categoryId = categoryId
  if (req.memo !== null) prefill.memo = req.memo
  if (req.date !== null) prefill.date = req.date
  return { account, prefill, issues }
}

/** "Coffee, €4.50 out of Revolut": what the link starts, for the screen behind the form. */
export function startSummary(start: QuickAddStart, currency: string): string {
  const parts: string[] = []
  if (start.prefill.payee) parts.push(start.prefill.payee)
  if (start.prefill.amount !== undefined) {
    const amount = formatCents(Math.abs(start.prefill.amount), start.account?.currency ?? currency)
    parts.push(start.prefill.amount > 0 ? `${amount} into ${start.account?.account_name ?? 'an account'}` : `${amount} out of ${start.account?.account_name ?? 'an account'}`)
  } else if (start.account) parts.push(start.account.account_name)
  return parts.join(', ')
}
