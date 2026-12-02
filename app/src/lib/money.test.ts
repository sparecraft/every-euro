import { describe, expect, test } from 'vitest'
import { centsToDecimal, formatCents, parseAmount } from './money'

describe('formatting cents (Intl en-IE, EUR)', () => {
  test.each([
    [0, '€0.00'], [5, '€0.05'], [-5, '-€0.05'], [123456, '€1,234.56'], [-152000, '-€1,520.00'],
    [100000000000, '€1,000,000,000.00'], [Number.MAX_SAFE_INTEGER, '€90,071,992,547,409.91'],
  ])('%i → %s', (cents, text) => {
    expect(formatCents(cents)).toBe(text)
  })

  test('other currencies keep their own symbol', () => {
    expect(formatCents(86600, 'USD')).toBe('US$866.00')
  })

  test('the decimal string is exact and refuses fractions of a cent', () => {
    expect(centsToDecimal(-45050)).toBe('-450.50')
    expect(() => centsToDecimal(1.5)).toThrow(/whole number of cents/)
  })
})

describe('parsing what people type into cents', () => {
  test.each([
    ['12', 1200], ['12.5', 1250], ['12.50', 1250], ['0.07', 7], ['.5', 50], ['-3', -300], ['+5', 500],
    ['1,234.56', 123456], ['€ 7', 700], ['−4.20', -420], [' 300.00 ', 30000], ['0', 0],
  ])('%s → %i', (text, cents) => {
    expect(parseAmount(text)).toBe(cents)
  })

  test.each([
    // a decimal comma, typed or pasted
    ['12,5', 1250], ['12,50', 1250], ['0,07', 7], ['-4,20', -420], ['12,', 1200],
    // a continental figure: dots group the thousands, the comma is the decimal
    ['1.234,56', 123456], ['1.234.567,89', 123456789], ['€ 1.234,00', 123400],
    // the Irish keyboard's: commas group, the dot is the decimal
    ['1,234', 123400], ['1,234,567', 123456700], ['1,234,567.89', 123456789],
    // a pasted figure with spaces (also non-breaking) between the thousands
    ['1 234,56', 123456], ['1\u00a0234.56', 123456],
  ])('%s → %i (either convention)', (text, cents) => {
    expect(parseAmount(text)).toBe(cents)
  })

  test.each(['1,234,56', '12,3456', '1.23.456', '1,2345.00', '12.345,6,7', ',', '1.234'])('%j is ambiguous or malformed', (text) => {
    expect(parseAmount(text)).toBe(null)
  })

  test.each(['', '-', '.', '12.345', 'abc', '1.2.3', '12e3', '--5'])('%j is not an amount', (text) => {
    expect(parseAmount(text)).toBe(null)
  })

  test('no binary fractions: 0.1 + 0.2 style inputs stay exact', () => {
    expect((parseAmount('0.10') ?? 0) + (parseAmount('0.20') ?? 0)).toBe(30)
    expect(parseAmount('1234567.89')).toBe(123456789)
  })
})
