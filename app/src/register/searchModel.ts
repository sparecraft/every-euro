// The register's search (RegisterSearch.tsx), as pure functions: what a typed text suggests, how
// each chosen filter matches a row, and how filters combine. YNAB's token search, extended:
//   text      Anything contains X · Payee contains X · Memo contains X (every word, any order,
//             ignoring case and accents; "Anything" also reads the bank's text, the account, the
//             split lines and "Ready to Assign" on income, and a number in it ("45.50", "€1,200",
//             "-26") is the row's or a line's amount exactly, not €145.50, or that number standing
//             alone in the text, not inside "2615")
//   status    Cleared · Uncleared · Reconciled · Not reconciled · Approved · New · Approved by a
//             rule · Pending · Needs review · Transfer · Split · Uncategorised (a split counts
//             while a line waits for one)
//   amount    Outflow / Inflow / Either way: is · at most · at least · between, in the row's own
//             currency ("26", "€26", "1,200.50", "-26" an outflow, "+26" an inflow, "<26", ">=100",
//             "20-50", "20 to 50")
//   date      a day ("26/10", "26 Oct", "26/10/2026", "2026-10-26", "today", "yesterday"), a month
//             ("oct", "October 2025", "10/2026", "2026-10", "this month", "last month"), a year
//             ("2025", "this year", "last year"), the last 7, 30 or 90 days, and the bounds
//             "before X", "after X", "since X", "until X". Day and month are Irish order (DD/MM);
//             a day or month without a year is in the year a year chip names, else the latest one
//             not after today. Relative ones ("this month") stay relative, so a recent search
//             means the new month next month.
//   category  Category is (a split's lines count) · Group is · Payee is (a saved payee) ·
//             Account is (where rows of several accounts mix)
// Filters of one kind widen: Groceries or Eating out (or Uncategorised); October or September;
// Cleared or Uncleared; €26 or €40. Different kinds narrow, and so do words: every text chip, and
// what is being typed, narrows (so Enter on the typed text keeps what it found), and each date
// bound; an "at least" and an "at most" of one direction make a range together when they can.
// Suggestions are ranked: a status, category, group, payee or account the text names exactly
// comes first, then "Anything contains", dates, amounts, statuses, categories (6), groups (3),
// accounts, payees (5: name starts first, then the most used), "Payee contains", "Memo contains".
// An empty text offers quick filters. The view counts each suggestion's rows (counter) and hides
// those that would find none.
import type { AccountBalance, Category, CategoryGroup, Payee, RegisterRow, SplitLineView } from '../api/types'
import { addMonths, dayYearLabel, monthLabel, monthOf, type IsoDate, type Month } from '../lib/dates'
import { formatCents, parseAmount } from '../lib/money'
import { transferLabel } from './payeeModel'
import { fold } from './pickerModel'

export type StatusKey = 'cleared' | 'uncleared' | 'reconciled' | 'unreconciled' | 'approved' | 'new' | 'auto' | 'pending'
  | 'review' | 'transfer' | 'split' | 'uncategorised'

export type RelativeKey = 'today' | 'yesterday' | 'last-7' | 'last-30' | 'last-90' | 'this-month' | 'last-month' | 'this-year'
  | 'last-year'

export type DateSpec =
  | { type: 'day'; date: IsoDate }
  | { type: 'month'; month: Month }
  | { type: 'year'; year: number }
  | { type: 'relative'; key: RelativeKey }
  | { type: 'before' | 'after' | 'since' | 'until'; of: Exclude<DateSpec, { type: 'before' | 'after' | 'since' | 'until' }> }

export type AmountDir = 'out' | 'in' | 'any'
export type AmountOp = 'eq' | 'lte' | 'gte' | 'between'

export type Filter =
  /** `typed`: what is in the field, not yet a chip */
  | { kind: 'text'; field: 'any' | 'payee' | 'memo'; text: string; typed?: true }
  | { kind: 'status'; status: StatusKey }
  | { kind: 'amount'; dir: AmountDir; op: AmountOp; cents: number; to?: number }
  | { kind: 'date'; spec: DateSpec }
  | { kind: 'category'; id: string; name: string }
  | { kind: 'group'; id: string; name: string }
  | { kind: 'payee'; id: string; name: string }
  | { kind: 'account'; id: string; name: string }

export type SuggestionKind = 'text' | 'status' | 'amount' | 'date' | 'category' | 'payee' | 'account'

export interface Suggestion {
  key: string
  filter: Filter
  /** the muted part ("Category is") and the bold part ("🛒 Groceries"); a status has no prefix */
  prefix: string
  value: string
  kind: SuggestionKind
}

export interface SearchContext {
  today: IsoDate
  categories: Category[]
  groups: CategoryGroup[]
  payees: Payee[]
  /** the accounts whose rows are listed: "Account is" is offered when there are several */
  accounts: AccountBalance[]
  /** the currency amounts are written in (the account's; the budget's where currencies mix) */
  currency: string
  /** the year a year chip names: "oct" is then October of that year */
  year?: number
  /** how many of the searched rows each payee has, to rank the payees offered */
  payeeUse?: Map<string, number>
}

/** A filter read back from storage (recent searches): of a shape and with keys this build knows. */
export function isFilter(v: unknown): v is Filter {
  if (!v || typeof v !== 'object') return false
  const f = v as Record<string, unknown>
  const str = (x: unknown) => typeof x === 'string' && x !== ''
  const spec = (d: unknown, bound = true): boolean => {
    if (!d || typeof d !== 'object') return false
    const x = d as Record<string, unknown>
    switch (x.type) {
      case 'day': return typeof x.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x.date)
      case 'month': return typeof x.month === 'string' && /^\d{4}-\d{2}$/.test(x.month)
      case 'year': return Number.isInteger(x.year)
      case 'relative': return RELATIVE.some((r) => r.key === x.key)
      case 'before': case 'after': case 'since': case 'until': return bound && spec(x.of, false)
      default: return false
    }
  }
  switch (f.kind) {
    case 'text': return ['any', 'payee', 'memo'].includes(f.field as string) && str(f.text)
    case 'status': return STATUSES.some((x) => x.key === f.status)
    case 'amount': return ['out', 'in', 'any'].includes(f.dir as string) && ['eq', 'lte', 'gte', 'between'].includes(f.op as string)
      && Number.isInteger(f.cents) && (f.op !== 'between' || Number.isInteger(f.to))
    case 'date': return spec(f.spec)
    case 'category': case 'group': case 'payee': case 'account': return str(f.id) && typeof f.name === 'string'
    default: return false
  }
}

// Statuses ----------------------------------------------------------------------------------------

export const STATUSES: { key: StatusKey; label: string; words: string }[] = [
  { key: 'cleared', label: 'Cleared', words: 'clear' },
  { key: 'uncleared', label: 'Uncleared', words: 'not cleared' },
  { key: 'reconciled', label: 'Reconciled', words: 'locked' },
  { key: 'unreconciled', label: 'Not reconciled', words: 'unreconciled unlocked' },
  { key: 'approved', label: 'Approved', words: '' },
  { key: 'new', label: 'New', words: 'unapproved not approved' },
  { key: 'auto', label: 'Approved by a rule', words: 'auto automatic rules' },
  { key: 'pending', label: 'Pending', words: 'not booked' },
  { key: 'review', label: 'Needs review', words: 'held check look' },
  { key: 'transfer', label: 'Transfer', words: 'transfers xfer moved' },
  { key: 'split', label: 'Split', words: 'splits' },
  { key: 'uncategorised', label: 'Uncategorised', words: 'uncategorized no category uncat needs a category' },
]
const statusLabel = (key: StatusKey) => STATUSES.find((s) => s.key === key)!.label

/** Shown on an empty, focused search: the filters most searches start from. */
export const QUICK: Filter[] = [
  { kind: 'date', spec: { type: 'relative', key: 'this-month' } },
  { kind: 'date', spec: { type: 'relative', key: 'last-month' } },
  { kind: 'status', status: 'new' },
  { kind: 'status', status: 'uncategorised' },
  { kind: 'status', status: 'review' },
  { kind: 'status', status: 'uncleared' },
  { kind: 'status', status: 'pending' },
  { kind: 'status', status: 'transfer' },
  { kind: 'status', status: 'split' },
  { kind: 'status', status: 'cleared' },
  { kind: 'status', status: 'reconciled' },
  { kind: 'status', status: 'unreconciled' },
  { kind: 'status', status: 'approved' },
  { kind: 'status', status: 'auto' },
]

// Dates -------------------------------------------------------------------------------------------

const RELATIVE: { key: RelativeKey; label: string }[] = [
  { key: 'today', label: 'Today' }, { key: 'yesterday', label: 'Yesterday' },
  { key: 'this-month', label: 'This month' }, { key: 'last-month', label: 'Last month' },
  { key: 'last-7', label: 'Last 7 days' }, { key: 'last-30', label: 'Last 30 days' }, { key: 'last-90', label: 'Last 90 days' },
  { key: 'this-year', label: 'This year' }, { key: 'last-year', label: 'Last year' },
]
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']

const pad = (n: number) => String(n).padStart(2, '0')
const iso = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate()
const validDay = (y: number, m: number, d: number) => m >= 1 && m <= 12 && d >= 1 && d <= daysIn(y, m)
export function addDays(date: IsoDate, n: number): IsoDate {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number]
  const t = new Date(Date.UTC(y, m - 1, d + n))
  return iso(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate())
}
const lastDay = (month: Month) => {
  const [y, m] = month.split('-').map(Number) as [number, number]
  return iso(y, m, daysIn(y, m))
}

/** The first and last day a date filter covers (inclusive); null for an open end. */
export function rangeOf(spec: DateSpec, today: IsoDate): [IsoDate | null, IsoDate | null] {
  switch (spec.type) {
    case 'day': return [spec.date, spec.date]
    case 'month': return [`${spec.month}-01`, lastDay(spec.month)]
    case 'year': return [`${spec.year}-01-01`, `${spec.year}-12-31`]
    case 'relative': {
      const month = monthOf(today)
      const year = Number(today.slice(0, 4))
      switch (spec.key) {
        case 'today': return [today, today]
        case 'yesterday': return [addDays(today, -1), addDays(today, -1)]
        case 'last-7': return [addDays(today, -6), today]
        case 'last-30': return [addDays(today, -29), today]
        case 'last-90': return [addDays(today, -89), today]
        case 'this-month': return [`${month}-01`, lastDay(month)]
        case 'last-month': return [`${addMonths(month, -1)}-01`, lastDay(addMonths(month, -1))]
        case 'this-year': return [`${year}-01-01`, `${year}-12-31`]
        case 'last-year': return [`${year - 1}-01-01`, `${year - 1}-12-31`]
      }
      break
    }
    case 'before': return [null, addDays(rangeOf(spec.of, today)[0]!, -1)]
    case 'until': return [null, rangeOf(spec.of, today)[1]]
    case 'after': return [addDays(rangeOf(spec.of, today)[1]!, 1), null]
    case 'since': return [rangeOf(spec.of, today)[0], null]
  }
  return [null, null]
}

/** "26 Oct 2026", "October 2026", "2025", "This month", "Before 1 Oct 2026". */
export function dateLabel(spec: DateSpec): string {
  switch (spec.type) {
    case 'day': return dayYearLabel(spec.date)
    case 'month': return monthLabel(spec.month)
    case 'year': return String(spec.year)
    case 'relative': return RELATIVE.find((r) => r.key === spec.key)!.label
    default: {
      const word = { before: 'Before', after: 'After', since: 'Since', until: 'Until' }[spec.type]
      const inner = dateLabel(spec.of)
      return `${word} ${spec.of.type === 'relative' ? inner.toLowerCase() : inner}`
    }
  }
}

const monthIndex = (word: string) => {
  if (word.length < 3) return -1
  return MONTHS.findIndex((m) => m.startsWith(word) || (word === 'sept' && m === 'september'))
}
/** A day or month without a year: in `year` when a chip names one, else the latest one not after today. */
const latestMonth = (m: number, today: IsoDate, year?: number): Month => {
  if (year !== undefined) return `${year}-${pad(m)}`
  const y = Number(today.slice(0, 4))
  const candidate = `${y}-${pad(m)}`
  return candidate <= monthOf(today) ? candidate : `${y - 1}-${pad(m)}`
}
const latestDay = (m: number, d: number, today: IsoDate, year?: number): IsoDate | null => {
  if (year !== undefined) return validDay(year, m, d) ? iso(year, m, d) : null
  // up to four years back: 29 February comes round that seldom
  const y = Number(today.slice(0, 4))
  for (let candidate = y; candidate >= y - 4; candidate--) if (validDay(candidate, m, d) && iso(candidate, m, d) <= today) return iso(candidate, m, d)
  return null
}
const fullYear = (y: string) => (y.length === 2 ? 2000 + Number(y) : Number(y))
const plausibleYear = (y: number) => y >= 1990 && y <= 2100

/** The dates a text can mean, most likely first ("2025" is a year; "10/2026" a month; "26/10" a day);
 *  `year` is the one a year chip names, for a day or month typed without one. */
export function parseDates(text: string, today: IsoDate, year?: number): DateSpec[] {
  const t = fold(text).trim().replace(/\s+/g, ' ').replace(/(\d)(st|nd|rd|th)\b/g, '$1')
  if (!t) return []
  const bound = /^(before|after|since|until|from|till|to) (.+)$/.exec(t)
  if (bound) {
    const type = ({ from: 'since', till: 'until', to: 'until' } as Record<string, 'since' | 'until'>)[bound[1]!] ?? bound[1] as
      'before' | 'after' | 'since' | 'until'
    return parseDates(bound[2]!, today, year).filter((s): s is Exclude<DateSpec, { type: 'before' | 'after' | 'since' | 'until' }> =>
      !['before', 'after', 'since', 'until'].includes(s.type)).map((of) => ({ type, of }))
  }
  const out: DateSpec[] = []
  for (const r of RELATIVE) if (fold(r.label) === t || (t.length >= 3 && fold(r.label).startsWith(t))) out.push({ type: 'relative', key: r.key })
  let m: RegExpExecArray | null
  if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t))) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
    if (validDay(y, mo, d)) out.push({ type: 'day', date: iso(y, mo, d) })
  } else if ((m = /^(\d{4})-(\d{1,2})$/.exec(t))) {
    const mo = Number(m[2])
    if (mo >= 1 && mo <= 12) out.push({ type: 'month', month: `${m[1]}-${pad(mo)}` })
  } else if ((m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/.exec(t))) {
    const [d, mo, y] = [Number(m[1]), Number(m[2]), fullYear(m[3]!)]
    if (validDay(y, mo, d)) out.push({ type: 'day', date: iso(y, mo, d) })
  } else if ((m = /^(\d{1,2})[/.-](\d{4})$/.exec(t))) {
    const mo = Number(m[1])
    if (mo >= 1 && mo <= 12) out.push({ type: 'month', month: `${m[2]}-${pad(mo)}` })
  } else if ((m = /^(\d{1,2})[/-](\d{1,2})$/.exec(t))) {
    const day = latestDay(Number(m[2]), Number(m[1]), today, year)
    if (day) out.push({ type: 'day', date: day })
  } else if ((m = /^(\d{4})$/.exec(t))) {
    if (plausibleYear(Number(m[1]))) out.push({ type: 'year', year: Number(m[1]) })
  } else {
    // words: "oct", "october 2025", "2025 oct", "26 oct", "oct 26", "26 october 2025"
    const words = t.replace(/,/g, ' ').split(' ').filter(Boolean)
    const months = words.map(monthIndex)
    const at = months.findIndex((i) => i >= 0)
    if (at >= 0 && months.filter((i) => i >= 0).length === 1 && words.length <= 3) {
      const mo = months[at]! + 1
      const nums = words.filter((_, i) => i !== at)
      // by position: "26 oct 2025", "oct 26 25", "25 oct 25"; a four-digit number is a year anywhere
      const four = nums.findIndex((w) => w.length === 4)
      const yearAt = four >= 0 ? four : nums.length === 2 ? 1 : -1
      const written = yearAt >= 0 ? nums[yearAt] : undefined
      const day = nums.find((w, i) => i !== yearAt && w.length <= 2)
      if (nums.every((w) => /^\d{1,4}$/.test(w)) && nums.length <= 2 && (nums.length < 2 || (written !== undefined && day !== undefined))) {
        const y = written ? fullYear(written) : null
        if (nums.length === 0) out.push({ type: 'month', month: latestMonth(mo, today, year) })
        else if (y !== null && day === undefined && plausibleYear(y)) out.push({ type: 'month', month: `${y}-${pad(mo)}` })
        else if (day !== undefined) {
          const d = Number(day)
          if (y !== null) {
            if (plausibleYear(y) && validDay(y, mo, d)) out.push({ type: 'day', date: iso(y, mo, d) })
          } else {
            const latest = latestDay(mo, d, today, year)
            if (latest) out.push({ type: 'day', date: latest })
          }
        }
      }
    }
  }
  return out
}

// Amounts -----------------------------------------------------------------------------------------

/** What an amount text asks for: the operator it starts with (if any), the cents, a range's end. */
export function parseAmountQuery(text: string): { op: AmountOp | null; sign: 1 | -1 | null; cents: number; to?: number } | null {
  const t = text.trim().replace(/≤/g, '<=').replace(/≥/g, '>=')
  const range = /^(.+?)\s*(?:-|–|\.\.|to)\s*(.+)$/.exec(t)
  // "2026-10" is a month, not €10 to €2,026
  if (range && !/^[-+−]/.test(t) && !/^\d{4}-\d{1,2}$/.test(t)) {
    const a = parseAmount(range[1]!)
    const b = parseAmount(range[2]!)
    if (a !== null && b !== null && a >= 0 && b >= 0) return { op: 'between', sign: null, cents: Math.min(a, b), to: Math.max(a, b) }
  }
  const op = /^(<=|>=|<|>|=)\s*(.+)$/.exec(t)
  if (op) {
    const v = parseAmount(op[2]!)
    if (v === null) return null
    const cents = Math.abs(v)
    const sign = v < 0 ? -1 : /^\+/.test(op[2]!) ? 1 : null
    // whole cents: "< 26" is at most 25.99
    if (op[1] === '<') return { op: 'lte', sign, cents: Math.max(0, cents - 1) }
    if (op[1] === '>') return { op: 'gte', sign, cents: cents + 1 }
    return { op: op[1] === '<=' ? 'lte' : op[1] === '>=' ? 'gte' : 'eq', sign, cents }
  }
  const v = parseAmount(t)
  if (v === null || /^[.,]/.test(t)) return null
  return { op: null, sign: v < 0 ? -1 : /^\+/.test(t) ? 1 : null, cents: Math.abs(v) }
}

const OP_WORDS: Record<AmountOp, string> = { eq: 'is', lte: 'at most', gte: 'at least', between: 'between' }
const DIR_WORDS: Record<AmountDir, string> = { out: 'Outflow', in: 'Inflow', any: 'Either way' }
/** "Outflow at most" and "€26.00"; "Either way" and "€20.00–€50.00". */
function amountParts(f: Extract<Filter, { kind: 'amount' }>, currency: string): { words: string; money: string } {
  const money = (c: number) => formatCents(c, currency)
  return {
    words: f.dir === 'any' && (f.op === 'eq' || f.op === 'between') ? DIR_WORDS.any : `${DIR_WORDS[f.dir]} ${OP_WORDS[f.op]}`,
    money: f.op === 'between' ? `${money(f.cents)}–${money(f.to ?? f.cents)}` : money(f.cents),
  }
}
export function amountLabel(f: Extract<Filter, { kind: 'amount' }>, currency: string): string {
  const { words, money } = amountParts(f, currency)
  return `${words} ${money}`
}

// Labels ------------------------------------------------------------------------------------------

/** A chip's words. */
export function filterLabel(f: Filter, currency: string): string {
  switch (f.kind) {
    case 'text': return f.field === 'any' ? `“${f.text}”` : `${f.field === 'payee' ? 'Payee' : 'Memo'} contains “${f.text}”`
    case 'status': return statusLabel(f.status)
    case 'amount': return amountLabel(f, currency)
    // a bare "2026" on a chip could be money
    case 'date': return f.spec.type === 'year' ? `Year ${f.spec.year}` : dateLabel(f.spec)
    case 'category': return f.name
    case 'group': return `Group: ${f.name}`
    case 'payee': return `Payee: ${f.name}`
    case 'account': return f.name
  }
}

/** A stable identity: choosing the same filter twice adds it once. */
export const filterKey = (f: Filter): string => stable(f)
const stable = (v: unknown): string => v !== null && typeof v === 'object'
  ? `{${Object.keys(v).sort().map((k) => `${k}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`
  : JSON.stringify(v)

// Suggestions -------------------------------------------------------------------------------------

// a name as matched: emoji, dots and the like are spaces, apostrophes go ("O'Brien's" is "obriens")
const textOf = (name: string) => fold(name).replace(/'/g, '').replace(/[^\p{L}\p{N}\s&-]/gu, ' ').replace(/\s+/g, ' ').trim()
const hitAll = (words: string[], hay: string) => words.every((w) => hay.includes(w))

export function suggest(text: string, ctx: SearchContext): Suggestion[] {
  const raw = text.trim()
  if (!raw) return QUICK.map((filter) => toSuggestion(filter, ctx))
  const q = fold(raw).replace(/\s+/g, ' ')
  const words = q.split(' ').filter(Boolean)
  // names are matched as names are read: "amazon.ie" finds Amazon.ie, "obrien" O'Brien's
  const n = textOf(raw)
  const nameWords = n.split(' ').filter(Boolean)
  // a name the text spells out comes before "Anything contains"; a month or a number never does
  const exact: Suggestion[] = []
  const rest: Suggestion[] = []
  const any: Suggestion = { key: 'text:any', filter: { kind: 'text', field: 'any', text: raw }, prefix: 'Anything contains:', value: raw, kind: 'text' }

  for (const spec of parseDates(raw, ctx.today, ctx.year)) rest.push(toSuggestion({ kind: 'date', spec }, ctx))
  const amount = parseAmountQuery(raw)
  if (amount) {
    const dirs: AmountDir[] = amount.sign === -1 ? ['out'] : amount.sign === 1 ? ['in'] : ['out', 'in', 'any']
    const ops: AmountOp[] = amount.op ? [amount.op] : ['eq', 'lte', 'gte']
    for (const dir of dirs) {
      for (const op of ops) {
        const f: Filter = { kind: 'amount', dir, op, cents: amount.cents, ...(op === 'between' ? { to: amount.to } : {}) }
        if (dir === 'any' && op !== 'eq' && op !== 'between') continue
        rest.push(toSuggestion(f, ctx))
      }
    }
  }
  for (const s of STATUSES) {
    // by word start: "clear" finds Cleared and (not cleared) Uncleared, "ri" no status
    const starts = fold(`${s.label} ${s.words}`).split(/\s+/)
    if (!words.every((w) => starts.some((x) => x.startsWith(w)))) continue
    const sug = toSuggestion({ kind: 'status', status: s.key }, ctx)
    ;(fold(s.label) === q || ` ${fold(s.words)} `.includes(` ${q} `) ? exact : rest).push(sug)
  }
  const groupName = new Map(ctx.groups.map((g) => [g.id, g.name]))
  const cats = nameWords.length === 0 ? [] : ctx.categories.filter((c) => !c.is_inflow && hitAll(nameWords, textOf(c.name)))
    .sort((a, b) => Number(a.hidden) - Number(b.hidden) || rank(a.name, n) - rank(b.name, n))
  cats.slice(0, 6).forEach((c) => (textOf(c.name) === n ? exact : rest).push({
    key: `category:${c.id}`, filter: { kind: 'category', id: c.id, name: c.name }, prefix: 'Category is:', kind: 'category',
    value: c.name + (c.group_id && groupName.has(c.group_id) && cats.filter((x) => textOf(x.name) === textOf(c.name)).length > 1
      ? ` (${groupName.get(c.group_id)})` : ''),
  }))
  if (nameWords.length > 0) {
    ctx.groups.filter((g) => hitAll(nameWords, textOf(g.name))).sort((a, b) => rank(a.name, n) - rank(b.name, n)).slice(0, 3)
      .forEach((g) => (textOf(g.name) === n ? exact : rest).push(toSuggestion({ kind: 'group', id: g.id, name: g.name }, ctx)))
  }
  // accounts, where rows of several mix
  if (ctx.accounts.length > 1 && nameWords.length > 0) {
    ctx.accounts.filter((a) => hitAll(nameWords, textOf(a.account_name))).slice(0, 4)
      .forEach((a) => (textOf(a.account_name) === n ? exact : rest)
        .push(toSuggestion({ kind: 'account', id: a.account_id, name: a.account_name }, ctx)))
  }
  // payees: the name's start first, then the most used among the rows searched
  const use = (id: string) => ctx.payeeUse?.get(id) ?? 0
  if (nameWords.length > 0) {
    ctx.payees.filter((p) => hitAll(nameWords, textOf(p.name)) && (!ctx.payeeUse || use(p.id) > 0))
      .sort((a, b) => rank(a.name, n) - rank(b.name, n) || use(b.id) - use(a.id)).slice(0, 5)
      .forEach((p) => (textOf(p.name) === n ? exact : rest).push(toSuggestion({ kind: 'payee', id: p.id, name: p.name }, ctx)))
  }
  rest.push(
    { key: 'text:payee', filter: { kind: 'text', field: 'payee', text: raw }, prefix: 'Payee contains:', value: raw, kind: 'text' },
    { key: 'text:memo', filter: { kind: 'text', field: 'memo', text: raw }, prefix: 'Memo contains:', value: raw, kind: 'text' },
  )
  return [...exact, any, ...rest]
}

/** Names that start with the text first, then whole-word starts, then the rest. */
function rank(name: string, q: string): number {
  const n = textOf(name)
  return n.startsWith(q) ? 0 : ` ${n}`.includes(` ${q}`) ? 1 : 2
}

export function toSuggestion(filter: Filter, ctx: Pick<SearchContext, 'currency'>): Suggestion {
  const key = filterKey(filter)
  switch (filter.kind) {
    case 'status': return { key, filter, prefix: '', value: statusLabel(filter.status), kind: 'status' }
    case 'date': return { key, filter, prefix: filter.spec.type === 'relative' || ['before', 'after', 'since', 'until'].includes(filter.spec.type) ? ''
      : filter.spec.type === 'day' ? 'Date is:' : filter.spec.type === 'month' ? 'Month is:' : 'Year is:', value: dateLabel(filter.spec), kind: 'date' }
    case 'amount': {
      const { words, money } = amountParts(filter, ctx.currency)
      return { key, filter, prefix: `${words}:`, value: money, kind: 'amount' }
    }
    case 'group': return { key, filter, prefix: 'Group is:', value: filter.name, kind: 'category' }
    case 'category': return { key, filter, prefix: 'Category is:', value: filter.name, kind: 'category' }
    case 'payee': return { key, filter, prefix: 'Payee is:', value: filter.name, kind: 'payee' }
    case 'account': return { key, filter, prefix: 'Account is:', value: filter.name, kind: 'account' }
    case 'text': return { key, filter, prefix: filter.field === 'any' ? 'Anything contains:' : filter.field === 'payee'
      ? 'Payee contains:' : 'Memo contains:', value: filter.text, kind: 'text' }
  }
}

// Matching ----------------------------------------------------------------------------------------

interface Hay { any: string; payee: string; memo: string; amounts: number[]; budgetAmounts: number[] }
// texts as matched: apostrophes go ("obrien" finds O'Brien's)
const plain = (parts: (string | null | undefined)[]) => fold(parts.filter(Boolean).join(' ')).replace(/'/g, '')
// a row's words, folded once: the pool's rows are the same objects from keystroke to keystroke
const hayOf = new WeakMap<RegisterRow, Hay>()
function hay(row: RegisterRow): Hay {
  let h = hayOf.get(row)
  if (!h) {
    const transfer = row.transfer_id ? transferLabel(row.amount < 0, row.transfer_account_name ?? '') : null
    const payee = plain([row.payee_name, row.bank_payee_raw, transfer])
    const memo = plain([row.memo, ...(row.lines ?? []).map((l) => l.memo)])
    h = {
      payee, memo,
      // "Anything": the payee's and memo's words, the categories (a split's too), the account
      any: [payee, memo, plain([row.category_name, row.role === 'income' ? 'Ready to Assign' : null, row.account_name,
        ...(row.lines ?? []).flatMap((l) => [l.category_name, l.transfer_account_name])])].join(' '),
      amounts: [Math.abs(row.amount), ...(row.lines ?? []).map((l) => Math.abs(l.amount))],
      budgetAmounts: [Math.abs(row.amount_budget), ...(row.lines ?? []).map((l) => Math.abs(l.amount_budget))],
    }
    hayOf.set(row, h)
  }
  return h
}

const isTransfer = (row: RegisterRow) => row.transfer_id !== null || (row.lines ?? []).some((l) => l.transfer_id !== null)
const lineUncategorised = (l: { category_id: string | null; transfer_id: string | null }) => l.category_id === null && l.transfer_id === null

function statusMatch(row: RegisterRow, s: StatusKey): boolean {
  switch (s) {
    case 'cleared': return row.cleared === 'cleared'
    case 'uncleared': return row.cleared === 'uncleared'
    case 'reconciled': return row.cleared === 'reconciled'
    case 'unreconciled': return row.cleared !== 'reconciled'
    case 'approved': return row.approved
    case 'new': return !row.approved
    case 'auto': return row.approved && row.auto_approved === true
    case 'pending': return row.bank_status === 'pending'
    case 'review': return Boolean(row.needs_review)
    case 'transfer': return isTransfer(row)
    case 'split': return row.is_split
    // the engine's word for a row (rules §1: a transfer with a tracking account needs a category
    // too); a split while one of its lines waits for one
    case 'uncategorised': return row.is_split ? row.on_budget && (row.lines ?? []).some(lineUncategorised) : row.role === 'uncategorised'
  }
}

/** A number typed as a word: its cents, and where it stands alone in a text: "26", not the 26 of
 *  "2615", "26.50", "26,000", "26/10" or "2026-10-26". */
const NUMBER = /^[-+−]?€?\d[\d.,]*$/
const numberWord = (w: string) => {
  if (!NUMBER.test(w)) return null
  const v = parseAmount(w.replace(/^[-+−]/, ''))
  const bare = w.replace(/^[-+−]?€?/, '').replace(/[.]/g, '\\.')
  return v === null ? null : { cents: v, alone: new RegExp(`(?:^|[^\\d.,/-])${bare}(?!\\d|[.,/-]\\d)`) }
}

export interface MatchOptions {
  /** compare amounts in the budget's currency (amount_budget), as the chips show them where currencies mix */
  budgetAmounts?: boolean
}

/** One filter as a test of a row, with its words folded and its dates worked out once. */
function compileFilter(f: Filter, today: IsoDate, groupOf: Map<string, string | null>, opts: MatchOptions): (row: RegisterRow) => boolean {
  switch (f.kind) {
    case 'text': {
      const words = fold(f.text).replace(/'/g, '').split(/\s+/).filter(Boolean).map((w) => ({ w, n: f.field === 'any' ? numberWord(w) : null }))
      return (row) => {
        const h = hay(row)
        const text = h[f.field]
        const amounts = opts.budgetAmounts ? h.budgetAmounts : h.amounts
        return words.every(({ w, n }) => n ? amounts.includes(n.cents) || n.alone.test(text) : text.includes(w))
      }
    }
    case 'status': return (row) => statusMatch(row, f.status)
    case 'amount': {
      const to = f.to ?? f.cents
      return (row) => {
        const amount = opts.budgetAmounts ? row.amount_budget : row.amount
        if ((f.dir === 'out' && amount >= 0) || (f.dir === 'in' && amount <= 0)) return false
        const v = Math.abs(amount)
        switch (f.op) {
          case 'eq': return v === f.cents
          case 'lte': return v <= f.cents
          case 'gte': return v >= f.cents
          case 'between': return v >= f.cents && v <= to
        }
      }
    }
    case 'date': {
      const [from, to] = rangeOf(f.spec, today)
      return (row) => (from === null || row.date >= from) && (to === null || row.date <= to)
    }
    case 'category': return (row) => row.category_id === f.id || (row.lines ?? []).some((l) => l.category_id === f.id)
    case 'group': return (row) => [row.category_id, ...(row.lines ?? []).map((l) => l.category_id)]
      .some((id) => id !== null && groupOf.get(id) === f.id)
    case 'payee': return (row) => row.payee_id === f.id
    case 'account': return (row) => row.account_id === f.id
  }
}

/** Does one filter keep the row? `groupOf` gives a category's group. */
export function filterMatch(row: RegisterRow, f: Filter, today: IsoDate, groupOf: Map<string, string | null>, opts: MatchOptions = {}): boolean {
  return compileFilter(f, today, groupOf, opts)(row)
}

const BOUNDS = ['before', 'after', 'since', 'until']
/** Filters of one facet widen (OR); facets narrow (AND). Each text filter, and each date bound, is a facet of its own. */
export function facetOf(f: Filter, index: number): string {
  switch (f.kind) {
    case 'text': return `text:${index}`
    case 'status': return ({
      cleared: 'clearing', uncleared: 'clearing', reconciled: 'clearing', unreconciled: 'clearing', approved: 'approval', new: 'approval',
      auto: 'auto', pending: 'pending', review: 'review', transfer: 'transfer', split: 'split', uncategorised: 'category',
    } as Record<StatusKey, string>)[f.status]
    case 'amount': return 'amount'
    case 'date': return BOUNDS.includes(f.spec.type) ? `date:${index}` : 'date'
    case 'category': case 'group': return 'category'
    case 'payee': return 'payee'
    case 'account': return 'account'
  }
}

/** An "at least" and an "at most" of one direction are one range: OR'd with the other amounts
 *  they would keep every row. At least 50 and at most 20 stay apart: either end. */
function withRanges(filters: Filter[]): Filter[] {
  const out = [...filters]
  for (const dir of ['out', 'in', 'any'] as AmountDir[]) {
    const at = (op: AmountOp) => out.findIndex((f) => f.kind === 'amount' && f.dir === dir && f.op === op)
    const gte = at('gte')
    const lte = at('lte')
    if (gte < 0 || lte < 0) continue
    const from = (out[gte] as Extract<Filter, { kind: 'amount' }>).cents
    const to = (out[lte] as Extract<Filter, { kind: 'amount' }>).cents
    if (from > to) continue
    out[gte] = { kind: 'amount', dir, op: 'between', cents: from, to }
    out.splice(lte, 1)
  }
  return out
}

/** The filters as one test of a row: each facet keeps the row if any of its filters does. */
function compile(filters: Filter[], today: IsoDate, categories: Category[], opts: MatchOptions): (row: RegisterRow) => boolean {
  const groupOf = new Map(categories.map((c) => [c.id, c.group_id]))
  const facets = new Map<string, ((row: RegisterRow) => boolean)[]>()
  withRanges(filters).forEach((f, i) => {
    const k = facetOf(f, i)
    facets.set(k, [...(facets.get(k) ?? []), compileFilter(f, today, groupOf, opts)])
  })
  const groups = [...facets.values()]
  return (row) => groups.every((fs) => fs.some((test) => test(row)))
}

/** The rows every facet keeps. */
export function applyFilters<T extends RegisterRow>(rows: T[], filters: Filter[], today: IsoDate, categories: Category[],
                                                    opts: MatchOptions = {}): T[] {
  if (filters.length === 0) return rows
  const keep = compile(filters, today, categories, opts)
  return rows.filter(keep)
}

/**
 * How many rows each suggestion would find beside the chips: `count(f)` is the rows kept by
 * the chips and `f`. A filter of a facet the chips do not have only narrows what the chips found,
 * so it is counted over those; one of a facet they have widens it, so over every row.
 */
export function counter(rows: RegisterRow[], chips: Filter[], today: IsoDate, categories: Category[],
                        opts: MatchOptions = {}): (f: Filter) => number {
  // what the chips found, worked out at the first count (the list may never open)
  let found: RegisterRow[] | null = null
  const facets = new Set(chips.map(facetOf))
  const groupOf = new Map(categories.map((c) => [c.id, c.group_id]))
  return (f) => {
    found ??= applyFilters(rows, chips, today, categories, opts)
    if ((f.kind === 'amount' && chips.some((c) => c.kind === 'amount')) || facets.has(facetOf(f, chips.length))) {
      return applyFilters(rows, [...chips, f], today, categories, opts).length
    }
    const test = compileFilter(f, today, groupOf, opts)
    let n = 0
    for (const row of found) if (test(row)) n++
    return n
  }
}

/**
 * The found rows' count and money out and in: each row's own amount, or with `useBudgetAmount`
 * its budget-currency one (where currencies mix). Under a category filter a split counts only
 * the lines it found. Rows still waiting to sync (offline) are left out of the money, which the
 * balance card counts already.
 */
export function summarise(rows: (RegisterRow & { queued?: unknown })[], filters: Filter[], categories: Category[],
                          useBudgetAmount: boolean): { count: number; out: number; in: number } {
  const groupOf = new Map(categories.map((c) => [c.id, c.group_id]))
  const byCategory = withRanges(filters).filter((f) => facetOf(f, 0) === 'category')
  const lineKept = (l: SplitLineView) => byCategory.some((f) =>
    f.kind === 'category' ? l.category_id === f.id
      : f.kind === 'group' ? l.category_id !== null && groupOf.get(l.category_id) === f.id
        : lineUncategorised(l))
  let out = 0
  let inflow = 0
  const add = (v: number) => {
    if (v < 0) out += -v
    else inflow += v
  }
  for (const r of rows) {
    if (r.queued) continue
    if (r.is_split && byCategory.length > 0 && r.lines) {
      for (const l of r.lines) if (lineKept(l)) add(useBudgetAmount ? l.amount_budget : l.amount)
    } else add(useBudgetAmount ? r.amount_budget : r.amount)
  }
  return { count: rows.length, out, in: inflow }
}
