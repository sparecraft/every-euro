// Revolut statement CSV (research.md §6, bank-sync.md §4 adapter table): Type, Product, Started
// Date, Completed Date, Description, Amount, Fee, Currency, State, Balance, selected by name.
// One file per currency. State COMPLETED is booked and dated by Completed Date (Started Date
// travels along as transaction_date, so the completed row finds its pending twin); PENDING is
// pending and REVERTED reverted, both dated by Started Date; DECLINED and FAILED are skipped.
// Fee is not netted into Amount: a non-zero fee becomes its own row, "Revolut fee".
import type { CsvLine } from './csv'
import { cell, columns, dataLines, money, ymd } from './fields'
import type { NormalisedRow, ParseResult, SkippedLine } from './types'

export const revolut = {
  id: 'revolut' as const,
  name: 'Revolut',
  matches: (keys: string[]) => keys.includes('started date') && keys.includes('state') && keys.includes('amount'),
  parse(lines: CsvLine[]): ParseResult {
    const col = columns(lines[0]!.fields ?? [], {
      type: { names: ['type'], required: false },
      product: { names: ['product'], required: false },
      started: { names: ['started date'], required: true },
      completed: { names: ['completed date'], required: false },
      description: { names: ['description'], required: true },
      amount: { names: ['amount'], required: true },
      fee: { names: ['fee'], required: false },
      currency: { names: ['currency'], required: false },
      state: { names: ['state'], required: true },
    }, 'Revolut')
    const width = Math.max(...Object.values(col)) + 1
    const rows: NormalisedRow[] = []
    const skipped: SkippedLine[] = []
    const currencies = new Set<string>()
    const products = new Set<string>()
    for (const l of dataLines(lines, width)) {
      if ('error' in l) {
        skipped.push({ line: l.line, reason: `the line is malformed: ${l.error}` })
        continue
      }
      const f = l.fields
      const state = cell(f, col.state).toUpperCase()
      if (state === 'DECLINED' || state === 'FAILED') {
        skipped.push({ line: l.line, reason: state === 'DECLINED' ? 'declined' : 'failed' })
        continue
      }
      const status = state === 'COMPLETED' ? 'booked' : state === 'PENDING' ? 'pending' : state === 'REVERTED' ? 'reverted' : null
      if (!status) {
        skipped.push({ line: l.line, reason: `unknown state "${cell(f, col.state)}"` })
        continue
      }
      const started = ymd(cell(f, col.started))
      const completed = ymd(cell(f, col.completed))
      const date = status === 'booked' ? (completed ?? started) : started
      const amount = money(cell(f, col.amount))
      const fee = money(cell(f, col.fee)) ?? 0
      if (!date || amount === null) {
        skipped.push({ line: l.line, reason: !date ? 'the date is not a date' : 'the amount is not a number' })
        continue
      }
      const currency = cell(f, col.currency).toUpperCase() || null
      if (currency) currencies.add(currency)
      const product = cell(f, col.product)
      if (product) products.add(product)
      const description = cell(f, col.description)
      const base = {
        line: l.line, date, currency, status,
        ...(status === 'booked' && started && started !== date ? { transaction_date: started } : {}),
      } as const
      rows.push({ ...base, amount, payee_raw: description, memo: null })
      if (fee !== 0) rows.push({ ...base, amount: -Math.abs(fee), payee_raw: 'Revolut fee', memo: description, fee: true })
    }
    const warnings: string[] = []
    if (currencies.size > 1) warnings.push(`The file mixes ${[...currencies].join(', ')}; Revolut exports one file per currency.`)
    if (products.size > 1) warnings.push(`The file has rows of ${[...products].join(' and ')}; import each into its own account.`)
    return { bank: 'revolut', bankName: 'Revolut', rows, skipped, currencies: [...currencies], warnings }
  },
}
