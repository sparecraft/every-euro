// The setup CLI (SETUP.md; docs/self-host.md). A coding agent or a person runs it; secrets reach
// it through files and environment variables named on the command line, never as arguments, and
// it never prints one.
//
//   node scripts/setup.ts init      --config setup.local.json
//       checks setup.local.json, writes instance.json and regenerates every copy of it
//   node scripts/setup.ts bootstrap --config setup.local.json --db-env SETUP_DB_URL [--starter-categories]
//       as postgres (the database URL in the environment variable named): the members' profiles
//       and slots, the budgets, memberships and first-login flags; idempotent. With
//       SUPABASE_SERVICE_ROLE_KEY set, it first creates missing logins through the Auth Admin API
//       and writes their first passwords to setup.credentials.local.txt (mode 600)
//   node scripts/setup.ts vault     --db-env SETUP_DB_URL [--secret-env CRON_SECRET]
//       the pg_cron jobs' Vault secrets cron_secret and project_url; CRON_SECRET (from the
//       variable named, else a new random one) also into supabase/.env.secrets (mode 600)
//   node scripts/setup.ts eb-key    --slot <1-4> --pem <path to the .pem>
//       a member's Enable Banking key as EB_PRIVATE_KEY_<slot>_B64 in supabase/.env.secrets
//   node scripts/setup.ts db-env    --pooler-url <session pooler string, no password>
//       the setup's database access, from SUPABASE_DB_PASSWORD (and SUPABASE_SERVICE_ROLE_KEY if
//       set), into ~/.config/every-euro/setup.env (mode 600): SETUP_DB_URL for the commands above,
//       SUPABASE_DB_PASSWORD for the Supabase CLI. scripts/setup-secrets.sh db asks for both
//       without showing them and runs this; it needs nothing else set up first
//   node scripts/setup.ts t212-key  --slot <1-4>
//       a member's Trading 212 API key and secret, from T212_API_KEY and T212_API_SECRET, as T212_<slot>_KEY
//       and T212_<slot>_SECRET in supabase/.env.secrets (scripts/setup-secrets.sh t212 asks for them)
//   node scripts/setup.ts doctor    [--offline | --live [--db-env SETUP_DB_URL]]
//       where the setup stands
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { deployProblems, loadInstance, ROOT, writeDerived } from './instance.ts'
import { missingLogins, runBootstrap, type Queryable } from './lib/setup/bootstrap.ts'
import { instanceFrom, validateSetup, type SetupConfig } from './lib/setup/config.ts'
import { commandOnPath, doctor, formatChecks } from './lib/setup/doctor.ts'
import {
  appendCredential, configDir, createAuthUser, CREDENTIALS, ebKeySecret, ENV_SECRETS, newPassword, upsertEnvFile, writeSecretEnv,
} from './lib/setup/secrets.ts'

export interface Io {
  out: (s: string) => void
  err: (s: string) => void
  env: Record<string, string | undefined>
  fetch: typeof fetch
  /** Opens a database connection from a URL (node-pg by default; tests pass PGlite). */
  connect: (url: string) => Promise<Queryable & { end(): Promise<void> }>
}

const USAGE = `usage:
  node scripts/setup.ts init      --config setup.local.json
  node scripts/setup.ts bootstrap --config setup.local.json --db-env SETUP_DB_URL [--starter-categories]
  node scripts/setup.ts vault     --db-env SETUP_DB_URL [--secret-env CRON_SECRET]
  node scripts/setup.ts eb-key    --slot <1-4> --pem <path>
  node scripts/setup.ts db-env    --pooler-url <string>         (scripts/setup-secrets.sh db '<string>')
  node scripts/setup.ts t212-key  --slot <1-4>                  (scripts/setup-secrets.sh t212 <slot>)
  node scripts/setup.ts doctor    [--offline | --live [--db-env SETUP_DB_URL]]`

class UsageError extends Error {}

function flags(args: string[], known: Record<string, 'value' | 'switch'>): Record<string, string | true> {
  const out: Record<string, string | true> = {}
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    const kind = known[a]
    if (!kind) throw new UsageError(`unknown option ${a}`)
    if (kind === 'switch') out[a] = true
    else {
      const v = args[++i]
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`)
      out[a] = v
    }
  }
  return out
}

function readConfig(root: string, path: string): SetupConfig {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(join(root, path), 'utf8'))
  } catch (e) {
    throw new Error(`${path}: ${(e as NodeJS.ErrnoException).code === 'ENOENT' ? 'not found; copy setup.example.json to it' : 'not valid JSON'}`)
  }
  const { config, problems } = validateSetup(raw)
  if (!config) throw new Error(`${path} needs fixing:\n${problems.map((p) => `  - ${p}`).join('\n')}`)
  return config
}

/** The database URL from the environment variable named by --db-env; never from an argument. */
function dbUrl(io: Io, name: string | true | undefined): string {
  if (typeof name !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(name)) {
    throw new UsageError('--db-env names the environment variable holding the database URL, e.g. --db-env SETUP_DB_URL')
  }
  const url = io.env[name]
  if (!url) {
    throw new Error(`the environment variable ${name} is not set: run this through scripts/with-setup-env.sh, after the person has run `
      + 'scripts/setup-secrets.sh db in their own terminal (SETUP.md "Before you start")')
  }
  if (!/^postgres(ql)?:\/\//.test(url)) throw new Error(`${name} does not hold a postgresql:// URL`)
  return url
}

async function withDb<T>(io: Io, url: string, fn: (q: Queryable) => Promise<T>): Promise<T> {
  const db = await io.connect(url)
  try {
    return await fn(db)
  } finally {
    await db.end()
  }
}

// init ---------------------------------------------------------------------------------------------

function init(root: string, args: string[], io: Io): number {
  const f = flags(args, { '--config': 'value' })
  const config = readConfig(root, (f['--config'] as string | undefined) ?? 'setup.local.json')
  let current
  try {
    current = loadInstance(root)
  } catch {
    current = undefined
  }
  const instance = instanceFrom(config, current)
  writeFileSync(join(root, 'instance.json'), `${JSON.stringify(instance, null, 2)}\n`)
  io.out('wrote instance.json\n')
  for (const p of writeDerived(instance, root)) io.out(`wrote ${p}\n`)
  const problems = deployProblems(instance, root)
  if (problems.length > 0) {
    for (const p of problems) io.err(`instance: ${p}\n`)
    return 1
  }
  io.out(`instance: ${instance.appOrigin} on ${instance.supabaseUrl}, deployable\n`)
  io.out('Next (SETUP.md "Core setup" steps 4 to 10): supabase link, db push and config push; setup.ts vault; secrets set and '
    + 'functions deploy; setup.ts bootstrap; commit; npm run deploy; setup.ts doctor --live.\n')
  return 0
}

// bootstrap ----------------------------------------------------------------------------------------

async function bootstrap(root: string, args: string[], io: Io): Promise<number> {
  const f = flags(args, { '--config': 'value', '--db-env': 'value', '--starter-categories': 'switch' })
  const config = readConfig(root, (f['--config'] as string | undefined) ?? 'setup.local.json')
  const url = dbUrl(io, f['--db-env'])
  const instance = instanceFrom(config)
  return withDb(io, url, async (db) => {
    const missing = await missingLogins(db, config.members.map((m) => m.email))
    if (missing.length > 0) {
      const key = io.env.SUPABASE_SERVICE_ROLE_KEY
      if (!key) {
        io.err(`no login yet for ${missing.join(', ')}.\n`
          + 'Either create each one in the Supabase dashboard (Authentication → Users → Add user, "Auto Confirm User" on)\n'
          + 'or have the person run scripts/setup-secrets.sh db again in their own terminal, this time giving the service role key\n'
          + '(never in a chat), and run bootstrap again through scripts/with-setup-env.sh.\n')
        return 1
      }
      for (const email of missing) {
        const member = config.members.find((m) => m.email === email)!
        const password = newPassword()
        await createAuthUser(instance.supabaseUrl, key, email, password, member.displayName, io.fetch)
        appendCredential(join(root, CREDENTIALS), instance.appOrigin, email, password)
        io.out(`created the login for ${member.displayName}; first password in ${CREDENTIALS} (mode 600)\n`)
      }
    }
    const rows = await runBootstrap(db, {
      members: config.members, budgets: config.budgets, starterCategories: f['--starter-categories'] === true,
    })
    io.out('Budgets now:\n')
    for (const r of rows) io.out(`  ${r.budget} (${r.currency}): ${r.members}; ${r.categories} categories\n`)
    if (existsSync(join(root, CREDENTIALS))) {
      io.out(`Hand each first password in ${CREDENTIALS} to its person in private, then delete the file.\n`)
    }
    return 0
  })
}

// vault --------------------------------------------------------------------------------------------

async function vault(root: string, args: string[], io: Io): Promise<number> {
  const f = flags(args, { '--db-env': 'value', '--secret-env': 'value' })
  const url = dbUrl(io, f['--db-env'])
  const instance = loadInstance(root)
  if (deployProblems(instance, root).length > 0) {
    io.err('instance.json is still the template: run node scripts/setup.ts init first\n')
    return 1
  }
  const secretEnv = f['--secret-env']
  let secret: string
  if (typeof secretEnv === 'string') {
    if (!/^[A-Z][A-Z0-9_]*$/.test(secretEnv)) throw new UsageError('--secret-env names an environment variable, e.g. --secret-env CRON_SECRET')
    const v = io.env[secretEnv]
    if (!v || v.length < 32) {
      io.err(`${secretEnv} is not set or shorter than 32 characters\n`)
      return 1
    }
    secret = v
  } else {
    secret = randomBytes(32).toString('hex')
  }
  await withDb(io, url, async (db) => {
    await db.query('begin')
    try {
      for (const [name, value] of [['cron_secret', secret], ['project_url', instance.supabaseUrl]] as const) {
        const { rows } = await db.query<{ id: string }>(`select id from vault.secrets where name = $1`, [name])
        if (rows[0]) await db.query(`select vault.update_secret($1, $2)`, [rows[0].id, value])
        else await db.query(`select vault.create_secret($1, $2)`, [value, name])
      }
      await db.query('commit')
    } catch (e) {
      await db.query('rollback')
      throw e
    }
  })
  upsertEnvFile(join(root, ENV_SECRETS), { CRON_SECRET: secret })
  io.out(`Vault: cron_secret and project_url stored. CRON_SECRET written to ${ENV_SECRETS} (mode 600).\n`)
  io.out(`Next: npx supabase secrets set --env-file ${ENV_SECRETS}\n`)
  return 0
}

// eb-key -------------------------------------------------------------------------------------------

function ebKey(root: string, args: string[], io: Io): number {
  const f = flags(args, { '--slot': 'value', '--pem': 'value' })
  const slot = Number(f['--slot'])
  if (!Number.isInteger(slot) || slot < 1 || slot > 4) throw new UsageError('--slot is the member\'s slot, 1 to 4')
  const pemPath = f['--pem']
  if (typeof pemPath !== 'string') throw new UsageError('--pem is the path of the .pem file Enable Banking gave you')
  let pem: string
  try {
    pem = readFileSync(pemPath, 'utf8')
  } catch {
    io.err(`cannot read ${pemPath}\n`)
    return 1
  }
  const name = `EB_PRIVATE_KEY_${slot}_B64`
  upsertEnvFile(join(root, ENV_SECRETS), { [name]: ebKeySecret(pem) })
  io.out(`${name} written to ${ENV_SECRETS} (mode 600). Next: npx supabase secrets set --env-file ${ENV_SECRETS}\n`)
  io.out('Keep the .pem somewhere safe outside this repository (a password manager), or delete it: the secret is enough.\n')
  return 0
}

// db-env -------------------------------------------------------------------------------------------

/** The file db-env writes and the other commands read through node --env-file. */
export function setupEnvPath(env: Record<string, string | undefined>): string {
  return `${configDir(env)}/setup.env`
}

/**
 * The dashboard's session pooler string (Connect → Session pooler), password left as
 * [YOUR-PASSWORD]: postgresql://postgres.<ref>:[YOUR-PASSWORD]@<host>:5432/postgres. Not a secret.
 */
export function parsePoolerUrl(text: string): { ref: string; host: string } | string {
  let url: URL
  try {
    url = new URL(text.trim())
  } catch {
    return 'that is not a connection string; copy the Session pooler one from the dashboard (Connect)'
  }
  if (!/^postgres(ql)?:$/.test(url.protocol)) return 'that is not a postgresql:// connection string'
  const ref = /^postgres\.([a-z0-9]{20})$/.exec(decodeURIComponent(url.username))?.[1]
  if (!ref) return 'the user should be postgres.<project ref>: copy the Session pooler string, not the direct connection'
  if (url.port !== '5432') return `port ${url.port || 'none'} is not the session pooler's 5432: choose Session pooler, not Transaction pooler`
  if (url.password && decodeURIComponent(url.password) !== '[YOUR-PASSWORD]') {
    return 'leave the password out of the string (keep [YOUR-PASSWORD]); the script asks for it separately'
  }
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(url.hostname)) return 'the host does not look like a pooler address'
  return { ref, host: url.hostname }
}

function dbEnv(root: string, args: string[], io: Io): number {
  const f = flags(args, { '--pooler-url': 'value', '--out': 'value', '--check-only': 'switch' })
  if (typeof f['--pooler-url'] !== 'string') {
    throw new UsageError('--pooler-url is the Session pooler connection string from the dashboard (Connect), password left as [YOUR-PASSWORD]')
  }
  const pooler = parsePoolerUrl(f['--pooler-url'])
  if (typeof pooler === 'string') {
    io.err(`${pooler}\n`)
    return 1
  }
  const { ref, host } = pooler
  let current: string | null = null
  try {
    current = loadInstance(root).supabaseUrl
  } catch {
    // no instance.json yet: nothing to compare with
  }
  if (current && !current.includes('your-project-ref') && current !== `https://${ref}.supabase.co`) {
    io.err(`instance.json names ${current}, but this pooler string is for project ${ref}\n`)
    return 1
  }
  // scripts/setup-secrets.sh checks the string this way before it asks for the password
  if (f['--check-only']) return 0
  const password = io.env.SUPABASE_DB_PASSWORD
  if (!password) {
    io.err('SUPABASE_DB_PASSWORD is not set: run scripts/setup-secrets.sh db "<session pooler string>" in your own terminal; it asks without showing it\n')
    return 1
  }
  const out = typeof f['--out'] === 'string' ? resolve(f['--out']) : setupEnvPath(io.env)
  // compared through symbolic links, so a link into the checkout counts as inside it
  const real = (p: string): string => (existsSync(p) ? realpathSync(p) : join(real(dirname(p)), basename(p)))
  if ((real(out) + sep).startsWith(real(resolve(root)) + sep)) {
    io.err('setup.env belongs outside the repository (default ~/.config/every-euro/setup.env)\n')
    return 1
  }
  // node-postgres treats sslmode=require as verify-full against the system CAs, which do not
  // include Supabase's; with the Supabase CA certificate saved it verifies, else it encrypts only
  const ca = `${configDir(io.env)}/supabase-ca.crt`
  const tls = existsSync(ca) ? `sslmode=verify-full&sslrootcert=${encodeURIComponent(ca)}` : 'uselibpqcompat=true&sslmode=require'
  const user = `postgres.${ref}`
  const pass = encodeURIComponent(password).replace(/'/g, '%27')
  const entries: Record<string, string> = {
    SETUP_DB_URL: `postgresql://${user}:${pass}@${host}:5432/postgres?${tls}`,
    SUPABASE_DB_PASSWORD: password,
  }
  const key = io.env.SUPABASE_SERVICE_ROLE_KEY
  if (key) entries.SUPABASE_SERVICE_ROLE_KEY = key
  try {
    writeSecretEnv(out, entries)
  } catch (e) {
    io.err(`${(e as Error).message}: choose a database password of letters and digits (the dashboard's Generate password does)\n`)
    return 1
  }
  io.out(`${Object.keys(entries).join(', ')} written to ${out} (mode 600).\n`)
  if (!existsSync(ca)) {
    io.out(`TLS: encrypted but the server is not verified. Save the Supabase CA certificate as ${ca}\n`
      + '(dashboard: Project Settings → Database → SSL Configuration) and run this again to verify it.\n')
  }
  io.out('Use it as: scripts/with-setup-env.sh node scripts/setup.ts bootstrap … --db-env SETUP_DB_URL\n')
  return 0
}

// t212-key -----------------------------------------------------------------------------------------

function t212Key(root: string, args: string[], io: Io): number {
  const f = flags(args, { '--slot': 'value' })
  const slot = Number(f['--slot'])
  if (!Number.isInteger(slot) || slot < 1 || slot > 4) throw new UsageError('--slot is the member\'s slot, 1 to 4')
  const key = io.env.T212_API_KEY
  const secret = io.env.T212_API_SECRET
  if (!key || !secret) {
    io.err('T212_API_KEY and T212_API_SECRET are not both set: run scripts/setup-secrets.sh t212 <slot> in your own terminal\n')
    return 1
  }
  const names = upsertEnvFile(join(root, ENV_SECRETS), { [`T212_${slot}_KEY`]: key, [`T212_${slot}_SECRET`]: secret })
  io.out(`${names.join(' and ')} written to ${ENV_SECRETS} (mode 600). Next: npx supabase secrets set --env-file ${ENV_SECRETS}\n`)
  return 0
}

// doctor -------------------------------------------------------------------------------------------

async function runDoctor(root: string, args: string[], io: Io): Promise<number> {
  const f = flags(args, { '--offline': 'switch', '--live': 'switch', '--db-env': 'value' })
  if (f['--offline'] && f['--live']) throw new UsageError('choose --offline or --live')
  const live = f['--live'] === true
  const run = async (db?: Queryable) => doctor({
    root, nodeVersion: process.version, has: commandOnPath,
    setupEnv: io.env.HOME || io.env.XDG_CONFIG_HOME ? setupEnvPath(io.env) : undefined,
    live: live ? { fetch: io.fetch, db } : undefined,
  })
  const checks = live && f['--db-env'] ? await withDb(io, dbUrl(io, f['--db-env']), run) : await run()
  io.out(`${formatChecks(checks)}\n`)
  const counts = { ok: 0, todo: 0, FAIL: 0 }
  for (const c of checks) counts[c.level]++
  io.out(`\n${counts.ok} ok, ${counts.todo} to do, ${counts.FAIL} failing\n`)
  return counts.FAIL > 0 ? 1 : 0
}

// main ---------------------------------------------------------------------------------------------

async function pgConnect(url: string) {
  const { default: pg } = await import('pg')
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  return client as unknown as Queryable & { end(): Promise<void> }
}

export async function main(argv: string[], root = ROOT, io: Partial<Io> = {}): Promise<number> {
  const full: Io = {
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
    env: process.env,
    fetch,
    connect: pgConnect,
    ...io,
  }
  const [command, ...args] = argv
  try {
    switch (command) {
      case 'init': return init(root, args, full)
      case 'bootstrap': return await bootstrap(root, args, full)
      case 'vault': return await vault(root, args, full)
      case 'eb-key': return ebKey(root, args, full)
      case 'db-env': return dbEnv(root, args, full)
      case 't212-key': return t212Key(root, args, full)
      case 'doctor': return await runDoctor(root, args, full)
      default:
        full.err(`${USAGE}\n`)
        return 2
    }
  } catch (e) {
    if (e instanceof UsageError) {
      full.err(`setup: ${e.message}\n${USAGE}\n`)
      return 2
    }
    // node-pg and the Auth API errors carry no secrets; the database URL is never in a message
    full.err(`setup ${command}: ${(e as Error).message}\n`)
    return 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2))
}
