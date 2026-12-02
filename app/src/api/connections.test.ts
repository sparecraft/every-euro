// The messages a failed bank-connection call shows (docs/bank-sync.md §3).
import { describe, expect, test } from 'vitest'
import { connectionErrorText } from './connections'

describe('connectionErrorText', () => {
  test('an unknown bank shows the names Enable Banking does list for the country', () => {
    expect(connectionErrorText('aspsp_unknown', { aspsps: ['N26', 'Sparkasse'] }))
      .toBe('Enable Banking does not list this bank for the connection’s country. It lists: N26, Sparkasse.')
    const many = Array.from({ length: 15 }, (_, i) => `Bank ${i + 1}`)
    expect(connectionErrorText('aspsp_unknown', { aspsps: many })).toMatch(/Bank 12, and 3 more\.$/)
    expect(connectionErrorText('aspsp_unknown', {})).toBe('Enable Banking does not list this bank for the connection’s country.')
  })

  test('an unknown code still says what failed', () => {
    expect(connectionErrorText('weird')).toBe('The bank connection failed (weird).')
  })
})
