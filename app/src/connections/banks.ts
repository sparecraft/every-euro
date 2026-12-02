// What "Add connection" offers (docs/bank-sync.md §3 "As built (M3c)"; SETUP.md "Add-on 1").
//
// Banks: the Irish entries of Enable Banking's GET /aspsps plus Revolut, which it lists under
// Lithuania (Revolut Bank UAB, cross-border; research.md §2). banks.test.ts keeps this list equal
// to that filter over tests/fixtures/enable-banking/aspsps-production.json. The name and country
// are what POST /auth needs; eb-auth-start looks them up in GET /aspsps and refuses a pair it does
// not list (aspsp_unknown), so a bank Enable Banking names differently shows on the first connect,
// and "Another bank" takes the name and country exactly as Enable Banking lists them.
//
// Keys: the Edge Function secret holding the application's private key. Each person has their
// own Enable Banking application (AGENTS.md decision 2), stored as EB_PRIVATE_KEY_<slot>_B64 for
// their household slot; the database accepts only their own slot's name from the app (any of the
// four for a login made before slots), and refuses a key or application id another person's
// connection uses.

import { slotsOf, type MyProfile } from '../api/profile'

export interface Bank {
  name: string
  country: string
  /** the consent's length, from maximum_consent_validity */
  consentDays: number
}

export const BANKS: Bank[] = [
  { name: 'AIB', country: 'IE', consentDays: 180 },
  { name: 'Bank of Ireland', country: 'IE', consentDays: 180 },
  { name: 'PTSB', country: 'IE', consentDays: 90 },
  { name: 'Revolut', country: 'LT', consentDays: 180 },
]

interface Aspsp {
  name: string
  country: string
  maximum_consent_validity?: number
}

/** GET /aspsps filtered as the form needs it: the Irish banks, then Revolut wherever it is listed. */
export function banksOf(aspsps: Aspsp[]): Bank[] {
  const bank = (a: Aspsp): Bank => ({ name: a.name, country: a.country, consentDays: Math.round((a.maximum_consent_validity ?? 0) / 86_400) })
  return [
    ...aspsps.filter((a) => a.country === 'IE').map(bank),
    ...aspsps.filter((a) => a.country !== 'IE' && /^revolut\b/i.test(a.name)).map(bank),
  ]
}

/** The Edge Function secret names a connection may use: EB_PRIVATE_KEY_<slot>_B64 (slots 1–4). */
export const KEY_SECRET_NAME = /^EB_PRIVATE_KEY_[1-4]_B64$/
export type KeySecretName = `EB_PRIVATE_KEY_${1 | 2 | 3 | 4}_B64`

export const isKeySecretName = (name: string | null | undefined): name is KeySecretName =>
  typeof name === 'string' && KEY_SECRET_NAME.test(name)

/** The key choices for the signed-in person: their own slot's, or all four before slots. */
export function keySecretsFor(profile: MyProfile | null | undefined): { name: KeySecretName; label: string }[] {
  return slotsOf(profile).map(({ slot, owner }) => {
    const name = `EB_PRIVATE_KEY_${slot}_B64` as KeySecretName
    return { name, label: `${owner}’s application (slot ${slot})` }
  })
}

/** An Enable Banking application id: a UUID, as the Control Panel shows it. */
export const APPLICATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
