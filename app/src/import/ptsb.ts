// PTSB "download transactions" CSV (research.md §6). No format is published; the only sample
// is fully quoted "Date","Description","Money in (€)","Money out (€)","Balance (€)" with
// dd Mon yy dates, Balance always 0 and some malformed rows. Columns are found by name with
// the currency sign ignored (it may arrive in any encoding); a row with missing columns, a date
// that is not a date or no amount is skipped and counted, never guessed. Validate against a
// fresh export (the add-csv-bank skill).
import type { CsvLine } from './csv'
import { cell, columns, dataLines, dMonY, dmy, money } from './fields'
import type { NormalisedRow, ParseResult, SkippedLine } from './types'

export const ptsb = {
  id: 'ptsb' as const,
  name: 'PTSB',
  matches: (keys: string[]) => keys.includes('date') && keys.includes('description')
    && keys.some((k) => k.startsWith('money in')) && keys.some((k) => k.startsWith('money out')),
  parse(lines: CsvLine[]): ParseResult {
    const header = (lines[0]!.fields ?? []).map((h) => h.replace(/\(.*\)/, ''))
    const col = columns(header, {
      date: { names: ['date'], required: true },
      description: { names: ['description'], required: true },
      moneyIn: { names: ['money in'], required: true },
      moneyOut: { names: ['money out'], required: true },
    }, 'PTSB')
    const width = Math.max(...Object.values(col)) + 1
    const rows: NormalisedRow[] = []
    const skipped: SkippedLine[] = []
    for (const l of dataLines(lines, width)) {
      if ('error' in l) {
        skipped.push({ line: l.line, reason: `the line is malformed: ${l.error}` })
        continue
      }
      const f = l.fields
      const date = dMonY(cell(f, col.date)) ?? dmy(cell(f, col.date))
      const moneyIn = money(cell(f, col.moneyIn))
      const moneyOut = money(cell(f, col.moneyOut))
      if (!date) {
        skipped.push({ line: l.line, reason: 'the line is malformed: the date is not a date' })
        continue
      }
      if (moneyIn === null && moneyOut === null) {
        skipped.push({ line: l.line, reason: 'the line is malformed: it has no amount' })
        continue
      }
      rows.push({
        line: l.line, date, amount: Math.abs(moneyIn ?? 0) - Math.abs(moneyOut ?? 0), currency: null,
        payee_raw: cell(f, col.description), memo: null, status: 'booked',
      })
    }
    return { bank: 'ptsb', bankName: 'PTSB', rows, skipped, currencies: [], warnings: [] }
  },
}
