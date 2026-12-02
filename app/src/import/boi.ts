// Bank of Ireland CSV from 365 online on a desktop (research.md §6): Date, Details, Debit,
// Credit, Balance. Dates dd/mm/yyyy; positive Debit and Credit. No currency column: the rows
// are in the account's currency. Posted rows only, as far as anyone knows.
import type { CsvLine } from './csv'
import { cell, columns, dataLines, dmy, money } from './fields'
import type { NormalisedRow, ParseResult, SkippedLine } from './types'

export const boi = {
  id: 'boi' as const,
  name: 'Bank of Ireland',
  matches: (keys: string[]) => ['date', 'details', 'debit', 'credit'].every((k) => keys.includes(k)),
  parse(lines: CsvLine[]): ParseResult {
    const col = columns(lines[0]!.fields ?? [], {
      date: { names: ['date'], required: true },
      details: { names: ['details'], required: true },
      debit: { names: ['debit'], required: true },
      credit: { names: ['credit'], required: true },
    }, 'Bank of Ireland')
    const width = Math.max(...Object.values(col)) + 1
    const rows: NormalisedRow[] = []
    const skipped: SkippedLine[] = []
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
      rows.push({
        line: l.line, date, amount: (credit ?? 0) - Math.abs(debit ?? 0), currency: null, payee_raw: cell(f, col.details),
        memo: null, status: 'booked',
      })
    }
    return { bank: 'boi', bankName: 'Bank of Ireland', rows, skipped, currencies: [], warnings: [] }
  },
}
