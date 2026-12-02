// Bank statement CSVs, parsed in the browser (AGENTS.md decision 9; bank-sync.md §4): the file
// never leaves the phone, only the normalised rows go to import_rows(). The adapter is chosen
// by the header line; files over 2 MB are refused before they are read.
import { aib } from './aib'
import { boi } from './boi'
import { headerKey, parseCsv } from './csv'
import { ptsb } from './ptsb'
import { revolut } from './revolut'
import { ImportError, type ParseResult } from './types'

export { ImportError } from './types'
export type { BankId, NormalisedRow, ParseResult, SkippedLine } from './types'

export const MAX_FILE_BYTES = 2 * 1024 * 1024

// Order matters: PTSB's and Revolut's headers are checked before Bank of Ireland's looser one.
export const ADAPTERS = [revolut, aib, ptsb, boi]

/** The rows of a statement, by whichever bank's header the first line is. */
export function parseStatement(text: string): ParseResult {
  const lines = parseCsv(text)
  const header = lines[0]?.fields
  if (!header) throw new ImportError('The file is empty.')
  const keys = header.map(headerKey)
  const adapter = ADAPTERS.find((a) => a.matches(keys))
  if (!adapter) {
    throw new ImportError('This is not a statement from Revolut, AIB, Bank of Ireland or PTSB (the first line is not one of their headers).')
  }
  const result = adapter.parse(lines)
  if (result.rows.length === 0) throw new ImportError(`This ${adapter.name} file has no rows to import.`)
  return result
}

/** Reads a picked file, refusing anything over 2 MB. */
export async function readStatement(file: File): Promise<ParseResult> {
  if (file.size > MAX_FILE_BYTES) {
    throw new ImportError('This file is larger than 2 MB. Export a shorter date range and try again.')
  }
  return parseStatement(await file.text())
}
