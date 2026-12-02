// The export files (csv.ts): quoting, the byte-order mark, YNAB's register and plan columns in
// order, splits as one row per line, transfers, foreign-currency accounts, the inflow category,
// the categories file and the file names.
import { describe, expect, test } from 'vitest'
import type { ExportRow } from '../api/export'
import type { Target } from '../api/targets'
import type { CategoryMonth } from '../api/types'
import { categories, groups } from '../test/fixtureA'
import {
  BOM, budgetCsv, categoriesCsv, csvField, exportFileName, fileSize, flowCells, nativeCell, orderedCategories, PREVIEW_ROWS, safeText,
  slug, toCsv, transactionsCsv, ynabDate, ynabMonth,
} from './csv'
import { csvBlob } from './save'

const row = (over: Partial<ExportRow>): ExportRow => ({
  id: 't1', date: '2026-10-04', account_id: 'current', account_name: 'Current', account_currency: 'EUR', payee_name: 'Tesco',
  category_id: 'groceries', category_name: 'Groceries', transfer_id: null, transfer_account_name: null, amount: -1240,
  amount_budget: -1240, memo: null, cleared: 'cleared', is_split: false, lines: null, ...over,
})
const ctx = { currency: 'EUR', categories, groups }

/** The file's lines, each split into its unquoted fields (no field here holds a comma or a quote). */
function lines(text: string): string[][] {
  return text.split('\r\n').filter(Boolean).map((l) => l.slice(1, -1).split('","'))
}

describe('CSV fields', () => {
  test('every field is quoted and a quote inside is doubled', () => {
    expect(csvField('Tesco')).toBe('"Tesco"')
    expect(csvField('say "hi", then go')).toBe('"say ""hi"", then go"')
    expect(csvField('')).toBe('""')
    expect(toCsv(['A', 'B'], [['1', 'x,y'], ['2', 'line\nbreak']])).toBe('"A","B"\r\n"1","x,y"\r\n"2","line\nbreak"\r\n')
  })

  test('text a spreadsheet would run as a formula gets an apostrophe; a minus or plain text does not', () => {
    expect(safeText('=HYPERLINK("x")')).toBe('\'=HYPERLINK("x")')
    expect(safeText('+353 1 234')).toBe("'+353 1 234")
    expect(safeText('@sum')).toBe("'@sum")
    expect(safeText('- groceries')).toBe('- groceries')
    expect(safeText('Tesco')).toBe('Tesco')
    expect(safeText(null)).toBe('')
  })

  test('dates DD/MM/YYYY, months as YNAB spells them, amounts as YNAB writes them', () => {
    expect(ynabDate('2026-10-04')).toBe('04/10/2026')
    expect(ynabMonth('2026-09')).toBe('Sep 2026')
    expect(ynabMonth('2026-10')).toBe('Oct 2026')
    expect(flowCells(-1240, 'EUR')).toEqual(['€12.40', '€0.00'])
    expect(flowCells(123456, 'EUR')).toEqual(['€0.00', '€1,234.56'])
    expect(flowCells(0, 'EUR')).toEqual(['€0.00', '€0.00'])
    expect(nativeCell(-1240, 'USD')).toBe('USD -12.40')
    expect(nativeCell(5, 'USD')).toBe('USD 0.05')
  })

  test('the file is UTF-8 with a byte-order mark in front, for Excel and Numbers', async () => {
    const blob = csvBlob('"Café"\r\n')
    expect(blob.type).toBe('text/csv;charset=utf-8')
    const bytes = new Uint8Array(await blob.arrayBuffer())
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    expect(new TextDecoder().decode(bytes.slice(3))).toBe('"Café"\r\n')
    expect(BOM).toBe('\uFEFF')
    expect(fileSize('x'.repeat(10))).toBe('13 bytes')
    expect(fileSize('x'.repeat(85_997))).toBe('86 KB')
    expect(fileSize('x'.repeat(1_234_000))).toBe('1.2 MB')
  })
})

describe('the transactions file (a YNAB register export)', () => {
  test("YNAB's columns in YNAB's order, Flag empty, amounts and cleared as YNAB has them", () => {
    const csv = transactionsCsv([
      row({}),
      row({ id: 't2', date: '2026-10-05', payee_name: 'Employer', category_id: 'inflow', category_name: 'Inflow: Ready to Assign',
        amount: 250000, amount_budget: 250000, memo: 'October', cleared: 'reconciled' }),
      row({ id: 't3', category_id: null, category_name: null, payee_name: null, cleared: 'uncleared' }),
    ], ctx)
    const [header, a, b, c] = lines(csv.text)
    expect(header).toEqual(['Account', 'Flag', 'Date', 'Payee', 'Category Group/Category', 'Category Group', 'Category', 'Memo',
      'Outflow', 'Inflow', 'Cleared'])
    expect(a).toEqual(['Current', '', '04/10/2026', 'Tesco', 'Everyday: Groceries', 'Everyday', 'Groceries', '', '€12.40', '€0.00', 'Cleared'])
    // the inflow category is YNAB's own, whatever it is called here
    expect(b).toEqual(['Current', '', '05/10/2026', 'Employer', 'Inflow: Ready to Assign', 'Inflow', 'Ready to Assign', 'October',
      '€0.00', '€2,500.00', 'Reconciled'])
    expect(c).toEqual(['Current', '', '04/10/2026', '', '', '', '', '', '€12.40', '€0.00', 'Uncleared'])
    expect(csv.rows).toBe(3)
    expect(csv.header).toEqual(header)
  })

  test('a transfer is paid to "Transfer : <the other account>"; between two cash accounts it has no category', () => {
    const csv = transactionsCsv([
      row({ payee_name: 'Savings', transfer_id: 'x1', transfer_account_name: 'Savings', category_id: null, category_name: null,
        amount: -50000, amount_budget: -50000 }),
      // to a tracking account it keeps its category, as in YNAB
      row({ payee_name: null, transfer_id: 'x2', transfer_account_name: 'Pension', amount: -20000, amount_budget: -20000,
        category_id: 'fun', category_name: 'Fun' }),
    ], ctx)
    const [, a, b] = lines(csv.text)
    expect(a!.slice(3, 7)).toEqual(['Transfer : Savings', '', '', ''])
    expect(b!.slice(3, 7)).toEqual(['Transfer : Pension', 'Everyday: Fun', 'Everyday', 'Fun'])
  })

  test("a split is one row per line, each with the parent's payee and memo (the line's own after it)", () => {
    const csv = transactionsCsv([row({
      is_split: true, category_id: null, category_name: null, memo: 'Weekly shop', amount: -6000, amount_budget: -6000,
      lines: [
        { id: 'l1', amount: -4000, amount_budget: -4000, category_id: 'groceries', category_name: 'Groceries', transfer_id: null,
          transfer_account_name: null, memo: null },
        { id: 'l2', amount: -1500, amount_budget: -1500, category_id: 'eating-out', category_name: 'Eating Out', transfer_id: null,
          transfer_account_name: null, memo: 'Coffee' },
        { id: 'l3', amount: -500, amount_budget: -500, category_id: null, category_name: null, transfer_id: 'x9',
          transfer_account_name: 'Savings', memo: null },
      ],
    })], ctx)
    const [, a, b, c] = lines(csv.text)
    expect(csv.rows).toBe(3)
    expect(a).toEqual(['Current', '', '04/10/2026', 'Tesco', 'Everyday: Groceries', 'Everyday', 'Groceries', 'Weekly shop', '€40.00', '€0.00', 'Cleared'])
    expect(b).toEqual(['Current', '', '04/10/2026', 'Tesco', 'Everyday: Eating Out', 'Everyday', 'Eating Out', 'Weekly shop / Coffee', '€15.00', '€0.00', 'Cleared'])
    expect(c!.slice(3, 9)).toEqual(['Transfer : Savings', '', '', '', 'Weekly shop', '€5.00'])
  })

  test('a foreign-currency account: Outflow and Inflow in the budget currency, its own amount in a last Currency column', () => {
    const csv = transactionsCsv([
      row({}),
      row({ account_name: 'USD Pocket', account_currency: 'USD', amount: -2000, amount_budget: -1840 }),
      row({ account_name: 'USD Pocket', account_currency: 'USD', is_split: true, amount: -3000, amount_budget: -2760, lines: [
        { id: 'l1', amount: -3000, amount_budget: -2760, category_id: 'fun', category_name: 'Fun', transfer_id: null,
          transfer_account_name: null, memo: null },
      ] }),
    ], ctx)
    const [header, eur, usd, split] = lines(csv.text)
    expect(header!.at(-1)).toBe('Currency')
    expect(header).toHaveLength(12)
    expect(eur!.slice(8)).toEqual(['€12.40', '€0.00', 'Cleared', ''])
    expect(usd!.slice(8)).toEqual(['€18.40', '€0.00', 'Cleared', 'USD -20.00'])
    expect(split!.slice(8)).toEqual(['€27.60', '€0.00', 'Cleared', 'USD -30.00'])
    // without one, the file keeps YNAB's eleven columns exactly
    expect(lines(transactionsCsv([row({})], ctx).text)[0]).toHaveLength(11)
  })

  test('names that need it are quoted and guarded; only the first rows are kept for the preview', () => {
    const many = Array.from({ length: 8 }, (_, i) => row({ id: `t${i}`, memo: i === 0 ? 'with "friends", late' : null, payee_name: i === 1 ? '=1+1' : 'Tesco' }))
    const csv = transactionsCsv(many, ctx)
    expect(csv.text.split('\r\n')[1]).toContain('"with ""friends"", late"')
    expect(csv.text.split('\r\n')[2]).toContain(`"'=1+1"`)
    expect(csv.preview).toHaveLength(PREVIEW_ROWS)
    expect(csv.rows).toBe(8)
  })
})

describe('the budget file (a YNAB plan export)', () => {
  const cm = (category_id: string | null, assigned: number, activity: number, available: number): CategoryMonth => ({
    category_id, month: '2026-10-01', carry_in: 0, assigned, activity, available, needed: null, underfunded: null, progress: null, state: null,
  })

  test("YNAB's plan columns, each month's categories in the budget's order, signed amounts", () => {
    const csv = budgetCsv([
      { month: '2026-09', rows: [cm('rent', 90000, -90000, 0), cm('groceries', 30000, -32000, -2000), cm(null, 0, 0, 0)] },
      { month: '2026-10', rows: [cm('groceries', 30000, -1240, 26760), cm(null, 0, -500, -500)] },
    ], ctx)
    const [header, ...rest] = lines(csv.text)
    expect(header).toEqual(['Month', 'Category Group/Category', 'Category Group', 'Category', 'Assigned', 'Activity', 'Available'])
    expect(rest).toEqual([
      ['Sep 2026', 'Everyday: Groceries', 'Everyday', 'Groceries', '€300.00', '-€320.00', '-€20.00'],
      ['Sep 2026', 'Housing: Rent', 'Housing', 'Rent', '€900.00', '-€900.00', '€0.00'],
      ['Oct 2026', 'Everyday: Groceries', 'Everyday', 'Groceries', '€300.00', '-€12.40', '€267.60'],
      // Uncategorised only when it has money, last
      ['Oct 2026', 'Uncategorised', '', 'Uncategorised', '€0.00', '-€5.00', '-€5.00'],
    ])
    expect(csv.rows).toBe(4)
  })

  test("the budget's order: groups by theirs, categories by theirs, the inflow category left out", () => {
    expect(orderedCategories(categories, groups).map((c) => c.id)).toEqual(['groceries', 'eating-out', 'fun', 'rent'])
    const reversed = groups.map((g, i) => ({ ...g, sort_order: -i }))
    expect(orderedCategories(categories, reversed).map((c) => c.id)).toEqual(['rent', 'groceries', 'eating-out', 'fun'])
  })
})

describe('the categories file', () => {
  test('group, category, hidden (its own or its group) and the target in words', () => {
    const target: Target = {
      category_id: 'rent', type: 'spending_monthly', amount: 90000, mode: 'set_aside', weekday: null, due_month: null, repeat: null,
      created_month: '2026-01-01', linked_account_id: null,
    }
    const hiddenFun = categories.map((c) => (c.id === 'fun' ? { ...c, hidden: true } : c))
    const csv = categoriesCsv(hiddenFun, groups.map((g) => (g.id === 'g-housing' ? { ...g, hidden: true } : g)), [target])
    expect(lines(csv.text)).toEqual([
      ['Category Group/Category', 'Category Group', 'Category', 'Hidden', 'Target'],
      ['Everyday: Groceries', 'Everyday', 'Groceries', 'No', ''],
      ['Everyday: Eating Out', 'Everyday', 'Eating Out', 'No', ''],
      ['Everyday: Fun', 'Everyday', 'Fun', 'Yes', ''],
      ['Housing: Rent', 'Housing', 'Rent', 'Yes', 'Set aside another €900.00 each month'],
    ])
  })
})

describe('file names', () => {
  test('the budget, what it is, and its dates or months', () => {
    expect(exportFileName('Alice', { kind: 'transactions', from: '2026-10-01', to: '2026-10-31', today: '2026-10-23' }))
      .toBe('every-euro-alice-transactions-2026-10-01-to-2026-10-31.csv')
    expect(exportFileName('Household', { kind: 'transactions', from: null, to: null, today: '2026-10-23' }))
      .toBe('every-euro-household-transactions-all-2026-10-23.csv')
    expect(exportFileName('Alice', { kind: 'transactions', from: '2026-10-01', to: null, today: '2026-10-23' }))
      .toBe('every-euro-alice-transactions-2026-10-01-to-2026-10-23.csv')
    expect(exportFileName('Alice', { kind: 'budget', from: '2026-01', to: '2026-10' })).toBe('every-euro-alice-budget-2026-01-to-2026-10.csv')
    expect(exportFileName('Alice', { kind: 'budget', from: '2026-10', to: '2026-10' })).toBe('every-euro-alice-budget-2026-10.csv')
    expect(exportFileName('Bob', { kind: 'categories', today: '2026-10-23' })).toBe('every-euro-bob-categories-2026-10-23.csv')
  })

  test('a budget name becomes a plain slug', () => {
    expect(slug('Café & Co')).toBe('cafe-co')
    expect(slug('  Joint (2026)  ')).toBe('joint-2026')
    expect(slug('🏠')).toBe('budget')
  })
})
