// AIB transaction CSV (research.md §6): Posted Account, Posted Transactions Date,
// Description1..3 (older files: Description), Debit Amount, Credit Amount, Balance, Posted
// Currency, Transaction Type, Local Currency Amount, Local Currency. Three header generations
// exist, so columns are found by name (cells trimmed: some headers start with a space). Dates
// dd/mm/yyyy; positive Debit and Credit with comma thousands inside quotes. Posted rows only.
import type { CsvLine } from './csv'
import { cell, columns, dataLines, dmy, money } from './fields'
import type { NormalisedRow, ParseResult, SkippedLine } from './types'

export const aib = {
  id: 'aib' as const,
  name: 'AIB',
  matches: (keys: string[]) => keys.includes('posted transactions date'),
  parse(lines: CsvLine[]): ParseResult {
    const col = columns(lines[0]!.fields ?? [], {
      date: { names: ['posted transactions date'], required: true },
      d1: { names: ['description1', 'description'], required: true },
      d2: { names: ['description2'], required: false },
      d3: { names: ['description3'], required: false },
      debit: { names: ['debit amount'], required: true },
      credit: { names: ['credit amount'], required: true },
      currency: { names: ['posted currency'], required: false },
    }, 'AIB')
    const width = Math.max(col.date, col.d1, col.debit, col.credit) + 1
    const rows: NormalisedRow[] = []
    const skipped: SkippedLine[] = []
    const currencies = new Set<string>()
    for (const l of dataLines(lines, width)) {
      if ('error' in l) {
        skipped.push({ line: l.line, reason: `the line is malformed: ${l.error}` })
        continue
      }
      const f = l.fields
      const date = dmy(cell(f, col.date))
      const debit = money(cell(f, col.debit))
      const credit = money(cell(f, col.credit))
      if (!date || (debit === null && credit === null)) {
        skipped.push({ line: l.line, reason: !date ? 'the date is not a date' : 'it has neither a debit nor a credit' })
        continue
      }
      const currency = cell(f, col.currency).toUpperCase() || null
      if (currency) currencies.add(currency)
      const memo = [cell(f, col.d2), cell(f, col.d3)].filter(Boolean).join(' ') || null
      rows.push({
        line: l.line, date, amount: (credit ?? 0) - Math.abs(debit ?? 0), currency, payee_raw: cell(f, col.d1), memo,
        status: 'booked',
      })
    }
    return { bank: 'aib', bankName: 'AIB', rows, skipped, currencies: [...currencies], warnings: [] }
  },
}
