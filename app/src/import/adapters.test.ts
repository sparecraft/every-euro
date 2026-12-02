// The four bank adapters on the synthetic fixtures in tests/fixtures/csv/ (headers as
// research.md §6 lists them, invented rows): columns by header name, money in cents, the
// banks' date formats, Revolut's State and Fee, AIB's quoted thousands, PTSB's malformed rows.
import { describe, expect, test } from 'vitest'
import aibCsv from '../../../tests/fixtures/csv/aib.csv?raw'
import boiCsv from '../../../tests/fixtures/csv/boi.csv?raw'
import ptsbCsv from '../../../tests/fixtures/csv/ptsb.csv?raw'
import revolutCsv from '../../../tests/fixtures/csv/revolut.csv?raw'
import { parseCsv } from './csv'
import { dMonY, dmy, money, ymd } from './fields'
import { MAX_FILE_BYTES, parseStatement, readStatement } from './index'

describe('Revolut', () => {
  test('State and Fee: completed rows dated by Completed Date, fees as their own rows, declined skipped', () => {
    const r = parseStatement(revolutCsv)
    expect(r.bank).toBe('revolut')
    expect(r.currencies).toEqual(['EUR'])
    expect(r.warnings).toEqual([])
    expect(r.skipped).toEqual([{ line: 7, reason: 'declined' }])
    expect(r.rows.map((x) => [x.line, x.date, x.transaction_date ?? null, x.amount, x.payee_raw, x.status, x.fee ?? false]))
      .toEqual([
        [2, '2026-10-02', '2026-10-01', -350, 'Synthetic Coffee Co', 'booked', false],
        [3, '2026-10-02', '2026-10-01', -350, 'Synthetic Coffee Co', 'booked', false],
        [4, '2026-10-03', null, 25000, 'Top-Up by *0000', 'booked', false],
        [5, '2026-10-05', null, -10000, 'Cash at Example ATM', 'booked', false],
        [5, '2026-10-05', null, -200, 'Revolut fee', 'booked', true],
        [6, '2026-10-06', null, -800, 'Made-up Taxi', 'reverted', false],
        [8, '2026-10-07', null, -1599, 'Invented Cinema', 'pending', false],
        [9, '2026-10-08', null, -5000, 'To Savings Pot', 'booked', false],
      ])
    expect(r.rows[4]).toMatchObject({ memo: 'Cash at Example ATM', currency: 'EUR' })
  })

  test('columns are found by name in any order, and a file mixing currencies is flagged', () => {
    const r = parseStatement([
      'State,Amount,Currency,Description,Started Date,Completed Date,Fee,Type,Product,Balance',
      'COMPLETED,-1.00,EUR,A,2026-10-01 10:00:00,2026-10-01 10:00:00,0.00,CARD_PAYMENT,Current,1',
      'COMPLETED,-2.00,USD,B,2026-10-01 10:00:00,2026-10-01 10:00:00,0.00,CARD_PAYMENT,Savings,1',
    ].join('\n'))
    expect(r.rows.map((x) => [x.amount, x.currency])).toEqual([[-100, 'EUR'], [-200, 'USD']])
    expect(r.warnings).toHaveLength(2)
  })
})

describe('AIB', () => {
  test('Debit and Credit columns with quoted comma thousands, dd/mm/yyyy, headers with spaces', () => {
    const r = parseStatement(aibCsv)
    expect(r.bank).toBe('aib')
    expect(r.rows.map((x) => [x.date, x.amount, x.payee_raw, x.memo])).toEqual([
      ['2026-10-01', -2345, 'VDP-SYNTHETIC GROCER', null],
      ['2026-10-02', 400000, 'SALARY INVENTED LTD', 'OCT PAY'],
      ['2026-10-03', -123456, 'D/D MADE UP ENERGY', null],
      ['2026-10-03', -999, 'VDC-FAKE BOOKS', 'REF 12345 ONLINE'],
      ['2026-10-04', -50, 'INTEREST', null],
    ])
    expect(r.rows.every((x) => x.status === 'booked' && x.currency === 'EUR')).toBe(true)
    expect(r.skipped).toEqual([{ line: 7, reason: 'the date is not a date' }])
  })

  test('an older header generation with a single Description column', () => {
    const r = parseStatement([
      'Posted Account,Posted Transactions Date,Description,Debit Amount,Credit Amount,Balance,Posted Currency,Transaction Type',
      'X,15/10/2026,CARD PAYMENT TO EXAMPLE,"1,000.00",,10.00,EUR,Debit',
    ].join('\r\n'))
    expect(r.rows).toEqual([{ line: 2, date: '2026-10-15', amount: -100000, currency: 'EUR', payee_raw: 'CARD PAYMENT TO EXAMPLE', memo: null, status: 'booked' }])
  })
})

describe('Bank of Ireland', () => {
  test('Date, Details, Debit, Credit, Balance', () => {
    const r = parseStatement(boiCsv)
    expect(r.bank).toBe('boi')
    expect(r.rows.map((x) => [x.date, x.amount, x.payee_raw, x.currency])).toEqual([
      ['2026-10-01', -4520, 'POS01OCT SYNTHETIC SUPERMARKET', null],
      ['2026-10-02', 250000, 'INVENTED EMPLOYER SALARY', null],
      ['2026-10-05', -3000, 'D/D MADE UP INSURANCE', null],
      ['2026-10-06', -10000, '365 ONLINE FICTIONAL PERSON', null],
      ['2026-10-07', -450, 'POS07OCT EXAMPLE CAFE', null],
    ])
    expect(r.skipped).toEqual([])
  })
})

describe('PTSB', () => {
  test('fully quoted, dd Mon yy, malformed rows skipped and counted', () => {
    const r = parseStatement(ptsbCsv)
    expect(r.bank).toBe('ptsb')
    expect(r.rows.map((x) => [x.line, x.date, x.amount, x.payee_raw])).toEqual([
      [2, '2026-10-01', -1230, 'POS SYNTHETIC CHEMIST'],
      [3, '2026-10-02', 180000, 'INVENTED PAYROLL'],
      [4, '2026-10-03', -3999, 'D/D MADE UP GYM'],
      [7, '2026-10-05', -725, 'EXAMPLE "QUOTED" SHOP'],
    ])
    expect(r.skipped).toEqual([
      { line: 5, reason: 'the line is malformed: it has 2 of 4 columns' },
      { line: 6, reason: 'the line is malformed: the date is not a date' },
      { line: 8, reason: 'the line is malformed: it has no amount' },
    ])
  })

  test('the currency sign in the header may arrive mangled', () => {
    const r = parseStatement('"Date","Description","Money in (â‚¬)","Money out (�)","Balance (€)"\n"09 Oct 26","X","","1.00","0"')
    expect(r.rows.map((x) => x.amount)).toEqual([-100])
  })
})

describe('every file', () => {
  test('an unknown header, an empty file and a header without rows are refused in words', () => {
    expect(() => parseStatement('a,b,c\n1,2,3')).toThrow(/not a statement from Revolut, AIB, Bank of Ireland or PTSB/)
    expect(() => parseStatement('\n\n')).toThrow(/empty/)
    expect(() => parseStatement('Date,Details,Debit,Credit,Balance\n')).toThrow(/no rows to import/)
  })

  test('files over 2 MB are refused before they are read', async () => {
    const big = new File(['x'.repeat(MAX_FILE_BYTES + 1)], 'big.csv', { type: 'text/csv' })
    await expect(readStatement(big)).rejects.toThrow(/larger than 2 MB/)
    const ok = new File([boiCsv], 'boi.csv', { type: 'text/csv' })
    expect((await readStatement(ok)).rows).toHaveLength(5)
  })

  test('the CSV reader: quotes, doubled quotes, unclosed quotes and blank lines', () => {
    expect(parseCsv('﻿a,"b,c","d ""e"""\r\n\r\n x , "y" ,z\n"open,1')).toEqual([
      { line: 1, fields: ['a', 'b,c', 'd "e"'] },
      { line: 3, fields: ['x', 'y', 'z'] },
      { line: 4, fields: null },
    ])
  })

  test('money and dates never go through a float and refuse impossible values', () => {
    expect([money('4,321.09'), money('-3.50'), money('0.5'), money('€12'), money(''), money('1.234')])
      .toEqual([432109, -350, 50, 1200, null, null])
    expect([ymd('2026-10-05 14:23:11'), ymd('2026-02-30 00:00:00'), dmy('05/10/2026'), dmy('31/09/2026'), dmy('5/1/26')])
      .toEqual(['2026-10-05', null, '2026-10-05', null, '2026-01-05'])
    expect([dMonY('05 Oct 26'), dMonY('5 October 2026'), dMonY('05-Oct-26'), dMonY('32 Oct 26'), dMonY('05 Foo 26')])
      .toEqual(['2026-10-05', '2026-10-05', '2026-10-05', null, null])
  })
})
