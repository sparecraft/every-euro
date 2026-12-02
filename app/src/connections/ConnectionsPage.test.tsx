// The connections page against a mocked client: the owner's connections with status and days
// of consent left, the latest pull's progress, "Connect bank" through eb-auth-start to the bank's
// page, "Sync now" through eb-sync-now (not while a pull runs or before a connection exists, and
// not within 10 minutes of the last one), Realtime on each connection's runs, the Link button for a
// bank account without an account (once the pull has finished), importing a linked account's
// waiting rows, and the duplicate check of each budget the linked accounts belong to. M3c: status
// chips and the access colours, the last sync, each feed's link and last booked date, "Renew
// access" and "Reconnect", the card's alerts (a history gap dismissed), "Add connection", "Disconnect"
// through eb-disconnect, and feeds shared from someone else's connection.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test, vi } from 'vitest'
import type { BankAccount, Connection, FeedHealth, SyncRun } from '../api/connections'
import { mockDb } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { ConnectionsPage, consentTone } from './ConnectionsPage'

const NOW = Date.parse('2026-10-22T05:00:00Z')
const APP = '0a0a0a0a-1111-4222-8333-444444444444'
const conn = (patch: Partial<Connection>): Connection => ({
  id: 'c1', aspsp_name: 'Mock ASPSP', aspsp_country: 'IE', eb_application_id: APP, key_secret_name: 'EB_PRIVATE_KEY_1_B64',
  status: 'active', valid_until: '2027-04-20T04:00:00+00:00',
  last_success_at: '2026-10-22T05:01:00+00:00', last_error_code: null, created_at: '2026-10-21T20:00:00+00:00', ...patch,
})
const bankAccount = (patch: Partial<BankAccount>): BankAccount => ({
  id: 'ba1', connection_id: 'c1', name: 'Current Account', iban_masked: 'IE00…0001', currency: 'EUR', account_id: null,
  balance_amount: 304590, balance_type: 'CLBD', balance_date: '2026-10-21', accounts: null, ...patch,
})
const run = (patch: Partial<SyncRun>): SyncRun => ({
  id: 'r1', job: 'eb-initial', connection_id: 'c1', status: 'running', started_at: '2026-10-22T05:00:00+00:00', finished_at: null,
  error_code: null, rows_new: 0, rows_updated: 0, rows_pending: 0, rows_held: 7, hop: 1, ...patch,
})

function setup(functions: Parameters<typeof mockDb>[2] = {}, runs: SyncRun[] = [run({})]) {
  const m = mockDb({}, {
    bank_connections: { data: [conn({}), conn({ id: 'c2', aspsp_name: 'Mock Savings Bank', status: 'pending', valid_until: null, last_success_at: null })] },
    bank_accounts: { data: [bankAccount({}), bankAccount({ id: 'ba2', name: 'Joint Account (A & B)', iban_masked: 'IE00…0002', account_id: 'acc-j',
                                                          balance_amount: 120950, accounts: { name: 'Joint', budget_id: 'bH' } })] },
    sync_runs: { data: runs },
  }, {
    'eb-auth-start': { data: { url: 'https://mock-aspsp.example/consent?authorization=1', valid_until: '2027-04-20T05:00:00.000Z' } },
    ...functions,
  })
  const openUrl = vi.fn()
  renderWithDb(<ConnectionsPage now={() => NOW} openUrl={openUrl} />, m)
  return { m, openUrl, user: userEvent.setup() }
}

describe('ConnectionsPage', () => {
  test('each connection with its status, consent left, accounts and the latest pull', async () => {
    const { m } = setup()
    const card = (await screen.findByRole('heading', { name: 'Mock ASPSP' })).closest('section')!
    expect(within(card).getByText('Access until 20 Apr 2027 · 179 days left').getAttribute('data-tone')).toBe('ok')
    expect(within(card).getByText('Connected').getAttribute('data-tone')).toBe('ok')
    expect(within(card).getByText('Last synced 22 Oct, 06:01')).toBeTruthy()
    expect(within(card).getByText('Fetching history (part 2) · 7 held')).toBeTruthy()
    expect(within(card).getByText('Current Account')).toBeTruthy()
    expect(within(card).getByText('IE00…0002 · EUR · linked to Joint')).toBeTruthy()
    expect(within(card).getByText('€3,045.90')).toBeTruthy()
    expect(within(card).getAllByRole('button', { name: /^Link / }).map((b) => b.getAttribute('aria-label'))).toEqual(['Link Current Account'])
    // not while the pull runs: the opening balance it offers needs every fetched row
    expect((within(card).getByRole('button', { name: 'Link Current Account' }) as HTMLButtonElement).disabled).toBe(true)
    expect(within(card).getByText('Link it once the fetch has finished.')).toBeTruthy()
    const pending = screen.getByRole('heading', { name: 'Mock Savings Bank' }).closest('section')!
    expect(within(pending).getByText('Not connected yet')).toBeTruthy()
    expect(within(pending).getByRole('button', { name: 'Connect bank' })).toBeTruthy()
    for (const b of screen.getAllByRole('button', { name: 'Sync now' })) expect((b as HTMLButtonElement).disabled).toBe(true)
    // the runs query asks only for bank runs, newest first
    expect(m.callsTo('sync_runs')).toHaveLength(1)
  })

  test('"Renew access" asks eb-auth-start for the bank page and goes there', async () => {
    const { m, openUrl, user } = setup()
    const card = (await screen.findByRole('heading', { name: 'Mock ASPSP' })).closest('section')!
    await user.click(within(card).getByRole('button', { name: 'Renew access' }))
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith('https://mock-aspsp.example/consent?authorization=1'))
    expect(m.callsTo('eb-auth-start', 'invoke').map((c) => c.args)).toEqual([{ connection_id: 'c1' }])
  })

  test('a refused start is explained', async () => {
    const { openUrl, user } = setup({
      'eb-auth-start': { error: { message: 'Edge Function returned a non-2xx status code', context: new Response(JSON.stringify({ error: 'not_found' }), { status: 404 }) } },
    })
    await user.click(await screen.findByRole('button', { name: 'Connect bank' }))
    expect(await screen.findByText('That bank connection is not one of yours.')).toBeTruthy()
    expect(openUrl).not.toHaveBeenCalled()
  })

  test('Realtime on each connection\'s runs refreshes the progress', async () => {
    const { m } = setup()
    await screen.findByRole('heading', { name: 'Mock ASPSP' })
    await waitFor(() => expect(m.channels.at(-1)?.handlers.map((h) => [h.table, h.filter])).toEqual([
      ['sync_runs', 'connection_id=eq.c1'], ['sync_runs', 'connection_id=eq.c2'],
    ]))
    m.tables.sync_runs = { data: [run({ status: 'ok', hop: 1, rows_held: 12, finished_at: '2026-10-22T05:03:00+00:00' })] }
    m.channels.at(-1)!.handlers[0]!.fire()
    expect(await screen.findByText('Fetched history · 12 held', {}, { timeout: 3000 })).toBeTruthy()
  })

  test('Link opens the mapping sheet for that bank account', async () => {
    const { m, user } = setup({}, [run({ status: 'ok', finished_at: '2026-10-22T05:03:00+00:00' })])
    m.rpc.bank_account_summary = { data: { bank_account_id: 'ba1', name: 'Current Account', currency: 'EUR', held_rows: 9, booked_rows: 7,
      earliest: '2026-06-15', latest: '2026-10-21', balance_amount: 304590, balance_type: 'CLBD', balance_date: '2026-10-21',
      opening_balance: 133500, opened_on: '2026-06-15' } }
    m.tables.budgets = { data: [{ id: 'bW', name: 'Alice', currency: 'EUR', is_staging: false }] }
    m.rpc.account_balances = { data: [] }
    await user.click(await screen.findByRole('button', { name: 'Link Current Account' }))
    expect(await screen.findByRole('dialog', { name: 'Link Current Account' })).toBeTruthy()
  })

  test('a linked account\'s waiting rows can be imported from here', async () => {
    const summary = { bank_account_id: 'ba2', name: 'Joint Account (A & B)', currency: 'EUR', held_rows: 3, booked_rows: 3,
      earliest: '2026-10-01', latest: '2026-10-03', balance_amount: 120950, balance_type: 'CLAV', balance_date: '2026-10-21',
      opening_balance: null, opened_on: '2026-10-01' }
    const { m, user } = setup({}, [run({ status: 'ok', rows_held: 3, finished_at: '2026-10-22T05:03:00+00:00' })])
    m.rpc.bank_account_summary = (args) => args.p_bank_account === 'ba2' ? { data: summary } : { data: null }
    m.rpc.apply_held_rows = { data: { accounts: [{ bank_account_id: 'ba2', applied: 3, remaining: 0, new: 3 }], remaining: 0 } }
    const card = (await screen.findByRole('heading', { name: 'Mock ASPSP' })).closest('section')!
    expect(await within(card).findByText('3 rows wait to be imported')).toBeTruthy()
    m.rpc.bank_account_summary = { data: { ...summary, held_rows: 0 } }
    await user.click(within(card).getByRole('button', { name: 'Import waiting rows of Joint Account (A & B)' }))
    expect(await within(card).findByText('3 rows imported.')).toBeTruthy()
    expect(m.callsTo('apply_held_rows').map((c) => c.args)).toEqual([{ p_connection: 'c1' }])
    expect(within(card).queryByRole('button', { name: /Import waiting rows/ })).toBe(null)
  })

  test('Sync now asks eb-sync-now, and the run it started shows as it goes', async () => {
    const done = run({ status: 'ok', job: 'eb-sync', hop: 0, rows_held: 0, rows_new: 3, finished_at: '2026-10-22T05:01:00+00:00' })
    const { m, user } = setup({ 'eb-sync-now': { data: { run_id: 'r2' } } }, [done])
    const card = (await screen.findByRole('heading', { name: 'Mock ASPSP' })).closest('section')!
    expect(within(card).getByText('Fetched transactions · 3 new')).toBeTruthy()
    const button = within(card).getByRole('button', { name: 'Sync now' }) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    // the other connection has no session yet
    const pending = screen.getByRole('heading', { name: 'Mock Savings Bank' }).closest('section')!
    expect((within(pending).getByRole('button', { name: 'Sync now' }) as HTMLButtonElement).disabled).toBe(true)
    m.tables.sync_runs = { data: [run({ id: 'r2', job: 'eb-sync-now', hop: 0, rows_held: 0, started_at: '2026-10-22T04:59:30+00:00' }), done] }
    await user.click(button)
    await waitFor(() => expect(m.callsTo('eb-sync-now', 'invoke').map((c) => c.args)).toEqual([{ connection_id: 'c1' }]))
    expect(await within(card).findByText('Fetching transactions')).toBeTruthy()
    expect((within(card).getByRole('button', { name: 'Sync now' }) as HTMLButtonElement).disabled).toBe(true)
  })

  test('Sync now waits out the 10 minutes after the last one, and a refusal says how long', async () => {
    const recent = run({ id: 'r3', job: 'eb-sync-now', status: 'ok', hop: 0, rows_held: 0, started_at: '2026-10-22T04:56:00+00:00',
                         finished_at: '2026-10-22T04:56:30+00:00' })
    const { m, user } = setup({}, [recent])
    const card = (await screen.findByRole('heading', { name: 'Mock ASPSP' })).closest('section')!
    expect((within(card).getByRole('button', { name: 'Sync now' }) as HTMLButtonElement).disabled).toBe(true)
    expect(within(card).getByText('Sync now again in 6 min')).toBeTruthy()

    // the server's own count wins when the page has not seen the run
    m.tables.sync_runs = { data: [run({ status: 'ok', job: 'eb-sync', finished_at: '2026-10-22T04:00:00+00:00', started_at: '2026-10-22T04:00:00+00:00' })] }
    m.functions['eb-sync-now'] = { error: { message: 'Edge Function returned a non-2xx status code',
      context: new Response(JSON.stringify({ error: 'cooldown', retry_after: 290 }), { status: 429 }) } }
    m.channels.at(-1)!.handlers[0]!.fire()
    const button = await within(card).findByRole('button', { name: 'Sync now' })
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false), { timeout: 3000 })
    await user.click(button)
    expect(await screen.findByText('Sync now works once every 10 minutes; try again in 5 min.')).toBeTruthy()
  })

  test('the duplicate check of each budget a linked account belongs to', async () => {
    const { m } = setup({}, [run({ status: 'ok', finished_at: '2026-10-22T05:03:00+00:00' })])
    m.rpc.sync_health = (args) => ({ data: { budget_id: args.p_budget, budget_name: 'Household', duplicate_count: 0, two_bank_id_count: 0,
                                             duplicates: [], two_bank_ids: [] } })
    expect(await screen.findByText('Household: 0 duplicates')).toBeTruthy()
    expect(m.callsTo('sync_health').map((c) => c.args)).toEqual([{ p_budget: 'bH' }])
  })

  test('an import that cannot finish says why and leaves the rest waiting', async () => {
    const { m, user } = setup({}, [run({ status: 'ok', finished_at: '2026-10-22T05:03:00+00:00' })])
    m.rpc.bank_account_summary = (args) => args.p_bank_account === 'ba2'
      ? { data: { bank_account_id: 'ba2', held_rows: 1, booked_rows: 1, currency: 'EUR' } } : { data: null }
    m.rpc.apply_held_rows = { data: { accounts: [{ bank_account_id: 'ba2', applied: 0, error: 'no USD rate on or before 2026-01-05' }], remaining: 1 } }
    await user.click(await screen.findByRole('button', { name: 'Import waiting rows of Joint Account (A & B)' }))
    expect(await screen.findByText('0 imported; the rest wait: no USD rate on or before 2026-01-05')).toBeTruthy()
  })
})

const DAY = 86_400_000
const at = (ms: number) => new Date(ms).toISOString()
const feed = (patch: Partial<FeedHealth>): FeedHealth => ({
  bank_account_id: 'ba1', connection_id: 'c1', owner_user_id: 'u-w', owner_name: 'Alice', aspsp_name: 'Mock ASPSP', status: 'active',
  valid_until: '2027-04-20T04:00:00+00:00', days_to_expiry: 179, last_success_at: '2026-10-22T05:01:00+00:00', last_error_code: null,
  feed_name: 'Current Account', iban_masked: 'IE00…0001', currency: 'EUR', last_booked_date: '2026-10-20', balance_amount: 304590,
  balance_type: 'CLBD', balance_date: '2026-10-21', account_id: null, account_name: null, budget_id: null, budget_name: null,
  waiting_rows: 0, open_alerts: 0, ...patch,
})
const cardOf = async (name: string) => (await screen.findByRole('heading', { name })).closest('section')!

function setupCards(connections: Connection[], extra: { feeds?: FeedHealth[]; alerts?: unknown[]; accounts?: BankAccount[] } = {},
                    functions: Parameters<typeof mockDb>[2] = {}) {
  const m = mockDb({ v_connection_health: { data: extra.feeds ?? [] } }, {
    bank_connections: { data: connections },
    bank_accounts: { data: extra.accounts ?? [] },
    sync_runs: { data: [] },
    alerts: { data: extra.alerts ?? [] },
  }, {
    'eb-auth-start': { data: { url: 'https://mock-aspsp.example/consent?authorization=2', valid_until: '2027-04-20T05:00:00.000Z' } },
    ...functions,
  })
  const openUrl = vi.fn()
  renderWithDb(<ConnectionsPage now={() => NOW} openUrl={openUrl} />, m)
  return { m, openUrl, user: userEvent.setup() }
}

describe('connection cards (M3c)', () => {
  test('the access colours: green, amber from 14 days before the end, red once it has ended', () => {
    expect(consentTone('active', 15)).toBe('ok')
    expect(consentTone('active', 14)).toBe('soon')
    expect(consentTone('expiring', 0)).toBe('soon')
    expect(consentTone('active', -1)).toBe('ended')
    expect(consentTone('needs_reconsent', 30)).toBe('ended')
    expect(consentTone('pending', null)).toBe('none')
    expect(consentTone('revoked', 0)).toBe('none')
  })

  test('a chip per status, the days left in colour, and the right first button', async () => {
    setupCards([
      conn({ id: 'c3', aspsp_name: 'AIB', status: 'expiring', valid_until: at(NOW + 10 * DAY + 3_600_000) }),
      conn({ id: 'c4', aspsp_name: 'PTSB', status: 'needs_reconsent', valid_until: '2026-10-20T04:00:00+00:00' }),
      conn({ id: 'c5', aspsp_name: 'Bank of Ireland', status: 'error', last_error_code: 'unexpected' }),
      conn({ id: 'c6', aspsp_name: 'Revolut', aspsp_country: 'LT', status: 'revoked', valid_until: '2026-10-21T09:00:00+00:00' }),
    ])
    const aib = await cardOf('AIB')
    expect(within(aib).getByText('Access ends soon').getAttribute('data-tone')).toBe('soon')
    expect(within(aib).getByText('Access until 1 Nov 2026 · 10 days left').getAttribute('data-tone')).toBe('soon')
    expect(within(aib).getByRole('button', { name: 'Renew access' }).className).toMatch(/bg-accent /)  // primary when it matters
    expect((within(aib).getByRole('button', { name: 'Sync now' }) as HTMLButtonElement).disabled).toBe(false)

    const ptsb = await cardOf('PTSB')
    expect(within(ptsb).getByText('Needs renewing').getAttribute('data-tone')).toBe('ended')
    expect(within(ptsb).getByText('Access ended 20 Oct 2026').getAttribute('data-tone')).toBe('ended')
    expect((within(ptsb).getByRole('button', { name: 'Sync now' }) as HTMLButtonElement).disabled).toBe(true)
    expect(within(ptsb).getByRole('button', { name: 'Renew access' })).toBeTruthy()

    const boi = await cardOf('Bank of Ireland')
    expect(within(boi).getByText('Failed').getAttribute('data-tone')).toBe('ended')
    expect(within(boi).getByRole('button', { name: 'Renew access' })).toBeTruthy()

    const revolut = await cardOf('Revolut')
    expect(within(revolut).getByText('Disconnected').getAttribute('data-tone')).toBe('none')
    expect(within(revolut).getByText('Disconnected · access ended 21 Oct 2026')).toBeTruthy()
    expect(within(revolut).getByRole('button', { name: 'Reconnect' })).toBeTruthy()
    expect(within(revolut).queryByRole('button', { name: 'Disconnect' })).toBe(null)
  })

  test('"Renew access" on a connection that needs renewing goes through eb-auth-start, the same path as connecting', async () => {
    const { m, openUrl, user } = setupCards([conn({ id: 'c4', aspsp_name: 'PTSB', status: 'needs_reconsent', valid_until: '2026-10-20T04:00:00+00:00' })])
    await user.click(within(await cardOf('PTSB')).getByRole('button', { name: 'Renew access' }))
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith('https://mock-aspsp.example/consent?authorization=2'))
    expect(m.callsTo('eb-auth-start', 'invoke').map((c) => c.args)).toEqual([{ connection_id: 'c4' }])
  })

  test('each feed: linked or not, its budget, the last booked date', async () => {
    setupCards([conn({})], {
      accounts: [bankAccount({ last_booked_date: '2026-10-20' }),
                 bankAccount({ id: 'ba2', name: 'Joint Account (A & B)', account_id: 'acc-j', accounts: { name: 'Joint', budget_id: 'bH' } })],
      feeds: [feed({}), feed({ bank_account_id: 'ba2', feed_name: 'Joint Account (A & B)', account_id: 'acc-j', account_name: 'Joint',
                               budget_id: 'bH', budget_name: 'Household', last_booked_date: '2026-10-10' })],
    })
    const card = await cardOf('Mock ASPSP')
    expect(within(card).getByText('Not linked yet · last booked 20 Oct')).toBeTruthy()
    expect(within(card).getByText('in Household · last booked 10 Oct')).toBeTruthy()
  })

  test('the connection\'s alerts on its card; a history gap is dismissed there', async () => {
    const gap = { id: 'al1', kind: 'history_gap', dedupe_key: 'history_gap:c1', created_at: '2026-10-22T05:00:00Z',
      message: 'Mock ASPSP: the bank no longer gives the rows from 1 Jul 2026 to 24 Jul 2026, because the consent had lapsed for more than 89 days. Import that period from the bank\'s CSV export into each linked account.' }
    const { m, user } = setupCards([conn({})], { alerts: [
      gap,
      { id: 'al2', kind: 'unmapped_bank_account', dedupe_key: 'unmapped:ba1', created_at: '2026-10-22T05:00:00Z', message: 'Link the bank account Current Account…' },
      { id: 'al3', kind: 'needs_reconsent', dedupe_key: 'reconsent:c9', created_at: '2026-10-22T05:00:00Z', message: 'Another connection' },
    ] })
    const card = await cardOf('Mock ASPSP')
    const list = within(card).getByRole('list', { name: 'Alerts for Mock ASPSP' })
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual([expect.stringMatching(/^Mock ASPSP: the bank no longer gives/)])
    m.tables.alerts = { data: [] }
    await user.click(within(card).getByRole('button', { name: 'Dismiss the history gap' }))
    await waitFor(() => expect(m.callsTo('alerts', 'update').map((c) => c.args)).toEqual([{ values: { resolved_at: expect.any(String) }, id: 'al1' }]))
    await waitFor(() => expect(within(card).queryByRole('list', { name: 'Alerts for Mock ASPSP' })).toBe(null))
  })

  test('Add connection: a bank, the application id (checked), a key; saved for the signed-in person', async () => {
    const { m, user } = setupCards([conn({})])
    m.tables['insert:bank_connections'] = { data: [{ id: 'c9' }] }
    await user.click(await screen.findByRole('button', { name: 'Add connection' }))
    const bank = screen.getByRole('combobox', { name: 'Bank' }) as HTMLSelectElement
    expect([...bank.options].map((o) => o.textContent)).toEqual([
      'AIB · 180 days', 'Bank of Ireland · 180 days', 'PTSB · 90 days', 'Revolut (LT) · 180 days', 'Another bank…',
    ])
    // another bank under the same application starts from the existing connection's id and key
    const appId = screen.getByRole('textbox', { name: 'Enable Banking application id' }) as HTMLInputElement
    expect(appId.value).toBe(APP)
    const key = screen.getByRole('combobox', { name: 'Private key' }) as HTMLSelectElement
    // before household slots (my_profile() has no slot): all four names
    expect([...key.options].map((o) => o.value)).toEqual(['EB_PRIVATE_KEY_1_B64', 'EB_PRIVATE_KEY_2_B64', 'EB_PRIVATE_KEY_3_B64', 'EB_PRIVATE_KEY_4_B64'])
    expect(key.value).toBe('EB_PRIVATE_KEY_1_B64')

    await user.selectOptions(bank, 'Revolut')
    await user.clear(appId)
    await user.type(appId, 'not-an-id')
    await user.click(screen.getByRole('button', { name: 'Add' }))
    expect(await screen.findByText(/The application id is the UUID/)).toBeTruthy()
    expect(m.callsTo('bank_connections', 'insert')).toEqual([])

    await user.clear(appId)
    await user.type(appId, '0A0A0A0A-1111-4222-8333-0000000000B2')
    await user.selectOptions(key, 'EB_PRIVATE_KEY_2_B64')
    await user.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(m.callsTo('bank_connections', 'insert').map((c) => c.args.values)).toEqual([{
      aspsp_name: 'Revolut', aspsp_country: 'LT', eb_application_id: '0a0a0a0a-1111-4222-8333-0000000000b2',
      key_secret_name: 'EB_PRIVATE_KEY_2_B64',
    }]))
    expect(await screen.findByText('Revolut added. Tap Connect bank on its card to sign in at the bank.')).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: 'Bank' })).toBe(null)
  })

  test('Add connection: a member with a household slot gets their own slot\'s key, chosen for them', async () => {
    const { m, user } = setupCards([])
    m.rpc.my_profile = { data: [{ display_name: 'Carol', member_slot: 3 }] }
    m.tables['insert:bank_connections'] = { data: [{ id: 'c9' }] }
    await user.click(await screen.findByRole('button', { name: 'Add connection' }))
    const key = screen.getByRole('combobox', { name: 'Private key' }) as HTMLSelectElement
    await waitFor(() => expect([...key.options].map((o) => o.textContent)).toEqual(['Carol’s application (slot 3)']))
    expect(key.value).toBe('EB_PRIVATE_KEY_3_B64')
    await user.type(screen.getByRole('textbox', { name: 'Enable Banking application id' }), APP)
    await user.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(m.callsTo('bank_connections', 'insert').map((c) => c.args.values)).toEqual([{
      aspsp_name: 'AIB', aspsp_country: 'IE', eb_application_id: APP, key_secret_name: 'EB_PRIVATE_KEY_3_B64',
    }]))
  })

  test('Add connection: another bank by name, and the database\'s refusal is shown', async () => {
    const { m, user } = setupCards([])
    expect(await screen.findByText(/No bank connections yet/)).toBeTruthy()
    m.tables['insert:bank_connections'] = { error: { code: '42501',
      message: 'that key or application id belongs to another person\'s bank connection; each person connects through their own Enable Banking application' } }
    await user.click(screen.getByRole('button', { name: 'Add connection' }))
    expect((screen.getByRole('textbox', { name: 'Enable Banking application id' }) as HTMLInputElement).value).toBe('')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Bank' }), 'other')
    await user.type(screen.getByRole('textbox', { name: 'Bank name' }), 'N26')
    await user.clear(screen.getByRole('textbox', { name: 'Country' }))
    await user.type(screen.getByRole('textbox', { name: 'Country' }), 'de')
    await user.type(screen.getByRole('textbox', { name: 'Enable Banking application id' }), APP)
    // a first connection has no key chosen for it
    const key = screen.getByRole('combobox', { name: 'Private key' }) as HTMLSelectElement
    expect(key.value).toBe('')
    await user.click(screen.getByRole('button', { name: 'Add' }))
    expect(await screen.findByText('Choose the key of your own application.')).toBeTruthy()
    expect(m.callsTo('bank_connections', 'insert')).toEqual([])
    await user.selectOptions(key, 'EB_PRIVATE_KEY_1_B64')
    await user.click(screen.getByRole('button', { name: 'Add' }))
    expect(await screen.findByText(/^That key or application id belongs to another person's bank connection/)).toBeTruthy()
    expect(m.callsTo('bank_connections', 'insert').map((c) => c.args.values)).toEqual([{
      aspsp_name: 'N26', aspsp_country: 'DE', eb_application_id: APP, key_secret_name: 'EB_PRIVATE_KEY_1_B64',
    }])
  })

  test('Disconnect asks twice, then eb-disconnect; a bank that cannot close the session is explained', async () => {
    const { m, user } = setupCards([conn({}), conn({ id: 'c2', aspsp_name: 'Mock Savings Bank', status: 'pending', valid_until: null, last_success_at: null })],
      {}, { 'eb-disconnect': { error: { message: 'Edge Function returned a non-2xx status code',
        context: new Response(JSON.stringify({ error: 'ASPSP_UNAVAILABLE' }), { status: 502 }) } } })
    const card = await cardOf('Mock ASPSP')
    await user.click(within(card).getByRole('button', { name: 'Disconnect' }))
    expect(m.callsTo('eb-disconnect', 'invoke')).toEqual([])
    expect(within(card).getByText(/linked accounts keep their rows, and Reconnect keeps every link/)).toBeTruthy()
    await user.click(within(card).getByRole('button', { name: 'Tap again: end the bank access' }))
    expect(await screen.findByText('The bank did not close the session (ASPSP_UNAVAILABLE). Nothing changed; try again later.')).toBeTruthy()
    expect(m.callsTo('eb-disconnect', 'invoke').map((c) => c.args)).toEqual([{ connection_id: 'c1' }])

    m.functions['eb-disconnect'] = { data: { status: 'revoked', bank_session: 'closed' } }
    await user.click(within(card).getByRole('button', { name: 'Disconnect' }))
    await user.click(within(card).getByRole('button', { name: 'Tap again: end the bank access' }))
    expect(await screen.findByText('Mock ASPSP disconnected. Linked accounts keep their history; Reconnect to sync again.')).toBeTruthy()

    // one that never connected is removed
    m.functions['eb-disconnect'] = { data: { status: 'deleted', bank_session: 'none' } }
    const pending = await cardOf('Mock Savings Bank')
    await user.click(within(pending).getByRole('button', { name: 'Remove' }))
    await user.click(within(pending).getByRole('button', { name: 'Tap again to remove it' }))
    expect(await screen.findByText('Mock Savings Bank removed.')).toBeTruthy()
    expect(m.callsTo('eb-disconnect', 'invoke').map((c) => c.args)).toEqual([{ connection_id: 'c1' }, { connection_id: 'c1' }, { connection_id: 'c2' }])
  })

  test('a feed of someone else\'s connection linked into a shared budget shows read only, with its health', async () => {
    setupCards([conn({})], { feeds: [
      feed({}),
      feed({ bank_account_id: 'baW', connection_id: 'cW', owner_name: 'Alice', aspsp_name: 'Revolut', status: 'expiring',
             valid_until: at(NOW + 10 * DAY + 3_600_000), days_to_expiry: 10, feed_name: 'Joint Account (A & B)', account_id: 'acc-j',
             account_name: 'Joint', budget_id: 'bH', budget_name: 'Household', last_booked_date: '2026-10-10' }),
    ] })
    const shared = await cardOf('Shared with you')
    expect(within(shared).getByText('Joint Account (A & B)')).toBeTruthy()
    expect(within(shared).getByText('Alice’s Revolut · linked to Joint in Household')).toBeTruthy()
    expect(within(shared).getByText('Access until 1 Nov 2026 · 10 days left · last booked 10 Oct')).toBeTruthy()
    expect(within(shared).getByText('Access ends soon').getAttribute('data-tone')).toBe('soon')
    expect(within(shared).queryAllByRole('button')).toEqual([])
    // the owner's own feed is not repeated there
    expect(within(shared).queryByText('Current Account')).toBe(null)
  })

  test('a renewal\'s pull reads as the last 90 days', async () => {
    setup({}, [run({ job: 'eb-reconsent', hop: 0, rows_held: 2 })])
    expect(within(await cardOf('Mock ASPSP')).getByText('Fetching the last 90 days · 2 held')).toBeTruthy()
  })
})
