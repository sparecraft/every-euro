// The migrate-ynab command line (SETUP.md "Add-on 2"): fetch against a fake YNAB (no
// network; the token only ever in the Authorization header), load and report through main()
// with PGlite behind the database variable, and the guards: --db takes a variable's name,
// never a URL; exports never land in the repository; usage errors exit 2, differences 1.
import { mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { freshDb } from '../../engine/tests/harness.ts'
import { main, REPO_ROOT } from '../../scripts/migrate-ynab/cli.ts'
import type { FetchFn } from '../../scripts/migrate-ynab/ynab.ts'
import { BAD, GOOD, fixture, io, pgliteDb, realBudget, users } from './helpers.ts'

const TOKEN = 'ynab-test-token-0123456789abcdef'
const PLAN = fixture().plan

function fakeYnab(opts: { status?: number } = {}) {
  const calls: { url: string; headers: Record<string, string> }[] = []
  const fetchFn: FetchFn = async (url, init) => {
    calls.push({ url, headers: init.headers })
    if (opts.status) {
      return { ok: false, status: opts.status, json: async () => ({ error: { id: '401', name: 'unauthorized', detail: 'Unauthorized' } }) }
    }
    if (url.includes('last_knowledge_of_server')) {
      const deleted = { ...PLAN.categories[2]!, id: 'deleted-cat', name: 'Gone', deleted: true }
      const plan = { ...PLAN, categories: [...PLAN.categories, deleted],
        category_groups: [...PLAN.category_groups, { id: 'gone-group', name: 'Gone group', hidden: false, deleted: true }],
        months: PLAN.months.map((m) => ({ ...m, categories: [...m.categories, { ...deleted, budgeted: 0 }] })) }
      return { ok: true, status: 200, json: async () => ({ data: { plan, server_knowledge: 4243 } }) }
    }
    return { ok: true, status: 200, json: async () => ({ data: { plan: PLAN, server_knowledge: 4242 } }) }
  }
  return { calls, fetchFn }
}

describe('fetch', () => {
  test('two requests, the token only in the header; the export keeps server_knowledge, the Dublin date and only deleted delta entities', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'migrate-ynab-'))
    const out = join(dir, 'plan.json')
    const ynab = fakeYnab()
    const c = io({ YNAB_TOKEN: TOKEN }, { fetchFn: ynab.fetchFn, now: () => new Date('2027-02-28T23:30:00Z') })
    expect(await main(['fetch', '--plan', PLAN.id, '--out', out], c.io)).toBe(0)
    expect(ynab.calls.map((x) => x.url)).toEqual([
      `https://api.ynab.com/v1/plans/${PLAN.id}`, `https://api.ynab.com/v1/plans/${PLAN.id}?last_knowledge_of_server=0`])
    expect(ynab.calls.every((x) => x.headers.Authorization === `Bearer ${TOKEN}`)).toBe(true)
    const saved = JSON.parse(readFileSync(out, 'utf8'))
    expect(saved).toMatchObject({ format: 'every-euro.ynab-export.v1', plan_id: PLAN.id, server_knowledge: 4242,
      today: '2027-02-28', fetched_at: '2027-02-28T23:30:00.000Z' })
    expect(saved.delta.categories.map((x: { id: string }) => x.id)).toEqual(['deleted-cat'])
    expect(saved.delta.category_groups.map((x: { id: string }) => x.id)).toEqual(['gone-group'])
    expect(saved.delta.months).toHaveLength(10)
    expect(saved.delta.months[0].categories.map((x: { id: string }) => x.id)).toEqual(['deleted-cat'])
    expect(statSync(out).mode & 0o777).toBe(0o600)
    expect([...c.out, ...c.err].join('\n')).not.toContain(TOKEN)
    expect(c.out[0]).toMatch(/^Saved the export of plan .* \(10 months, 21 transactions, 1 deleted categories/)
  })

  test('the Dublin date, not UTC, is the export date', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'migrate-ynab-'))
    const c = io({ YNAB_TOKEN: TOKEN }, { fetchFn: fakeYnab().fetchFn, now: () => new Date('2027-06-30T23:30:00Z') })
    await main(['fetch', '--plan', PLAN.id, '--out', join(dir, 'p.json')], c.io)
    expect(JSON.parse(readFileSync(join(dir, 'p.json'), 'utf8')).today).toBe('2027-07-01') // IST is UTC+1
  })

  test('a YNAB error is reported by status and name, never with the token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'migrate-ynab-'))
    const c = io({ YNAB_TOKEN: TOKEN }, { fetchFn: fakeYnab({ status: 401 }).fetchFn })
    expect(await main(['fetch', '--plan', PLAN.id, '--out', join(dir, 'p.json')], c.io)).toBe(1)
    expect(c.err).toEqual(['YNAB answered 401 unauthorized: Unauthorized'])
  })

  test('refused: no token, an output path inside the repository, a plan that is not an id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'migrate-ynab-'))
    const noToken = io({}, { fetchFn: fakeYnab().fetchFn })
    expect(await main(['fetch', '--plan', PLAN.id, '--out', join(dir, 'p.json')], noToken.io)).toBe(2)
    expect(noToken.err[0]).toMatch(/YNAB_TOKEN is not set/)
    const inRepo = io({ YNAB_TOKEN: TOKEN }, { fetchFn: fakeYnab().fetchFn })
    expect(await main(['fetch', '--plan', PLAN.id, '--out', join(REPO_ROOT, 'tests/fixtures/ynab/real.json')], inRepo.io)).toBe(2)
    expect(inRepo.err[0]).toMatch(/refusing to write a real YNAB export inside the repository/)
    const badPlan = io({ YNAB_TOKEN: TOKEN }, { fetchFn: fakeYnab().fetchFn })
    expect(await main(['fetch', '--plan', '../x', '--out', join(dir, 'p.json')], badPlan.io)).toBe(2)
  })
})

describe('load and report through main()', () => {
  let db: PGlite
  const opened: string[] = []
  const env = { MIGRATE_DB_URL: 'postgresql://postgres:not-a-real-password@localhost:5432/postgres' }
  const withDb = () => ({ openDb: async (url: string) => {
    opened.push(url)
    return pgliteDb(db)
  } })
  beforeAll(async () => {
    db = await freshDb()
    const { w } = await users(db)
    await realBudget(db, 'Alice', [w])
  })

  test('load --staging prints the budget id, counts and a clean report; report repeats it; exit 0', async () => {
    const c = io(env, withDb())
    expect(await main(['load', '--from', GOOD, '--budget-name', 'Alice', '--staging', '--db', 'MIGRATE_DB_URL'], c.io)).toBe(0)
    expect(opened).toEqual([env.MIGRATE_DB_URL])
    const id = /budget "Alice" ([0-9a-f-]{36})/.exec(c.out[0]!)![1]!
    expect(c.out[1]).toBe('category_groups 4, categories 11, accounts 6, closed_accounts 1, payees 11, transfers 4, transactions 20, '
      + 'split_lines 4, assignments 18, targets 3, balance_adjustments 1, fixups 1')
    expect(c.out).toContain('PASSED: no differences; 10 months, 10 categories, 6 accounts, 3 targets compared.')
    expect(c.out).toContain('  Food Delivery: NEED every 2 months (goal_cadence 1, frequency 2) is not supported')
    expect(c.out.join('\n')).not.toContain('not-a-real-password')

    const r = io(env, withDb())
    expect(await main(['report', '--budget', id, '--from', GOOD, '--db', 'MIGRATE_DB_URL'], r.io)).toBe(0)
    expect(r.out[1]).toMatch(/^PASSED/)
    const bad = io(env, withDb())
    expect(await main(['report', '--budget', id, '--from', BAD, '--db', 'MIGRATE_DB_URL'], bad.io)).toBe(1)
    expect(bad.out.slice(1, 5).map((l) => l.split(/\s{2,}/)[0])).toEqual(['check', '7', '1', '2'])
    expect(bad.out[5]).toMatch(/^FAILED: 3 differences/)
  })

  test('usd-cutover takes the USD balance as the provider shows it', async () => {
    const [b] = (await db.query<{ id: string }>(`select id from public.budgets where name = 'Alice' and is_staging`)).rows
    const c = io(env, withDb())
    expect(await main(['usd-cutover', '--budget', b!.id, '--account', 'Savings', '--usd', '3780.5', '--today', '2027-02-28',
                       '--db', 'MIGRATE_DB_URL'], c.io)).toBe(0)
    expect(c.out[0]).toMatch(/^Opened USD account [0-9a-f-]{36}, moved 3500.00 EUR into it as 3780.50 USD on 2027-02-28, closed "Savings"\.$/)
    const bad = io(env, withDb())
    expect(await main(['usd-cutover', '--budget', b!.id, '--account', 'Savings', '--usd', '3,780', '--db', 'MIGRATE_DB_URL'], bad.io)).toBe(2)
  })

  test('usd-cutover --tracking opens the account off-budget and needs --category for an on-budget balance', async () => {
    const [b] = (await db.query<{ id: string }>(`select id from public.budgets where name = 'Alice' and is_staging`)).rows
    const [cat] = (await db.query<{ name: string }>(
      `select name from public.categories where budget_id = $1 and not is_inflow and deleted_at is null order by name limit 1`, [b!.id])).rows
    const bad = io(env, withDb())
    expect(await main(['usd-cutover', '--budget', b!.id, '--account', 'Current', '--usd', '1485.54', '--today', '2027-02-28',
                       '--tracking', '--db', 'MIGRATE_DB_URL'], bad.io)).toBe(1)
    expect(bad.err[0]).toMatch(/--category/)
    const c = io(env, withDb())
    expect(await main(['usd-cutover', '--budget', b!.id, '--account', 'Current', '--usd', '1485.54', '--today', '2027-02-28',
                       '--tracking', '--category', cat!.name, '--db', 'MIGRATE_DB_URL'], c.io)).toBe(0)
    expect(c.out[0]).toMatch(new RegExp(`^Opened USD account [0-9a-f-]{36} as a tracking account, moved \\d+\\.\\d\\d EUR into it as 1485\\.54 USD on 2027-02-28 through "${cat!.name}", closed "Current"\\.$`))
  })

  test('--db takes the name of an environment variable, never a URL; an unset variable is refused', async () => {
    const url = io(env, withDb())
    expect(await main(['load', '--from', GOOD, '--budget-name', 'W', '--staging', '--db', env.MIGRATE_DB_URL], url.io)).toBe(2)
    expect(url.err[0]).toMatch(/--db takes the name of an environment variable/)
    expect(url.err.join('\n')).not.toContain('not-a-real-password')
    const unset = io({}, withDb())
    expect(await main(['report', '--budget', '11111111-2222-4333-8444-555555555555', '--from', GOOD, '--db', 'NOPE'], unset.io)).toBe(2)
    expect(unset.err[0]).toMatch(/the environment variable NOPE is not set/)
  })

  test('usage errors exit 2', async () => {
    for (const argv of [[], ['nonsense'], ['load', '--from', GOOD], ['report', '--budget', 'x', '--from', GOOD, '--db', 'D'],
                        ['load', '--from', GOOD, '--budget-name', 'W', '--db', 'D', '--today', '28/02/2027'], ['load', '--bogus']]) {
      const c = io(env, withDb())
      expect(await main(argv, c.io)).toBe(2)
    }
  })
})
