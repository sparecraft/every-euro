// Field parsing shared by the adapters: money in cents (never through a float), and the date
// formats the Irish banks print (research.md §6).
import type { IsoDate } from '../lib/dates'
import { parseAmount } from '../lib/money'
import { headerKey, type CsvLine } from './csv'
import { ImportError } from './types'

/** Cents from a bank's amount text: "4,321.09", "-3.50", "0.5", "€12.00"; empty → null. */
export function money(text: string | undefined): number | null {
  const t = (text ?? '').replace(/[£$]/g, '').trim()
  if (t === '') return null
  return parseAmount(t)
}

function iso(y: number, m: number, d: number): IsoDate | null {
  const date = new Date(Date.UTC(y, m - 1, d))
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

const year = (y: string) => (y.length === 2 ? 2000 + Number(y) : Number(y))

/** "2026-10-05 14:23:11" or "2026-10-05" (Revolut). */
export function ymd(text: string | undefined): IsoDate | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T]\d{2}:\d{2}(?::\d{2})?)?$/.exec((text ?? '').trim())
  return m ? iso(Number(m[1]), Number(m[2]), Number(m[3])) : null
}

/** "05/10/2026" or "05/10/26": day first (AIB, Bank of Ireland). */
export function dmy(text: string | undefined): IsoDate | null {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})$/.exec((text ?? '').trim())
  return m ? iso(year(m[3]!), Number(m[2]), Number(m[1])) : null
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/** "05 Oct 26", "5 Oct 2026", "05-Oct-26" (PTSB). */
export function dMonY(text: string | undefined): IsoDate | null {
  const m = /^(\d{1,2})[ -]([A-Za-z]{3})[A-Za-z]*[ -](\d{4}|\d{2})$/.exec((text ?? '').trim())
  if (!m) return null
  const month = MONTHS.indexOf(m[2]!.toLowerCase())
  return month < 0 ? null : iso(year(m[3]!), month + 1, Number(m[1]))
}

/** Column positions by header name; the first name found wins. Required columns must exist. */
export function columns<K extends string>(header: string[], wanted: Record<K, { names: string[]; required: boolean }>, bank: string) {
  const keys = header.map(headerKey)
  const out = {} as Record<K, number>
  for (const [k, spec] of Object.entries(wanted) as [K, { names: string[]; required: boolean }][]) {
    const i = keys.findIndex((h) => spec.names.includes(h))
    if (i < 0 && spec.required) throw new ImportError(`This ${bank} file has no "${spec.names[0]}" column.`)
    out[k] = i
  }
  return out
}

/** The data lines after the header, each with its fields or the reason it cannot be used. */
export function* dataLines(lines: CsvLine[], width: number): Generator<{ line: number; fields: string[] } | { line: number; error: string }> {
  for (const l of lines.slice(1)) {
    if (!l.fields) yield { line: l.line, error: 'its quotes do not close' }
    else if (l.fields.length < width) yield { line: l.line, error: `it has ${l.fields.length} of ${width} columns` }
    else yield { line: l.line, fields: l.fields }
  }
}

export const cell = (fields: string[], i: number): string => (i >= 0 ? (fields[i] ?? '').trim() : '')
