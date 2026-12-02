// A small CSV reader for bank exports: one record per line (bank exports have no line breaks
// inside fields), commas inside double quotes, "" as a quote, and lenient about stray quotes
// inside a quoted field (PTSB). A line whose quotes never close is reported as null, so one
// bad line never swallows the rest of the file.

export interface CsvLine {
  /** 1-based line number in the file */
  line: number
  fields: string[] | null
}

function parseLine(s: string): string[] | null {
  const out: string[] = []
  let field = ''
  let quoted = false
  let inQuotes = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"'
          i++
          continue
        }
        let j = i + 1
        while (s[j] === ' ' || s[j] === '\t') j++
        if (j >= s.length || s[j] === ',') {
          inQuotes = false
          i = j - 1
          continue
        }
        field += '"' // a stray quote inside the field
        continue
      }
      field += c
      continue
    }
    if (c === ',') {
      out.push(quoted ? field : field.trim())
      field = ''
      quoted = false
    } else if (c === '"' && field.trim() === '' && !quoted) {
      inQuotes = true
      quoted = true
      field = ''
    } else {
      field += c
    }
  }
  if (inQuotes) return null
  out.push(quoted ? field : field.trim())
  return out
}

/** Every non-empty line of the text, in order, with its line number. */
export function parseCsv(text: string): CsvLine[] {
  const lines = text.replace(/^﻿/, '').split(/\r\n|\n|\r/)
  const out: CsvLine[] = []
  lines.forEach((raw, i) => {
    if (raw.trim() === '') return
    out.push({ line: i + 1, fields: parseLine(raw) })
  })
  return out
}

/** A header cell as adapters compare it: lower case, letters and digits only ("Money in (€)" → "money in"). */
export function headerKey(cell: string): string {
  return cell.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}
