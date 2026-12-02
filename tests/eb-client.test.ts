// The Enable Banking client and row conversion (docs/bank-sync.md §1, §4, §8; research.md §1–§2)
// against the recorded synthetic responses in tests/fixtures/enable-banking: request shapes,
// PSU headers only when given, error codes and their kinds, and the normalised rows.
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import { EB_API, ebClient, ebErrorOf, maximumConsent, resolveAspsp, type Aspsp, type Balance, type Transaction } from '../supabase/functions/_shared/eb-client.ts'
import {
  counterpartyKey, maskAccounts, maskIban, merchantCategoryCode, normaliseTransaction, pickBalance, toCents, type NoRefCounts,
} from '../supabase/functions/_shared/eb-rows.ts'
import { sha256Hex } from '../supabase/functions/_shared/sha256.ts'

const fixture = <T = unknown>(name: string): T =>
  JSON.parse(readFileSync(new URL(`./fixtures/enable-banking/${name}`, import.meta.url), 'utf8')) as T
const page = (name: string) => fixture<{ transactions: Transaction[]; continuation_key?: string }>(name)

interface Seen { method: string; url: string; headers: Record<string, string>; body: unknown }
function recorder(respond: (url: string, method: string) => Response) {
  const seen: Seen[] = []
  const fetchFn = async (url: string, init: RequestInit = {}) => {
    seen.push({ method: init.method ?? 'GET', url, headers: { ...(init.headers as Record<string, string>) },
                body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined })
    return respond(url, init.method ?? 'GET')
  }
  return { seen, client: ebClient({ fetch: fetchFn, jwt: async () => 'test.jwt.token' }) }
}
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })

describe('requests', () => {
  test('POST /auth and POST /sessions carry the JWT and JSON bodies', async () => {
    const { seen, client } = recorder((url) => ok(url.endsWith('/auth') ? fixture('auth.json') : fixture('sessions.json')))
    const auth = await client.startAuth({ access: { valid_until: '2027-04-20T05:00:00.000Z' }, aspsp: { name: 'Mock ASPSP', country: 'IE' },
      state: 's'.repeat(43), redirect_url: 'https://app.example/auth/callback', psu_type: 'personal' })
    expect(auth.url).toMatch(/^https:\/\/mock-aspsp\.example\//)
    const session = await client.createSession('code-123')
    expect(session.accounts.map((a) => a.name)).toEqual(['Current Account', 'Joint Account (A & B)'])
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([`POST ${EB_API}/auth`, `POST ${EB_API}/sessions`])
    expect(seen[0]!.headers).toMatchObject({ authorization: 'Bearer test.jwt.token', 'content-type': 'application/json' })
    expect(seen[1]!.body).toEqual({ code: 'code-123' })
  })

  test('GET /aspsps gives each bank\'s maximum consent', async () => {
    const { seen, client } = recorder(() => ok(fixture('aspsps.json')))
    const list = await client.aspsps('IE')
    expect(seen[0]!.url).toBe(`${EB_API}/aspsps?country=IE&psu_type=personal`)
    expect(maximumConsent(list, 'Mock ASPSP', 'IE')).toBe(15552000)      // 180 days
    expect(maximumConsent(list, 'Mock Savings Bank', 'IE')).toBe(7776000) // 90 days, like PTSB
    expect(maximumConsent(list, 'Mock ASPSP', 'FI')).toBe(null)
  })

  test('a bank is found as Enable Banking writes it: exactly, then by folded name, then by the app\'s short forms', () => {
    const irish: Aspsp[] = [
      { name: 'AIB', country: 'IE', maximum_consent_validity: 15552000 },
      { name: 'Bank of Ireland', country: 'IE', maximum_consent_validity: 15552000 },
      { name: 'Permanent TSB', country: 'IE', maximum_consent_validity: 7776000, psu_types: ['business'] },
      { name: 'Permanent TSB', country: 'IE', maximum_consent_validity: 7776000, psu_types: ['personal'] },
      { name: 'Revolut', country: 'LT', maximum_consent_validity: 15552000 },
    ]
    expect(resolveAspsp(irish, 'Permanent TSB', 'IE')?.psu_types).toEqual(['business']) // exact name: the first entry
    expect(resolveAspsp(irish, 'permanent tsb', 'IE')?.psu_types).toEqual(['personal'])
    expect(resolveAspsp(irish, 'PTSB', 'IE')).toMatchObject({ name: 'Permanent TSB', psu_types: ['personal'] })
    expect(resolveAspsp(irish, 'BOI', 'IE')?.name).toBe('Bank of Ireland')
    expect(resolveAspsp(irish, 'Allied Irish Banks', 'IE')?.name).toBe('AIB')
    expect(resolveAspsp(irish, 'PTSB', 'FI')).toBe(null)
    expect(resolveAspsp(irish, 'Ulster Bank', 'IE')).toBe(null)
    expect(maximumConsent(irish, 'PTSB', 'IE')).toBe(7776000)
  })

  test('balances and transactions: PSU headers when given, never otherwise; strategy and continuation key in the query', async () => {
    const { seen, client } = recorder((url) => ok(url.includes('/balances') ? fixture('balances.json') : page('transactions-current-1.json')))
    const uid = 'a1a1a1a1-0000-4000-8000-000000000001'
    await client.balances(uid, { ip: '198.51.100.7', user_agent: 'Mozilla/5.0 (iPhone)' })
    const p = await client.transactions(uid, { strategy: 'longest', continuation_key: 'ck-current-page-2' }, { ip: '198.51.100.7', user_agent: null })
    await client.transactions(uid, { date_from: '2026-07-25', transaction_status: 'BOOK' })
    expect(p.continuation_key).toBe('ck-current-page-2')
    expect(seen.map((s) => s.url)).toEqual([
      `${EB_API}/accounts/${uid}/balances`,
      `${EB_API}/accounts/${uid}/transactions?strategy=longest&continuation_key=ck-current-page-2`,
      `${EB_API}/accounts/${uid}/transactions?date_from=2026-07-25&transaction_status=BOOK`,
    ])
    expect(seen[0]!.headers).toMatchObject({ 'psu-ip-address': '198.51.100.7', 'psu-user-agent': 'Mozilla/5.0 (iPhone)' })
    expect(seen[1]!.headers['psu-ip-address']).toBe('198.51.100.7')
    expect(seen[1]!.headers['psu-user-agent']).toBeUndefined()
    expect(Object.keys(seen[2]!.headers).filter((h) => h.startsWith('psu-'))).toEqual([])
    await expect(client.balances('../sessions')).rejects.toMatchObject({ code: 'eb_account_uid_invalid' })
    expect(seen).toHaveLength(3)
  })

  test('errors keep the API\'s code and get the kind that decides the run', async () => {
    const cases: [number, unknown, string, string][] = [
      [401, fixture('error-expired-session.json'), 'EXPIRED_SESSION', 'session'],
      [429, fixture('error-rate-limit.json'), 'ASPSP_RATE_LIMIT_EXCEEDED', 'rate_limit'],
      [429, null, 'eb_http_429', 'rate_limit'],
      [400, { error: 'REVOKED_SESSION' }, 'REVOKED_SESSION', 'session'],
      [502, { error: 'ASPSP_ERROR' }, 'ASPSP_ERROR', 'bank'],
      [500, null, 'eb_http_500', 'bank'],
      [422, { error: 'WRONG_REQUEST_PARAMETERS', message: 'date_from too old' }, 'WRONG_REQUEST_PARAMETERS', 'other'],
      [403, { error: 'not a code; with text' }, 'eb_http_403', 'other'],
    ]
    for (const [status, body, code, kind] of cases) expect(ebErrorOf(status, body)).toMatchObject({ code, kind, httpStatus: status })
    const { client } = recorder(() => new Response(JSON.stringify(fixture('error-expired-session.json')), { status: 401 }))
    await expect(client.transactions('uid-1', { strategy: 'longest' })).rejects.toMatchObject({ code: 'EXPIRED_SESSION', kind: 'session' })
    const down = ebClient({ fetch: async () => { throw new TypeError('network') }, jwt: async () => 'x' })
    await expect(down.aspsps('IE')).rejects.toMatchObject({ code: 'eb_unreachable', kind: 'bank' })
  })
})

/** What the payee resolver gets for an account identifier: 16 hex characters of its SHA-256. */
const sha16 = (id: string) => createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 16)

describe('rows', () => {
  const HASH = 'bW9jay1jdXJyZW50LWFjY291bnQ='
  test('amounts are signed whole cents, never through a float', () => {
    expect(['12.30', '2500.00', '0.1', '5', '-7.25', '19.990', '1234567890.12'].map(toCents)).toEqual([1230, 250000, 10, 500, -725, 1999, 123456789012])
    expect(['0.005', '1,20', '', 'abc', null].map(toCents)).toEqual([null, null, null, null, null])
  })

  test('the three pages of the current account: booked with references, pending without, the cancelled row skipped', () => {
    const noref: NoRefCounts = {}
    const rows = ['transactions-current-1.json', 'transactions-current-2.json', 'transactions-current-3.json']
      .flatMap((f) => page(f).transactions.map((tx) => normaliseTransaction(tx, HASH, noref, '2026-10-22')))
    expect(rows.map((r) => r && [r.status, r.date, r.amount, r.payee_raw, r.bank_reference ?? null])).toEqual([
      ['pending', '2026-10-21', -450, 'CAFE LUNA', null],
      ['pending', '2026-10-20', -3000, 'LONDON BOOKSHOP', null],
      ['booked', '2026-10-20', -2310, 'GROCER ONE DUBLIN', `eb:${HASH}:rv-ent-1001`],
      ['booked', '2026-10-17', 250000, 'EXAMPLE EMPLOYER LTD', `eb:${HASH}:rv-ent-1002`],
      ['booked', '2026-10-15', -1200, 'STREAMFLIX', `eb:${HASH}:rv-ent-1003`],
      // page 2 lists the same row with another transaction_id: the same reference
      ['booked', '2026-10-15', -1200, 'STREAMFLIX', `eb:${HASH}:rv-ent-1003`],
      ['booked', '2026-10-01', -85000, 'EXAMPLE LETTINGS', `eb:${HASH}:rv-ent-1004`],
      // no entry_reference: date, amount and the count across pages
      ['booked', '2026-09-30', -200, 'ATM FEE', `eb:${HASH}:2026-09-30:-200:1`],
      ['booked', '2026-09-30', -200, 'ATM FEE', `eb:${HASH}:2026-09-30:-200:2`],
      ['booked', '2026-06-15', 10000, 'A FRIEND', `eb:${HASH}:rv-ent-0901`],
      null,
    ])
    expect(noref).toEqual({ '2026-09-30:-200': 2 })
    // the two rows that name the other side's account carry its key, and only its key
    expect(rows.map((r) => r?.counterparty_key ?? null)).toEqual([
      null, null, null, sha16('IE00MOCK99000000000099'), null, null, sha16('IE00MOCK99000000000098'), null, null, null, null,
    ])
    expect(JSON.stringify(rows)).not.toMatch(/IE00MOCK9900000000009[89]/)
    const [cafe, bookshop, grocer, salary] = rows
    expect(cafe).toMatchObject({ transaction_date: '2026-10-21', memo: 'CAFE LUNA DUBLIN', currency: 'EUR' })
    expect(bookshop).toMatchObject({ original_currency: 'GBP', transaction_date: '2026-10-20' })
    expect(grocer).toMatchObject({ transaction_date: '2026-10-19', value_date: '2026-10-20', entry_reference: 'rv-ent-1001' })
    expect(grocer!.raw.transaction_id).toBe('rv-tx-a-1001')
    // the card payment names its merchant's category code; no other row of the pages does
    expect(rows.map((r) => r?.merchant_category_code ?? null)).toEqual([null, null, '5411', null, null, null, null, null, null, null, null])
    expect(salary).toMatchObject({ memo: 'SALARY OCT' })
    expect(salary!.transaction_date).toBeUndefined()
  })

  test('a pending row without any date takes the fetch\'s date; a payee falls back to the remittance text', () => {
    const tx = { transaction_amount: { currency: 'eur', amount: '9.99' }, credit_debit_indicator: 'DBIT', status: 'PDNG',
      remittance_information: ['  ONLINE   SHOP  '] } as Transaction
    expect(normaliseTransaction(tx, 'h', {}, '2026-10-22')).toMatchObject({
      date: '2026-10-22', transaction_date: '2026-10-22', amount: -999, currency: 'EUR', payee_raw: 'ONLINE SHOP' })
    expect(normaliseTransaction({ ...tx, status: 'RJCT' }, 'h', {}, '2026-10-22')).toBe(null)
    expect(normaliseTransaction({ ...tx, transaction_amount: { currency: 'EUR', amount: '1.234' } }, 'h', {}, '2026-10-22')).toBe(null)
  })

  test('a row of amount 0 (a card check) is skipped, booked or pending, and takes no occurrence number', () => {
    const noref: NoRefCounts = {}
    const check = { transaction_amount: { currency: 'EUR', amount: '0.00' }, credit_debit_indicator: 'DBIT', status: 'BOOK',
      booking_date: '2026-10-20', creditor: { name: 'CARD CHECK' } } as Transaction
    const paid = { ...check, transaction_amount: { currency: 'EUR', amount: '4.50' }, creditor: { name: 'CAFE LUNA' } } as Transaction
    expect([check, { ...check, transaction_amount: { currency: 'EUR', amount: '-0' } }, { ...check, status: 'PDNG' },
            { ...check, credit_debit_indicator: 'CRDT' }].map((tx) => normaliseTransaction(tx, 'h', noref, '2026-10-22')))
      .toEqual([null, null, null, null])
    expect(noref).toEqual({})
    // a paid row the same day keeps the first number
    expect(normaliseTransaction(paid, 'h', noref, '2026-10-22')).toMatchObject({ amount: -450, bank_reference: 'eb:h:2026-10-20:-450:1' })
  })

  test('balances: CLBD, then ITBD, then CLAV; IBANs masked', () => {
    expect(pickBalance(fixture<{ balances: Balance[] }>('balances.json').balances)).toEqual({ amount: 304590, type: 'CLBD', date: '2026-10-21' })
    expect(pickBalance(fixture<{ balances: Balance[] }>('balances-joint.json').balances)).toEqual({ amount: 120950, type: 'CLAV', date: '2026-10-21' })
    expect(pickBalance([{ balance_type: 'XPCD', balance_amount: { currency: 'EUR', amount: '-12.00' } }])).toEqual({ amount: -1200, type: 'XPCD', date: null })
    expect(pickBalance([])).toBe(null)
    expect([maskIban('IE00MOCK99000000000001'), maskIban('ie00 mock 9900 0000 0000 02'), maskIban('123'), maskIban(null)])
      .toEqual(['IE00…0001', 'IE00…0002', null, null])
  })
})

describe('the counterparty key (bank-sync.md §5 "Payee identity")', () => {
  const out = (extra: Partial<Transaction>) => ({
    entry_reference: 'cp-1', transaction_amount: { currency: 'EUR', amount: '40.00' }, credit_debit_indicator: 'DBIT',
    status: 'BOOK', booking_date: '2026-10-20', creditor: { name: 'QUENTIN ARBLE' }, remittance_information: ['To QUENTIN ARBLE 4821733'],
    ...extra,
  }) as Transaction

  test('SHA-256 as node:crypto computes it, for every block boundary and for text beyond ASCII', () => {
    for (let len = 0; len < 200; len++) {
      const text = randomBytes(len).toString('latin1') + (len % 9 === 0 ? 'é€😀' : '')
      expect(sha256Hex(text)).toBe(createHash('sha256').update(text, 'utf8').digest('hex'))
    }
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })

  test('the other side\'s account: the creditor\'s for money out, the debtor\'s for money in; spaces and case do not matter', () => {
    const key = sha16('IE00MOCK99000000000077')
    expect(normaliseTransaction(out({ creditor_account: { iban: 'IE00MOCK99000000000077' } }), 'h', {}, '2026-10-22'))
      .toMatchObject({ counterparty_key: key, payee_raw: 'QUENTIN ARBLE' })
    // a later transfer to the same person, another number in the text: the same key
    expect(normaliseTransaction(out({ entry_reference: 'cp-2', remittance_information: ['To QUENTIN ARBLE 9902118'],
                                      creditor_account: { iban: 'ie00 mock 9900 0000 0000 77' } }), 'h', {}, '2026-10-22')!.counterparty_key)
      .toBe(key)
    const back = { ...out({}), credit_debit_indicator: 'CRDT', creditor: null, debtor: { name: 'QUENTIN ARBLE' },
                   debtor_account: { iban: 'IE00MOCK99000000000077' } } as Transaction
    expect(normaliseTransaction(back, 'h', {}, '2026-10-22')).toMatchObject({ amount: 4000, counterparty_key: key })
    // an identifier that is not an IBAN
    expect(counterpartyKey(out({ creditor_account: { other: { identification: 'bkie 9000 1712 3456', scheme_name: 'BBAN' } } }), -4000))
      .toBe(sha16('BKIE900017123456'))
  })

  test('none without the counterparty\'s account; the person\'s own side never counts', () => {
    expect(normaliseTransaction(out({}), 'h', {}, '2026-10-22')).not.toHaveProperty('counterparty_key')
    // money out naming only the debtor's account (the person's own) has no counterparty key
    expect(counterpartyKey(out({ debtor_account: { iban: 'IE00MOCK99000000000001' } }), -4000)).toBeUndefined()
    expect(counterpartyKey(out({ creditor_account: { iban: '  ' } }), -4000)).toBeUndefined()
    expect(counterpartyKey(out({ creditor_account: {} }), -4000)).toBeUndefined()
  })

  test('the raw row keeps both sides\' accounts masked; the bank\'s object is not changed', () => {
    const tx = out({ creditor_account: { iban: 'IE00MOCK99000000000077' }, debtor_account: { iban: 'IE00MOCK99000000000001' } })
    const row = normaliseTransaction(tx, 'h', {}, '2026-10-22')!
    expect(row.raw.creditor_account).toEqual({ iban: 'IE00…0077' })
    expect(row.raw.debtor_account).toEqual({ iban: 'IE00…0001' })
    expect(row.raw.transaction_amount).toEqual(tx.transaction_amount)
    expect(JSON.stringify(row)).not.toMatch(/IE00MOCK990000000000(77|01)/)
    expect(tx.creditor_account).toEqual({ iban: 'IE00MOCK99000000000077' })
    expect(maskAccounts(out({ creditor_account: { other: { identification: 'BKIE900017123456', scheme_name: 'BBAN' } } })).creditor_account)
      .toEqual({ other: { identification: '…3456', scheme_name: 'BBAN' } })
  })
})

describe('the merchant category code (bank-sync.md §6 "Categories from history")', () => {
  const card = (extra: Partial<Transaction>) => ({
    entry_reference: 'mcc-1', transaction_amount: { currency: 'EUR', amount: '18.50' }, credit_debit_indicator: 'DBIT',
    status: 'BOOK', booking_date: '2026-10-20', creditor: { name: 'NOODLE BAR' }, ...extra,
  }) as Transaction

  test('four digits travel on the normalised row, booked or pending, and stay in raw', () => {
    expect(normaliseTransaction(card({ merchant_category_code: '5812' }), 'h', {}, '2026-10-22'))
      .toMatchObject({ merchant_category_code: '5812', raw: { merchant_category_code: '5812' } })
    expect(normaliseTransaction(card({ status: 'PDNG', merchant_category_code: ' 5814 ' }), 'h', {}, '2026-10-22'))
      .toMatchObject({ status: 'pending', merchant_category_code: '5814' })
  })

  test('none when the bank sends none, or something that is not four digits', () => {
    expect(normaliseTransaction(card({}), 'h', {}, '2026-10-22')).not.toHaveProperty('merchant_category_code')
    for (const v of ['58', '58120', 'abcd', '', null, 5.5, -1, {}]) {
      expect(normaliseTransaction(card({ merchant_category_code: v as string }), 'h', {}, '2026-10-22'))
        .not.toHaveProperty('merchant_category_code')
    }
    expect([merchantCategoryCode(5411), merchantCategoryCode(742), merchantCategoryCode('0742'), merchantCategoryCode(54111)])
      .toEqual(['5411', '0742', '0742', undefined])
  })
})

describe('DELETE /sessions/{id} (M3c)', () => {
  test('carries the JWT, takes any 2xx, and reports a session the bank already ended as a session error', async () => {
    const id = '5e55a0e0-0000-4000-8000-000000000003'
    const { seen, client } = recorder(() => ok(fixture('session-deleted.json')))
    await client.deleteSession(id)
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([`DELETE ${EB_API}/sessions/${id}`])
    expect(seen[0]!.headers).toMatchObject({ authorization: 'Bearer test.jwt.token' })
    expect(seen[0]!.body).toBeUndefined()
    await recorder(() => new Response(null, { status: 204 })).client.deleteSession(id)
    const gone = await recorder(() => new Response(JSON.stringify(fixture('error-session-does-not-exist.json')), { status: 404 }))
      .client.deleteSession(id).catch((e: unknown) => e)
    expect(gone).toMatchObject({ code: 'SESSION_DOES_NOT_EXIST', kind: 'session', httpStatus: 404 })
    await expect(client.deleteSession('../aspsps')).rejects.toMatchObject({ code: 'eb_session_id_invalid' })
  })
})
