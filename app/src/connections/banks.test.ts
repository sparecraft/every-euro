// The banks "Add connection" offers are GET /aspsps filtered to Ireland plus Revolut (the
// synthetic recording in tests/fixtures/enable-banking/aspsps-production.json).
import { describe, expect, test } from 'vitest'
import aspspsJson from '../../../tests/fixtures/enable-banking/aspsps-production.json?raw'
import { APPLICATION_ID, BANKS, banksOf, isKeySecretName, keySecretsFor } from './banks'

describe('banks and keys', () => {
  test('the list is the fixture\'s Irish banks plus Revolut, with their consent lengths', () => {
    const { aspsps } = JSON.parse(aspspsJson) as { aspsps: { name: string; country: string; maximum_consent_validity: number }[] }
    expect(banksOf(aspsps)).toEqual(BANKS)
    expect(BANKS.find((b) => b.name === 'PTSB')!.consentDays).toBe(90)  // research.md §2
    expect(BANKS.map((b) => b.country)).not.toContain('FI')
  })

  test('the key of the member\'s own slot (all four before slots), and application ids are UUIDs', () => {
    expect(keySecretsFor({ display_name: 'Carol', member_slot: 3 })).toEqual([
      { name: 'EB_PRIVATE_KEY_3_B64', label: 'Carol’s application (slot 3)' },
    ])
    expect(keySecretsFor(null).map((k) => k.name)).toEqual([
      'EB_PRIVATE_KEY_1_B64', 'EB_PRIVATE_KEY_2_B64', 'EB_PRIVATE_KEY_3_B64', 'EB_PRIVATE_KEY_4_B64',
    ])
    expect(keySecretsFor({ display_name: 'Dan', member_slot: null })[1]!.label).toBe('Member 2’s application (slot 2)')
    expect(isKeySecretName('EB_SANDBOX_KEY_B64')).toBe(false)
    expect(isKeySecretName('EB_PRIVATE_KEY_5_B64')).toBe(false)
    expect(isKeySecretName('EB_PRIVATE_KEY_2_B64')).toBe(true)
    expect(APPLICATION_ID.test('0a0a0a0a-1111-4222-8333-444444444444')).toBe(true)
    expect(APPLICATION_ID.test('not an id')).toBe(false)
  })
})
