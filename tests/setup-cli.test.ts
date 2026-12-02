// scripts/setup.ts and scripts/lib/setup/* (SETUP.md "Core setup"): setup.local.json's checks,
// init writing instance.json and its copies, the bootstrap against the migrations in PGlite (with
// logins created through a stand-in Auth Admin API), Vault and the env file, eb-key, doctor, and
// that no secret reaches the output. The end-to-end household topologies are in agent-setup.test.ts.
import { execFileSync, spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { importEbKey } from '../supabase/functions/_shared/eb-jwt.ts'
import { createUser, freshDb } from '../engine/tests/harness.ts'
import { main, parsePoolerUrl } from '../scripts/setup.ts'
import { loadInstance } from '../scripts/instance.ts'
import { STARTER_CATEGORIES } from '../scripts/lib/setup/bootstrap.ts'
import { validateSetup } from '../scripts/lib/setup/config.ts'
import { nodeOk } from '../scripts/lib/setup/doctor.ts'
import { createAuthUser, ebKeySecret, envFileNames, newPassword, upsertEnvFile } from '../scripts/lib/setup/secrets.ts'
import { addVaultShim, captureIo, REPO, scratchCheckout, writeJson } from './setup-helpers.ts'

const SOLO = {
  appName: 'Every Euro',
  workerName: 'every-euro',
  workersSubdomain: 'alice-example',
  contactEmail: 'alice@example.org',
  supabaseProjectRef: 'abcdefghijklmnopqrst',
  supabasePublishableKey: 'sb_publishable_test_key',
  members: [{ slot: 1, displayName: 'Alice', email: 'alice@example.test' }],
  budgets: [{ name: 'Alice', currency: 'EUR', memberSlots: [1], starterCategories: true }],
}

describe('setup.local.json', () => {
  test('the example in the repo is the shape, and is refused until filled in', () => {
    const example = JSON.parse(readFileSync(join(REPO, 'setup.example.json'), 'utf8'))
    const { config, problems } = validateSetup(example)
    expect(config).toBeNull()
    expect(problems).toEqual([
      expect.stringMatching(/^workersSubdomain/), expect.stringMatching(/^supabaseProjectRef/), expect.stringMatching(/^supabasePublishableKey/),
    ])
    expect(validateSetup({ ...example, ...SOLO }).problems).toEqual([])
    const omitted = validateSetup({
      ...SOLO,
      budgets: [{ name: 'Alice', currency: 'EUR', memberSlots: [1] }],
    })
    expect(omitted.config?.budgets[0]?.starterCategories).toBe(true)
    const explicitFalse = validateSetup({
      ...SOLO,
      budgets: [{ name: 'Alice', currency: 'EUR', memberSlots: [1], starterCategories: false }],
    })
    expect(explicitFalse.config?.budgets[0]?.starterCategories).toBe(false)
  })

  test('every problem at once, in plain sentences', () => {
    const { problems } = validateSetup({
      ...SOLO, appOrigin: 'https://budget.example.org', supabasePublishableKey: 'sb_secret_xyz',
      members: [{ slot: 1, displayName: 'Alice', email: 'a@example.test' }, { slot: 1, displayName: '', email: 'a@example.test' },
        { slot: 7, displayName: 'C', email: 'nope' }],
      budgets: [{ name: 'Home', currency: 'euro', memberSlots: [1, 9] }, { name: 'home', currency: 'EUR', memberSlots: [1] }],
      extra: true,
    })
    expect(problems).toEqual([
      'unknown key extra',
      'give exactly one of workersSubdomain (your <name>.workers.dev subdomain) or appOrigin (a custom domain)',
      expect.stringMatching(/^supabasePublishableKey must be/),
      'members[1].displayName must be 1–40 letters, digits, spaces or simple punctuation',
      'members[2].slot must be 1, 2, 3 or 4',
      'members[2].email must be the address they will sign in with',
      'slot 1 is used twice',
      'the email a@example.test is used twice',
      'budgets[0].currency must be a three-letter code such as EUR, GBP or USD',
      'budgets[0].memberSlots must list the slots of members above, each once',
      'two budgets are named home',
      'C belongs to no budget',
    ])
  })
})

describe('init', () => {
  let root: string
  beforeAll(() => {
    root = scratchCheckout()
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  test('a missing or invalid file is explained and nothing is written', async () => {
    const io = captureIo(null)
    expect(await main(['init', '--config', 'setup.local.json'], root, io)).toBe(1)
    expect(io.text()).toContain('not found; copy setup.example.json')
    writeJson(root, 'setup.local.json', { ...SOLO, supabaseProjectRef: 'short' })
    expect(await main(['init', '--config', 'setup.local.json'], root, io)).toBe(1)
    expect(io.text()).toContain('supabaseProjectRef must be the 20-character project ref')
    expect(JSON.parse(readFileSync(join(root, 'instance.json'), 'utf8')).supabaseUrl).toBe('https://your-project-ref.supabase.co')
  })

  test('writes instance.json and every copy; the result is deployable; a re-run writes nothing', async () => {
    writeJson(root, 'setup.local.json', SOLO)
    const io = captureIo(null)
    expect(await main(['init', '--config', 'setup.local.json'], root, io), io.text()).toBe(0)
    expect(JSON.parse(readFileSync(join(root, 'instance.json'), 'utf8'))).toEqual({
      appName: 'Every Euro', appOrigin: 'https://every-euro.alice-example.workers.dev', formerOrigins: [],
      supabaseUrl: 'https://abcdefghijklmnopqrst.supabase.co', supabasePublishableKey: 'sb_publishable_test_key',
      workerName: 'every-euro', contactEmail: 'alice@example.org',
    })
    expect(readFileSync(join(root, 'supabase/config.toml'), 'utf8')).toContain('site_url = "https://every-euro.alice-example.workers.dev"')
    expect(readFileSync(join(root, 'app/public/privacy.html'), 'utf8')).toContain('mailto:alice@example.org')
    expect(io.text()).toContain('deployable')
    const again = captureIo(null)
    expect(await main(['init', '--config', 'setup.local.json'], root, again)).toBe(0)
    expect(again.stdout.filter((l) => l.startsWith('wrote ') && l !== 'wrote instance.json\n')).toEqual([])
  })
})

describe('bootstrap, vault and eb-key against the migrations', () => {
  let db: PGlite
  let root: string
  beforeAll(async () => {
    db = await freshDb()
    await addVaultShim(db)
    root = scratchCheckout()
    writeJson(root, 'setup.local.json', SOLO)
    expect(await main(['init', '--config', 'setup.local.json'], root, captureIo(null))).toBe(0)
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  test('without logins or a service key it says what to do and changes nothing', async () => {
    const io = captureIo(db)
    expect(await main(['bootstrap', '--config', 'setup.local.json', '--db-env', 'SETUP_DB_URL'], root, io)).toBe(1)
    expect(io.text()).toContain('no login yet for alice@example.test')
    expect(io.text()).toContain('scripts/setup-secrets.sh db again')
    expect((await db.query(`select 1 from public.budgets`)).rows).toEqual([])
  })

  test('the database URL comes only from the environment variable named', async () => {
    const io = captureIo(db)
    expect(await main(['bootstrap', '--config', 'setup.local.json', '--db-env', 'postgresql://x'], root, io)).toBe(2)
    const unset = captureIo(db, { env: {} })
    expect(await main(['bootstrap', '--config', 'setup.local.json', '--db-env', 'SETUP_DB_URL'], root, unset)).toBe(1)
    expect(unset.text()).toContain('SETUP_DB_URL is not set')
  })

  test('with SUPABASE_SERVICE_ROLE_KEY: creates the login, writes its password to a mode-600 file only, then bootstraps', async () => {
    const requests: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = []
    const fakeAuth = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { email: string }
      requests.push({ url, headers: init.headers as Record<string, string>, body })
      const id = await createUser(db, body.email)
      return new Response(JSON.stringify({ id }), { status: 200 })
    }) as unknown as typeof fetch
    const io = captureIo(db, { fetch: fakeAuth, env: { SETUP_DB_URL: 'postgresql://x', SUPABASE_SERVICE_ROLE_KEY: 'service-role-test-key' } })
    expect(await main(['bootstrap', '--config', 'setup.local.json', '--db-env', 'SETUP_DB_URL'], root, io), io.text()).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0]!.url).toBe('https://abcdefghijklmnopqrst.supabase.co/auth/v1/admin/users')
    expect(requests[0]!.headers.apikey).toBe('service-role-test-key')
    expect(requests[0]!.body).toMatchObject({ email: 'alice@example.test', email_confirm: true, user_metadata: { display_name: 'Alice' } })
    const password = requests[0]!.body.password as string
    expect(password).toMatch(/^[A-Za-z0-9]{20}$/)
    const creds = join(root, 'setup.credentials.local.txt')
    expect(statSync(creds).mode & 0o777).toBe(0o600)
    expect(readFileSync(creds, 'utf8')).toContain(`alice@example.test\t${password}\n`)
    expect(io.text()).not.toContain(password)
    expect(io.text()).not.toContain('service-role-test-key')
    expect(io.text()).toContain(`Alice (EUR): Alice (slot 1); ${STARTER_CATEGORIES.flatMap((g) => g.categories).length} categories`)
  })

  test('vault stores both secrets in Vault and CRON_SECRET in a mode-600 env file; nothing is printed', async () => {
    const secret = 'c'.repeat(48)
    const io = captureIo(db, { env: { SETUP_DB_URL: 'postgresql://x', CRON_SECRET: secret } })
    expect(await main(['vault', '--db-env', 'SETUP_DB_URL', '--secret-env', 'CRON_SECRET'], root, io), io.text()).toBe(0)
    expect((await db.query(`select name, secret from vault.secrets order by name`)).rows).toEqual([
      { name: 'cron_secret', secret }, { name: 'project_url', secret: 'https://abcdefghijklmnopqrst.supabase.co' },
    ])
    const env = join(root, 'supabase/.env.secrets')
    expect(statSync(env).mode & 0o777).toBe(0o600)
    expect(readFileSync(env, 'utf8')).toBe(`CRON_SECRET=${secret}\n`)
    expect(io.text()).not.toContain(secret)
    // a second run without --secret-env makes a new random one and updates in place
    expect(await main(['vault', '--db-env', 'SETUP_DB_URL'], root, captureIo(db))).toBe(0)
    const { rows } = await db.query<{ n: number; secret: string }>(`select count(*)::int as n, max(secret) as secret from vault.secrets where name = 'cron_secret'`)
    expect(rows[0]!.n).toBe(1)
    expect(rows[0]!.secret).toMatch(/^[0-9a-f]{64}$/)
    expect(readFileSync(env, 'utf8')).toBe(`CRON_SECRET=${rows[0]!.secret}\n`)
  })

  test('eb-key: a PKCS#1 or PKCS#8 PEM becomes base64 PKCS#8 that importEbKey() accepts, next to the other secrets', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pem = join(root, 'alice.pem')
    writeFileSync(pem, privateKey.export({ type: 'pkcs1', format: 'pem' }))
    const io = captureIo(null)
    expect(await main(['eb-key', '--slot', '1', '--pem', pem], root, io), io.text()).toBe(0)
    const env = join(root, 'supabase/.env.secrets')
    expect(envFileNames(env)).toEqual(['CRON_SECRET', 'EB_PRIVATE_KEY_1_B64'])
    const value = /EB_PRIVATE_KEY_1_B64=(.+)/.exec(readFileSync(env, 'utf8'))![1]!
    await expect(importEbKey(value)).resolves.toBeTruthy()
    expect(io.text()).not.toContain(value)
    expect(await main(['eb-key', '--slot', '5', '--pem', pem], root, captureIo(null))).toBe(2)
    writeFileSync(pem, 'not a key')
    const bad = captureIo(null)
    expect(await main(['eb-key', '--slot', '1', '--pem', pem], root, bad)).toBe(1)
    expect(bad.text()).toContain('not an unencrypted PEM private key')
  })
})

describe('secrets helpers', () => {
  test('upsertEnvFile keeps other lines, replaces in place, refuses odd names and multi-line values', () => {
    const root = scratchCheckout()
    try {
      const path = join(root, 'env')
      writeFileSync(path, '# comment\nA=1\nB=2\n', { mode: 0o644 })
      upsertEnvFile(path, { B: 'two', C: 'three' })
      expect(readFileSync(path, 'utf8')).toBe('# comment\nA=1\nB=two\nC=three\n')
      expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(() => upsertEnvFile(path, { 'bad-name': 'x' })).toThrow(/not a secret name/)
      expect(() => upsertEnvFile(path, { D: 'a\nE=b' })).toThrow(/spans lines/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('ebKeySecret refuses non-RSA keys; passwords are 20 characters without look-alikes', () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    expect(() => ebKeySecret(privateKey.export({ type: 'pkcs8', format: 'pem' }) as string)).toThrow(/not RSA/)
    const p = newPassword()
    expect(p).toMatch(/^[A-HJ-NP-Za-km-z2-9]{20}$/)
    expect(newPassword()).not.toBe(p)
    // config.toml's password_requirements: upper, lower and a digit in every one
    for (let i = 0; i < 500; i++) expect(newPassword()).toMatch(/^(?=.*[A-Z])(?=.*[a-z])(?=.*[0-9])/)
  })

  test('createAuthUser reports the API\'s refusal without echoing the key', async () => {
    const refuse = (async () => new Response(JSON.stringify({ error_code: 'email_exists' }), { status: 422 })) as unknown as typeof fetch
    await expect(createAuthUser('https://abcdefghijklmnopqrst.supabase.co', 'k-secret', 'a@example.test', 'p', 'A', refuse))
      .rejects.toThrow(/^the Auth Admin API refused to create a@example\.test: HTTP 422 \(email_exists\)$/)
  })
})

describe('doctor', () => {
  test('node versions', () => {
    expect(nodeOk('v22.17.0')).toBe(false)
    expect(nodeOk('v22.18.0')).toBe(true)
    expect(nodeOk('v24.1.0')).toBe(true)
  })

  test('--offline on the template: things to do, nothing failing', async () => {
    const root = scratchCheckout()
    try {
      const io = captureIo(null)
      expect(await main(['doctor', '--offline'], root, io), io.text()).toBe(0)
      expect(io.text()).toContain('todo  instance.json is the template')
      expect(io.text()).toContain('todo  setup.local.json: copy setup.example.json')
      expect(io.text()).toMatch(/0 failing/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('--offline fails on a secret file others can read, and on drifted copies', async () => {
    const root = scratchCheckout()
    try {
      writeJson(root, 'setup.local.json', SOLO)
      expect(await main(['init', '--config', 'setup.local.json'], root, captureIo(null))).toBe(0)
      writeFileSync(join(root, 'supabase/.env.secrets'), 'CRON_SECRET=x\n', { mode: 0o644 })
      writeFileSync(join(root, 'wrangler.jsonc'), readFileSync(join(root, 'wrangler.jsonc'), 'utf8').replace('"every-euro"', '"other"'))
      const io = captureIo(null)
      expect(await main(['doctor', '--offline'], root, io)).toBe(1)
      expect(io.text()).toContain('FAIL  supabase/.env.secrets is readable by others')
      expect(io.text()).toContain('FAIL  wrangler.jsonc has name other')
      expect(io.text()).not.toContain('CRON_SECRET=x')
      expect(existsSync(join(root, 'setup.credentials.local.txt'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('db-env and t212-key (the secrets scripts/setup-secrets.sh asks for)', () => {
  let root: string
  let cfg: string
  beforeAll(async () => {
    root = scratchCheckout()
    cfg = mkdtempSync(join(tmpdir(), 'every-euro-cfg-'))
    writeJson(root, 'setup.local.json', SOLO)
    expect(await main(['init', '--config', 'setup.local.json'], root, captureIo(null))).toBe(0)
  })
  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
    rmSync(cfg, { recursive: true, force: true })
  })
  const HOST = 'aws-0-eu-west-1.pooler.supabase.com'
  const POOLER = `postgresql://postgres.abcdefghijklmnopqrst:[YOUR-PASSWORD]@${HOST}:5432/postgres`
  // setup-secrets.sh runs against this checkout, whose instance.json may name a real project
  const OWN_REF = /^https:\/\/([a-z0-9]{20})\.supabase\.co$/.exec(loadInstance().supabaseUrl)?.[1] ?? 'abcdefghijklmnopqrst'
  const OWN_POOLER = POOLER.replace('abcdefghijklmnopqrst', OWN_REF)
  const PASSWORD = 'p@ss/w:rd#1$x%'

  test('db-env writes the setup URL and the CLI password to a mode-600 file outside the repo, printing names only', async () => {
    const io = captureIo(null, { env: { XDG_CONFIG_HOME: cfg, SUPABASE_DB_PASSWORD: PASSWORD, SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_test' } })
    expect(await main(['db-env', '--pooler-url', POOLER], root, io), io.text()).toBe(0)
    const path = join(cfg, 'every-euro/setup.env')
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(statSync(join(cfg, 'every-euro')).mode & 0o777).toBe(0o700)
    expect(io.text()).toContain('SETUP_DB_URL, SUPABASE_DB_PASSWORD, SUPABASE_SERVICE_ROLE_KEY written to')
    expect(io.text()).toContain('TLS: encrypted but the server is not verified')
    expect(io.text()).not.toContain('p@ss')
    expect(io.text()).not.toContain('sb_secret_test')
    const env = parseEnv(readFileSync(path, 'utf8'))
    expect(env.SUPABASE_DB_PASSWORD).toBe(PASSWORD)
    const url = new URL(env.SETUP_DB_URL!)
    expect(url.username).toBe('postgres.abcdefghijklmnopqrst')
    expect(decodeURIComponent(url.password)).toBe(PASSWORD)
    expect(url.host).toBe(`${HOST}:5432`)
    expect(url.search).toBe('?uselibpqcompat=true&sslmode=require')
    // node --env-file and a POSIX shell read the same values
    const viaNode = execFileSync(process.execPath, [`--env-file=${path}`, '-e', 'process.stdout.write(process.env.SUPABASE_DB_PASSWORD)'])
    expect(viaNode.toString()).toBe(PASSWORD)
    const viaShell = execFileSync('sh', ['-c', `set -a; . "${path}"; printf %s "$SUPABASE_DB_PASSWORD"`])
    expect(viaShell.toString()).toBe(PASSWORD)
  })

  test('db-env verifies the server once the Supabase CA certificate is saved', async () => {
    writeFileSync(join(cfg, 'every-euro/supabase-ca.crt'), 'not read by this test\n')
    const io = captureIo(null, { env: { XDG_CONFIG_HOME: cfg, SUPABASE_DB_PASSWORD: 'letters1234' } })
    expect(await main(['db-env', '--pooler-url', POOLER], root, io)).toBe(0)
    const env = parseEnv(readFileSync(join(cfg, 'every-euro/setup.env'), 'utf8'))
    expect(env.SETUP_DB_URL).toContain('sslmode=verify-full&sslrootcert=')
    expect(env.SUPABASE_SERVICE_ROLE_KEY).toBeUndefined()
    rmSync(join(cfg, 'every-euro/supabase-ca.crt'))
  })

  test('db-env needs no instance.json yet, and refuses another project, a missing password, a quote and a file inside the repo', async () => {
    const template = scratchCheckout()
    try {
      const io = captureIo(null, { env: { XDG_CONFIG_HOME: cfg, SUPABASE_DB_PASSWORD: 'letters1234' } })
      expect(await main(['db-env', '--pooler-url', POOLER], template, io), io.text()).toBe(0)
      const other = captureIo(null, { env: { XDG_CONFIG_HOME: cfg, SUPABASE_DB_PASSWORD: 'letters1234' } })
      expect(await main(['db-env', '--pooler-url', POOLER.replace('abcdefghijklmnopqrst', 'zyxwvutsrqponmlkjihg')], root, other)).toBe(1)
      expect(other.text()).toContain('this pooler string is for project zyxwvutsrqponmlkjihg')
    } finally {
      rmSync(template, { recursive: true, force: true })
    }
    const none = captureIo(null, { env: { XDG_CONFIG_HOME: cfg } })
    expect(await main(['db-env', '--pooler-url', POOLER], root, none)).toBe(1)
    expect(none.text()).toContain('scripts/setup-secrets.sh db')
    const quote = captureIo(null, { env: { XDG_CONFIG_HOME: cfg, SUPABASE_DB_PASSWORD: "it's" } })
    expect(await main(['db-env', '--pooler-url', POOLER], root, quote)).toBe(1)
    expect(quote.text()).toContain('letters and digits')
    expect(quote.text()).not.toContain("it's")
    expect(await main(['db-env'], root, captureIo(null, { env: { SUPABASE_DB_PASSWORD: 'x' } }))).toBe(2)
    const inside = captureIo(null, { env: { XDG_CONFIG_HOME: cfg, SUPABASE_DB_PASSWORD: 'x' } })
    expect(await main(['db-env', '--pooler-url', POOLER, '--out', join(root, 'setup.env')], root, inside)).toBe(1)
    expect(existsSync(join(root, 'setup.env'))).toBe(false)
  })

  test('t212-key puts the key and secret of a slot next to the other secrets', async () => {
    upsertEnvFile(join(root, 'supabase/.env.secrets'), { CRON_SECRET: 'c'.repeat(64) })
    const io = captureIo(null, { env: { T212_API_KEY: 'key-value', T212_API_SECRET: 'secret-value' } })
    expect(await main(['t212-key', '--slot', '2'], root, io)).toBe(0)
    expect(io.text()).toContain('T212_2_KEY and T212_2_SECRET written')
    expect(io.text()).not.toContain('key-value')
    expect(envFileNames(join(root, 'supabase/.env.secrets'))).toEqual(['CRON_SECRET', 'T212_2_KEY', 'T212_2_SECRET'])
    const missing = captureIo(null, { env: { T212_API_KEY: 'k' } })
    expect(await main(['t212-key', '--slot', '1'], root, missing)).toBe(1)
    expect(await main(['t212-key', '--slot', '5'], root, captureIo(null))).toBe(2)
  })

  test('the pooler string: the session pooler only, without a password', () => {
    expect(parsePoolerUrl(POOLER)).toEqual({ ref: 'abcdefghijklmnopqrst', host: HOST })
    expect(parsePoolerUrl(POOLER.replace(':5432', ':6543'))).toContain('not the session pooler')
    expect(parsePoolerUrl(POOLER.replace('[YOUR-PASSWORD]', 'hunter2hunter2'))).toContain('leave the password out')
    expect(parsePoolerUrl('postgresql://postgres:[YOUR-PASSWORD]@db.abcdefghijklmnopqrst.supabase.co:5432/postgres')).toContain('postgres.<project ref>')
    expect(parsePoolerUrl('aws-0-eu-west-1.pooler.supabase.com')).toContain('not')
  })

  test('scripts/setup-secrets.sh reads without echo and hands the value over in the environment', () => {
    const out = mkdtempSync(join(tmpdir(), 'every-euro-cfg-'))
    try {
      const r = spawnSync('bash', [join(REPO, 'scripts/setup-secrets.sh'), 'db', OWN_POOLER], {
        input: 'typed-password\n\n', env: { ...process.env, XDG_CONFIG_HOME: out }, encoding: 'utf8',
      })
      expect(r.status, r.stderr).toBe(0)
      expect(r.stderr).toContain('Database password')
      expect(r.stdout + r.stderr).not.toContain('typed-password')
      expect(envFileNames(join(out, 'every-euro/setup.env'))).toEqual(['SETUP_DB_URL', 'SUPABASE_DB_PASSWORD'])
      // without the string it asks for it first (shown: it is not a secret)
      rmSync(join(out, 'every-euro'), { recursive: true, force: true })
      const asked = spawnSync('bash', [join(REPO, 'scripts/setup-secrets.sh'), 'db'], {
        input: `${OWN_POOLER}\ntyped-password\n\n`, env: { ...process.env, XDG_CONFIG_HOME: out }, encoding: 'utf8',
      })
      expect(asked.status, asked.stderr).toBe(0)
      expect(asked.stderr).toContain('Session pooler connection string')
      expect(envFileNames(join(out, 'every-euro/setup.env'))).toEqual(['SETUP_DB_URL', 'SUPABASE_DB_PASSWORD'])
      // a wrong string is refused before any password is asked for
      const wrong = spawnSync('bash', [join(REPO, 'scripts/setup-secrets.sh'), 'db', OWN_POOLER.replace(':5432', ':6543')], {
        input: 'typed-password\n\n', env: { ...process.env, XDG_CONFIG_HOME: out }, encoding: 'utf8',
      })
      expect(wrong.status).toBe(1)
      expect(wrong.stderr).toContain('not the session pooler')
      expect(wrong.stderr).not.toContain('Database password')
    } finally {
      rmSync(out, { recursive: true, force: true })
    }
    const usage = spawnSync('bash', [join(REPO, 'scripts/setup-secrets.sh'), 'nope'], { encoding: 'utf8' })
    expect(usage.status).toBe(2)
  })

  test('scripts/with-setup-env.sh gives one command the values, prints none, and refuses a file others can read', async () => {
    const home = mkdtempSync(join(tmpdir(), 'every-euro-cfg-'))
    try {
      const env = { ...process.env, XDG_CONFIG_HOME: home }
      const probe = join(home, 'probe.mjs')
      writeFileSync(probe, "if (process.env.SUPABASE_DB_PASSWORD === 'letters1234') console.log('matched')\n")
      const wrap = (...args: string[]) => spawnSync('bash', [join(REPO, 'scripts/with-setup-env.sh'), ...args], { env, encoding: 'utf8' })
      const run = () => wrap('node', probe)
      // a shell, env or node -e could print the values, so only node <script> and npx supabase run
      for (const args of [['sh', '-c', 'echo $SUPABASE_DB_PASSWORD'], ['env'], ['printenv', 'SETUP_DB_URL'], ['node', '-e', '1'],
        ['node', '--print', '1'], ['npx', 'cowsay'], ['npx', '--yes', 'other']]) {
        expect(wrap(...args).status).toBe(2)
      }
      expect(run().status).toBe(1)
      expect(run().stderr).toContain('setup-secrets.sh db')
      const io = captureIo(null, { env: { XDG_CONFIG_HOME: home, SUPABASE_DB_PASSWORD: 'letters1234' } })
      expect(await main(['db-env', '--pooler-url', POOLER], root, io)).toBe(0)
      const ok = run()
      expect(ok.stdout).toBe('matched\n')
      expect(ok.stderr).not.toContain('letters1234')
      chmodSync(join(home, 'every-euro/setup.env'), 0o644)
      expect(run().stderr).toContain('readable by others')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
