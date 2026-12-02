// Money is integer cents end to end (CLAUDE.md Conventions): the database sends bigint cents,
// the app parses what people type straight into cents and formats cents as exact decimal
// strings, so no amount ever passes through a binary fraction.

const formatters = new Map<string, Intl.NumberFormat>()

function formatter(currency: string): Intl.NumberFormat {
  let f = formatters.get(currency)
  if (!f) {
    f = new Intl.NumberFormat('en-IE', { style: 'currency', currency })
    formatters.set(currency, f)
  }
  return f
}

/** 123456 → "1234.56", -5 → "-0.05": the exact decimal for a whole number of cents. */
export function centsToDecimal(cents: number): string {
  if (!Number.isSafeInteger(cents)) throw new Error(`not a whole number of cents: ${cents}`)
  const abs = Math.abs(cents)
  const units = Math.floor(abs / 100)
  const rest = abs % 100
  return `${cents < 0 ? '-' : ''}${units}.${String(rest).padStart(2, '0')}`
}

/** €1,234.56 and -€0.05 in en-IE. Intl formats the decimal string exactly. */
export function formatCents(cents: number, currency = 'EUR'): string {
  const f = formatter(currency)
  return f.format(centsToDecimal(cents) as Intl.StringNumericLiteral)
}

/** What an amount field shows for editing: "1234.56", "-20.00", "0.00". */
export function centsToInput(cents: number): string {
  return centsToDecimal(cents)
}

/**
 * Cents from what someone typed or pasted: "12", "12.5", "12.50", "-3", "€ 7", "−4.20" (a
 * typographic minus), "+5", and either way of writing a thousand and a decimal: "1,234.56" (the
 * Irish keyboard's) and "1.234,56" (a pasted continental figure). The separator written last is
 * the decimal one when both appear; a lone comma before one or two digits is a decimal comma
 * ("12,5" is €12.50), before three it groups thousands ("1,234"). Grouping must be in threes. More
 * than two decimals, letters, or nothing at all → null.
 */
export function parseAmount(input: string): number | null {
  const text = input.replace(/[\s\u00a0\u202f€]/g, '').replace(/^[−–]/, '-')
  const m = /^([+-]?)([\d.,]*)$/.exec(text)
  if (!m) return null
  const [, sign, body = ''] = m
  const dot = body.lastIndexOf('.')
  const comma = body.lastIndexOf(',')
  // which mark separates the cents, and which (if any) groups the thousands
  let decimal: '.' | ',' | null = null
  if (dot >= 0 && comma >= 0) decimal = dot > comma ? '.' : ','
  else if (comma >= 0) decimal = body.indexOf(',') === comma && body.length - comma - 1 <= 2 ? ',' : null
  else if (dot >= 0) decimal = body.indexOf('.') === dot ? '.' : null
  const group = decimal === '.' ? ',' : decimal === ',' ? '.' : comma >= 0 ? ',' : '.'
  const cut = decimal ? body.lastIndexOf(decimal) : -1
  const whole = cut >= 0 ? body.slice(0, cut) : body
  const frac = cut >= 0 ? body.slice(cut + 1) : ''
  if (!/^\d{0,2}$/.test(frac)) return null
  if (whole.includes(group) && !new RegExp(`^\\d{1,3}(?:\\${group}\\d{3})+$`).test(whole)) return null
  const digits = whole.split(group).join('')
  if (!/^\d*$/.test(digits) || (digits === '' && frac === '')) return null
  const cents = Number(digits || '0') * 100 + Number(frac.padEnd(2, '0'))
  if (!Number.isSafeInteger(cents)) return null
  return sign === '-' ? -cents : cents
}

/**
 * How an amount is coloured (design tokens, src/styles/tokens.css):
 *   balance  money you have or owe: negative red, zero muted, else ink
 *   flow     a row's amount: an outflow plain, an inflow green with a plus sign, zero muted
 *   signed   a difference or a total that can go either way: negative red, positive green
 *   plain    no colour
 */
export type AmountKind = 'balance' | 'flow' | 'signed' | 'plain'

export function amountTone(cents: number, kind: AmountKind = 'signed'): string {
  if (kind === 'plain') return ''
  if (cents === 0) return 'text-muted'
  if (cents < 0) return kind === 'flow' ? 'text-ink' : 'text-negative'
  return kind === 'balance' ? 'text-ink' : 'text-positive'
}

/** An inflow reads "+€12.00" so its direction never rests on colour alone. */
export function formatFlow(cents: number, currency = 'EUR'): string {
  return cents > 0 ? `+${formatCents(cents, currency)}` : formatCents(cents, currency)
}
