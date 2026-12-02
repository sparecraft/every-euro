// What a coding agent does when it follows SETUP.md, end to end on a fresh database: the setup CLI
// (scripts/setup.ts) against PGlite with every migration, a stand-in for the Auth Admin API that
// creates the logins in the same database, and then the first things each person does. Three
// households:
//   A. one person, starter categories: init → deployable; bootstrap creates the login; vault;
//      the engine's numbers after an opening balance and an assignment; a CSV statement through
//      the app's own parser; Enable Banking key slot 1 allowed, slot 2 refused; the agent role
//      claude_m1 sees the budget; eb-key with a fresh RSA key; doctor on the template and on
//      the configured checkout.
//   B. a couple with private budgets and a shared one: each person and each agent role sees
//      exactly their own budget and the shared one; claude_m3 and claude_m4 see nothing.
//   C. three people in GBP, EUR and USD: a second bootstrap changes nothing; a currency change is
//      refused; logins that exist already are reused.
// Every name, address and amount is invented.
import { generateKeyPairSync } from 'node:crypto'
import { readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { parseStatement } from '../app/src/import/index.ts'
import { asClaude, asUser, freshDb } from '../engine/tests/harness.ts'
import { deployProblems, loadInstance } from '../scripts/instance.ts'
import { STARTER_CATEGORIES } from '../scripts/lib/setup/bootstrap.ts'
import { envFileNames } from '../scripts/lib/setup/secrets.ts'
import { main } from '../scripts/setup.ts'
import { importEbKey } from '../supabase/functions/_shared/eb-jwt.ts'
import { addVaultShim, captureIo, REPO, scratchCheckout, writeJson, type Captured } from './setup-helpers.ts'

const TODAY = '2026-10-20'
const OCTOBER = '2026-10-01'
const STARTERS = STARTER_CATEGORIES.flatMap((g) => g.categories).length

const instanceValues = (subdomain: string) => ({
  appName: 'Every Euro',
  workerName: 'every-euro',
  workersSubdomain: subdomain,
  contactEmail: 'owner@example.org',
  supabaseProjectRef: 'abcdefghijklmnopqrst',
  supabasePublishableKey: 'sb_publishable_test_key',
})

/**
 * The Auth Admin API as bootstrap calls it (POST /auth/v1/admin/users with the service role key),
 * creating the login in the PGlite database; it records each request without the password.
 */
function fakeAuth(db: PGlite) {
  const calls: { email: string; key: string }[] = []
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    if (!String(url).endsWith('/auth/v1/admin/users') || init?.method !== 'POST') return new Response('not found', { status: 404 })
    const body = JSON.parse(String(init.body)) as { email: string; password: string; email_confirm: boolean }
    expect(body.email_confirm).toBe(true)
    expect(body.password).toMatch(/^[A-Za-z0-9]{20}$/)
    calls.push({ email: body.email, key: (init.headers as Record<string, string>).apikey! })
    const { rows } = await db.query<{ id: string }>(`insert into auth.users (email) values ($1) returning id`, [body.email])
    return Response.json({ id: rows[0]!.id })
  }) as unknown as typeof fetch
  return { calls, fetch: fetchImpl }
}

/** The setup CLI as the agent runs it: with-setup-env.sh puts these in the command's environment. */
const SERVICE_KEY = 'sb_secret_invented_for_tests'
function agentIo(db: PGlite, auth: ReturnType<typeof fakeAuth>): Captured {
  return captureIo(db, {
    env: { SETUP_DB_URL: 'postgresql://postgres.abcdefghijklmnopqrst@pooler.example.test:5432/postgres', SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY },
    fetch: auth.fetch,
  })
}

async function setUp(root: string, db: PGlite, config: unknown) {
  writeJson(root, 'setup.local.json', config)
  const init = captureIo(null)
  expect(await main(['init', '--config', 'setup.local.json'], root, init), init.text()).toBe(0)
  const auth = fakeAuth(db)
  const boot = agentIo(db, auth)
  expect(await main(['bootstrap', '--config', 'setup.local.json', '--db-env', 'SETUP_DB_URL'], root, boot), boot.text()).toBe(0)
  return { auth, boot }
}

const userId = async (db: PGlite, email: string) =>
  (await db.query<{ id: string }>(`select id from auth.users where email = $1`, [email])).rows[0]!.id
const as = async <T>(db: PGlite, user: string, sql: string, params: unknown[] = []) =>
  asUser(db, user, async (tx) => (await tx.query<T>(sql, params)).rows)
const asRole = async <T>(db: PGlite, role: string, sql: string) =>
  asClaude(db, role, async (tx) => (await tx.query<T>(sql)).rows)
const budgetNames = (rows: { name: string }[]) => rows.map((r) => r.name).sort()

// A ---------------------------------------------------------------------------------------------

describe('A: one person on their own', () => {
  let db: PGlite
  let root: string
  let alice: string
  let budget: string
  let boot: Captured
  let auth: ReturnType<typeof fakeAuth>
  const config = {
    ...instanceValues('alice-example'),
    members: [{ slot: 1, displayName: 'Alice', email: 'alice@example.test' }],
    budgets: [{ name: 'Alice', currency: 'EUR', memberSlots: [1], starterCategories: true }],
  }

  beforeAll(async () => {
    db = await freshDb()
    await addVaultShim(db)
    root = scratchCheckout()
    ;({ auth, boot } = await setUp(root, db, config))
    alice = await userId(db, 'alice@example.test')
    budget = (await db.query<{ id: string }>(`select id from public.budgets where name = 'Alice'`)).rows[0]!.id
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  test('init leaves a deployable instance at the workers.dev address', () => {
    const instance = loadInstance(root)
    expect(instance.appOrigin).toBe('https://every-euro.alice-example.workers.dev')
    expect(instance.supabaseUrl).toBe('https://abcdefghijklmnopqrst.supabase.co')
    expect(deployProblems(instance, root)).toEqual([])
  })

  test('bootstrap created the login through the Auth API, wrote the first password to a mode-600 file only, and printed none', () => {
    expect(auth.calls).toEqual([{ email: 'alice@example.test', key: SERVICE_KEY }])
    const creds = join(root, 'setup.credentials.local.txt')
    expect(statSync(creds).mode & 0o777).toBe(0o600)
    const [line] = readFileSync(creds, 'utf8').split('\n').filter((l) => l.startsWith('alice@'))
    const password = line!.split('\t')[1]!
    expect(boot.text()).not.toContain(password)
    expect(boot.text()).not.toContain(SERVICE_KEY)
    expect(boot.text()).toContain(`Alice (EUR): Alice (slot 1); ${STARTERS} categories`)
  })

  test('the profile: slot 1, agent role claude_m1, a new password asked at the first sign-in', async () => {
    expect((await db.query(`select display_name, member_slot, claude_role from public.profiles where user_id = $1`, [alice])).rows)
      .toEqual([{ display_name: 'Alice', member_slot: 1, claude_role: 'claude_m1' }])
    const { rows } = await db.query<{ flag: boolean }>(
      `select (raw_app_meta_data->>'must_change_password')::boolean as flag from auth.users where id = $1`, [alice])
    expect(rows[0]!.flag).toBe(true)
    expect(await as(db, alice, `select * from public.my_profile()`)).toEqual([{ display_name: 'Alice', member_slot: 1 }])
  })

  test('vault stores the scheduled jobs\' secrets', async () => {
    const io = agentIo(db, auth)
    expect(await main(['vault', '--db-env', 'SETUP_DB_URL'], root, io), io.text()).toBe(0)
    expect((await db.query(`select name from vault.secrets order by name`)).rows).toEqual([{ name: 'cron_secret' }, { name: 'project_url' }])
    expect(envFileNames(join(root, 'supabase/.env.secrets'))).toEqual(['CRON_SECRET'])
  })

  test('the engine: an opening balance is Ready to Assign, an assignment moves it into a starter category', async () => {
    const [{ id: account }] = await as<{ id: string }>(db, alice,
      `select public.open_account($1, 'Current account', 'checking', true, $2, 100000) as id`, [budget, OCTOBER])
    expect(account).toBeTruthy()
    const [groceries] = await as<{ id: string }>(db, alice,
      `select id from public.categories where budget_id = $1 and name = 'Groceries'`, [budget])
    expect(await as(db, alice, `select public.assign($1, $2, 25000, 0) as v`, [groceries!.id, OCTOBER])).toEqual([{ v: 1 }])
    const [month] = await as<{ income: string; assigned_total: string; rta: string }>(db, alice,
      `select income, assigned_total, rta from public.budget_months($1, $2, $2, $3)`, [budget, OCTOBER, TODAY])
    expect(month).toEqual({ income: 100000, assigned_total: 25000, rta: 75000 })
    const cats = await as<{ available: number }>(db, alice,
      `select available from public.category_months($1, $2, $2, $3) where category_id = $4`, [budget, OCTOBER, TODAY, groceries!.id])
    expect(cats).toEqual([{ available: 25000 }])
  })

  test('a CSV statement, parsed by the app\'s own adapter, imports through import_rows()', async () => {
    const parsed = parseStatement(readFileSync(join(REPO, 'tests/fixtures/csv/aib.csv'), 'utf8'))
    expect(parsed.bank).toBe('aib')
    const [{ id: account }] = await as<{ id: string }>(db, alice,
      `select public.open_account($1, 'AIB current', 'checking', true, '2026-09-01', 0) as id`, [budget])
    const spec = { account_id: account, file_name: 'aib.csv', today: TODAY, source: 'csv', rows: parsed.rows }
    const preview = await as<{ r: { new: number; committed: boolean } }>(db, alice,
      `select public.import_rows(gen_random_uuid(), $1::jsonb, false) as r`, [JSON.stringify(spec)])
    expect(preview[0]!.r.committed).toBe(false)
    const [{ r }] = await as<{ r: { new: number; committed: boolean; held: number } }>(db, alice,
      `select public.import_rows(gen_random_uuid(), $1::jsonb, true) as r`, [JSON.stringify(spec)])
    expect(r.committed).toBe(true)
    expect(r.new + r.held).toBeGreaterThan(0)
    const booked = parsed.rows.filter((row) => row.status === 'booked').reduce((sum, row) => sum + row.amount, 0)
    const [balance] = await as<{ balance_native: number }>(db, alice,
      `select balance_native from public.account_balances($1) where account_id = $2`, [budget, account])
    expect(balance!.balance_native).toBe(booked)
    // a second upload of the same file adds nothing
    const [{ r: again }] = await as<{ r: { new: number } }>(db, alice,
      `select public.import_rows(gen_random_uuid(), $1::jsonb, true) as r`, [JSON.stringify(spec)])
    expect(again.new).toBe(0)
  })

  test('Enable Banking: slot 1\'s key is accepted, slot 2\'s is refused', async () => {
    const add = (key: string, n: number) => as(db, alice,
      `insert into public.bank_connections (eb_application_id, key_secret_name, aspsp_name, aspsp_country)
       values ($1, $2, 'Mock ASPSP', 'IE') returning id`, [`0a0a0a0a-1111-4222-8333-00000000000${n}`, key])
    expect(await add('EB_PRIVATE_KEY_1_B64', 1)).toHaveLength(1)
    await expect(add('EB_PRIVATE_KEY_2_B64', 2)).rejects.toThrow(/row-level security|another person/)
  })

  test('eb-key: a freshly generated key becomes the slot\'s secret, which the Edge Functions accept', async () => {
    const pemPath = join(root, '..', `alice-${process.pid}.pem`)
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const { writeFileSync } = await import('node:fs')
    writeFileSync(pemPath, privateKey.export({ type: 'pkcs1', format: 'pem' }), { mode: 0o600 })
    try {
      const io = captureIo(null)
      expect(await main(['eb-key', '--slot', '1', '--pem', pemPath], root, io), io.text()).toBe(0)
      expect(io.text()).not.toContain('PRIVATE KEY')
      expect(envFileNames(join(root, 'supabase/.env.secrets'))).toEqual(['CRON_SECRET', 'EB_PRIVATE_KEY_1_B64'])
      const line = readFileSync(join(root, 'supabase/.env.secrets'), 'utf8').split('\n').find((l) => l.startsWith('EB_PRIVATE_KEY_1_B64='))!
      await expect(importEbKey(line.slice('EB_PRIVATE_KEY_1_B64='.length))).resolves.toBeTruthy()
    } finally {
      rmSync(pemPath, { force: true })
    }
  })

  test('the agent role claude_m1 reads the budget and its numbers; another role sees nothing', async () => {
    expect(budgetNames(await asRole(db, 'claude_m1', `select name from public.budgets`))).toEqual(['Alice'])
    const [month] = await asClaude(db, 'claude_m1', async (tx) =>
      (await tx.query<{ rta: number }>(`select rta from public.budget_months($1, $2, $2, $3)`, [budget, OCTOBER, TODAY])).rows)
    expect(month!.rta).toBe(75000)
    expect(await asRole(db, 'claude_m2', `select name from public.budgets`)).toEqual([])
    await expect(asRole(db, 'claude_m1', `update public.budgets set name = 'x'`)).rejects.toThrow(/permission denied/)
  })

  test('doctor --offline: the template has only things to do; this checkout has its instance, secrets and key', async () => {
    const template = scratchCheckout()
    try {
      const io = captureIo(null)
      expect(await main(['doctor', '--offline'], template, io), io.text()).toBe(0)
      expect(io.text()).toContain('todo  instance.json is the template')
      expect(io.text()).toMatch(/0 failing/)
    } finally {
      rmSync(template, { recursive: true, force: true })
    }
    const io = captureIo(null)
    expect(await main(['doctor', '--offline'], root, io), io.text()).toBe(0)
    expect(io.text()).toContain('ok    instance.json is configured for https://every-euro.alice-example.workers.dev')
    expect(io.text()).toContain('ok    setup.local.json: 1 member(s), 1 budget(s)')
    expect(io.text()).toContain('ok    CRON_SECRET is in supabase/.env.secrets')
    expect(io.text()).toContain('ok    Enable Banking keys: EB_PRIVATE_KEY_1_B64')
    expect(io.text()).toContain('todo  setup.credentials.local.txt still exists')
    expect(io.text()).toMatch(/0 failing/)
  })
})

// B ---------------------------------------------------------------------------------------------

describe('B: a couple with private budgets and a shared one', () => {
  let db: PGlite
  let root: string
  let alice: string
  let bob: string
  const config = {
    ...instanceValues('couple-example'),
    members: [
      { slot: 1, displayName: 'Alice', email: 'alice@example.test' },
      { slot: 2, displayName: 'Bob', email: 'bob@example.test' },
    ],
    budgets: [
      { name: 'Alice', currency: 'EUR', memberSlots: [1], starterCategories: true },
      { name: 'Bob', currency: 'EUR', memberSlots: [2], starterCategories: true },
      { name: 'Household', currency: 'EUR', memberSlots: [1, 2], starterCategories: true },
    ],
  }

  beforeAll(async () => {
    db = await freshDb()
    root = scratchCheckout()
    const { boot } = await setUp(root, db, config)
    expect(boot.text()).toContain('Household (EUR): Alice (slot 1), Bob (slot 2)')
    alice = await userId(db, 'alice@example.test')
    bob = await userId(db, 'bob@example.test')
    // each opens an account in their private budget and one in the shared budget
    for (const [user, own] of [[alice, 'Alice'], [bob, 'Bob']] as const) {
      for (const name of [own, 'Household']) {
        await as(db, user, `select public.open_account((select id from public.budgets where name = $1), $2, 'checking', true, $3, 5000)`,
          [name, `${own}'s account in ${name}`, OCTOBER])
      }
    }
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  test('each person sees their own budget and the shared one, in the app', async () => {
    expect(budgetNames(await as(db, alice, `select name from public.budgets`))).toEqual(['Alice', 'Household'])
    expect(budgetNames(await as(db, bob, `select name from public.budgets`))).toEqual(['Bob', 'Household'])
    const accounts = (user: string) => as<{ name: string }>(db, user, `select name from public.accounts order by name`)
    expect((await accounts(alice)).map((a) => a.name)).toEqual(["Alice's account in Alice", "Alice's account in Household", "Bob's account in Household"])
    expect((await accounts(bob)).map((a) => a.name)).toEqual(["Alice's account in Household", "Bob's account in Bob", "Bob's account in Household"])
  })

  test('a person cannot read the other\'s private budget even by its id', async () => {
    const bobs = (await db.query<{ id: string }>(`select id from public.budgets where name = 'Bob'`)).rows[0]!.id
    expect(await as(db, alice, `select id from public.categories where budget_id = $1`, [bobs])).toEqual([])
    await expect(as(db, alice, `select * from public.budget_months($1, $2, $2, $3)`, [bobs, OCTOBER, TODAY])).rejects.toThrow()
  })

  test('each agent role sees what its person sees; claude_m3 and claude_m4 see nothing', async () => {
    expect(budgetNames(await asRole(db, 'claude_m1', `select name from public.budgets`))).toEqual(['Alice', 'Household'])
    expect(budgetNames(await asRole(db, 'claude_m2', `select name from public.budgets`))).toEqual(['Bob', 'Household'])
    for (const role of ['claude_m3', 'claude_m4']) {
      expect(await asRole(db, role, `select name from public.budgets`), role).toEqual([])
      expect(await asRole(db, role, `select name from public.accounts`), role).toEqual([])
    }
    const m1Accounts = await asRole<{ name: string }>(db, 'claude_m1', `select name from public.accounts order by name`)
    expect(m1Accounts.map((a) => a.name)).not.toContain("Bob's account in Bob")
  })

  test('the shared budget has equal rights: both can assign in it', async () => {
    const household = (await db.query<{ id: string }>(`select id from public.budgets where name = 'Household'`)).rows[0]!.id
    const [cat] = await as<{ id: string }>(db, alice, `select id from public.categories where budget_id = $1 and name = 'Groceries'`, [household])
    expect(await as(db, alice, `select public.assign($1, $2, 3000, 0) as v`, [cat!.id, OCTOBER])).toEqual([{ v: 1 }])
    expect(await as(db, bob, `select public.assign($1, $2, 4000, 1) as v`, [cat!.id, OCTOBER])).toEqual([{ v: 2 }])
  })
})

// C ---------------------------------------------------------------------------------------------

describe('C: three people in three currencies; a second run changes nothing', () => {
  let db: PGlite
  let root: string
  const config = {
    ...instanceValues('trio-example'),
    members: [
      { slot: 1, displayName: 'Alice', email: 'alice@example.test' },
      { slot: 2, displayName: 'Bob', email: 'bob@example.test' },
      { slot: 3, displayName: 'Carol', email: 'carol@example.test' },
    ],
    budgets: [
      { name: 'Alice', currency: 'EUR', memberSlots: [1], starterCategories: true },
      { name: 'Bob', currency: 'USD', memberSlots: [2], starterCategories: false },
      { name: 'Carol', currency: 'GBP', memberSlots: [3], starterCategories: true },
      { name: 'Shared', currency: 'EUR', memberSlots: [1, 2, 3], starterCategories: true },
    ],
  }
  const SNAPSHOT = `
    select json_build_object(
      'profiles', (select json_agg(json_build_object('u', user_id, 'n', display_name, 's', member_slot, 'r', claude_role) order by member_slot) from public.profiles),
      'budgets', (select json_agg(json_build_object('id', id, 'n', name, 'c', currency) order by name) from public.budgets),
      'members', (select json_agg(json_build_object('b', budget_id, 'u', user_id) order by budget_id, user_id) from public.budget_members),
      'groups', (select json_agg(json_build_object('id', id, 'n', name) order by id) from public.category_groups),
      'categories', (select json_agg(json_build_object('id', id, 'n', name, 'g', group_id) order by id) from public.categories),
      'users', (select json_agg(json_build_object('id', id, 'm', raw_app_meta_data) order by id) from auth.users)
    ) as s`

  beforeAll(async () => {
    db = await freshDb()
    root = scratchCheckout()
    // Carol's login was made in the dashboard before the agent started
    await db.query(`insert into auth.users (email) values ('carol@example.test')`)
    const { auth } = await setUp(root, db, config)
    expect(auth.calls.map((c) => c.email)).toEqual(['alice@example.test', 'bob@example.test'])
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  test('the budgets have their currencies, and starter categories only where asked', async () => {
    const { rows } = await db.query(`
      select b.name, b.currency, (select count(*)::int from public.categories c where c.budget_id = b.id and not c.is_inflow) as categories
      from public.budgets b order by b.name`)
    expect(rows).toEqual([
      { name: 'Alice', currency: 'EUR', categories: STARTERS },
      { name: 'Bob', currency: 'USD', categories: 0 },
      { name: 'Carol', currency: 'GBP', categories: STARTERS },
      { name: 'Shared', currency: 'EUR', categories: STARTERS },
    ])
    expect(budgetNames(await asRole(db, 'claude_m3', `select name from public.budgets`))).toEqual(['Carol', 'Shared'])
    expect(await asRole(db, 'claude_m4', `select name from public.budgets`)).toEqual([])
  })

  test('a second bootstrap with the same file changes nothing and creates no login', async () => {
    const before = (await db.query<{ s: unknown }>(SNAPSHOT)).rows[0]!.s
    const auth = fakeAuth(db)
    const io = agentIo(db, auth)
    expect(await main(['bootstrap', '--config', 'setup.local.json', '--db-env', 'SETUP_DB_URL'], root, io), io.text()).toBe(0)
    expect(auth.calls).toEqual([])
    expect((await db.query<{ s: unknown }>(SNAPSHOT)).rows[0]!.s).toEqual(before)
  })

  test('a changed currency is refused and nothing is written', async () => {
    const before = (await db.query<{ s: unknown }>(SNAPSHOT)).rows[0]!.s
    writeJson(root, 'setup.local.json', { ...config, budgets: config.budgets.map((b) => (b.name === 'Carol' ? { ...b, currency: 'EUR' } : b)) })
    const io = agentIo(db, fakeAuth(db))
    expect(await main(['bootstrap', '--config', 'setup.local.json', '--db-env', 'SETUP_DB_URL'], root, io)).toBe(1)
    expect(io.text()).toMatch(/Carol.*GBP|currency/)
    expect((await db.query<{ s: unknown }>(SNAPSHOT)).rows[0]!.s).toEqual(before)
    writeJson(root, 'setup.local.json', config)
  })
})
