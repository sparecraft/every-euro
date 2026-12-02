// `node scripts/setup.ts doctor`: where an instance's setup stands (SETUP.md). Offline it reads
// only this checkout: tools, instance.json and its copies, setup.local.json, which secret files
// exist and their modes (names only, never values). `--live` also asks the deployed app, the
// Supabase project's public endpoints and, with --db-env, the database (as postgres).
// Each line is ok, todo (a step not done yet) or FAIL (something wrong); FAIL exits 1.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { placeholders, type Instance } from '../../../cloudflare/instance.ts'
import { differences, loadInstance } from '../../instance.ts'
import type { Queryable } from './bootstrap.ts'
import { validateSetup, type SetupConfig } from './config.ts'
import { CREDENTIALS, ENV_SECRETS, envFileNames, ownerOnly } from './secrets.ts'

export type Level = 'ok' | 'todo' | 'FAIL'
export interface Check {
  level: Level
  text: string
}

export interface DoctorEnv {
  root: string
  nodeVersion: string
  /** Whether a command is on PATH. */
  has: (command: string) => boolean
  /** The setup's database access file (setup.ts db-env); checked when given. */
  setupEnv?: string
  live?: { fetch: typeof fetch; db?: Queryable }
}

const MIN_NODE = [22, 18]

export function nodeOk(version: string): boolean {
  const [major, minor] = version.replace(/^v/, '').split('.').map(Number)
  return major! > MIN_NODE[0]! || (major === MIN_NODE[0] && minor! >= MIN_NODE[1]!)
}

export function commandOnPath(command: string): boolean {
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'sh', process.platform === 'win32' ? [command] : ['-c', `command -v ${command}`],
      { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function ignored(root: string, path: string): boolean {
  try {
    execFileSync('git', ['-C', root, 'check-ignore', '-q', path], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

export async function doctor(env: DoctorEnv): Promise<Check[]> {
  const out: Check[] = []
  const ok = (text: string) => out.push({ level: 'ok', text })
  const todo = (text: string) => out.push({ level: 'todo', text })
  const fail = (text: string) => out.push({ level: 'FAIL', text })
  const { root } = env

  // Tools
  const major = Number(env.nodeVersion.replace(/^v/, '').split('.')[0])
  if (!nodeOk(env.nodeVersion)) fail(`Node ${env.nodeVersion} is too old: install Node 22.18 or later (Node 24 LTS recommended)`)
  // vitest's engines: ^22.12 || ^24 || >=26; the odd releases in between are not supported
  else if (major === 23 || major === 25) todo(`Node ${env.nodeVersion}: the test runner does not support odd-numbered releases; install Node 24 LTS`)
  else ok(`Node ${env.nodeVersion}`)
  if (existsSync(join(root, 'node_modules')) && existsSync(join(root, 'app/node_modules'))) ok('dependencies installed')
  else todo('dependencies: run npm ci && npm --prefix app ci')
  if (env.has('git')) ok('git')
  else fail('git is not installed')
  // package.json pins the CLI as a devDependency, so `npx supabase` is that version once npm ci ran
  if (existsSync(join(root, 'node_modules/supabase/package.json'))) ok('Supabase CLI (npx supabase, the version in package.json)')
  else if (env.has('supabase')) ok('Supabase CLI on PATH (npx supabase uses the pinned one after npm ci)')
  else todo('Supabase CLI: run npm ci; then npx supabase … is the pinned version (SETUP.md "Before you start")')

  // instance.json
  let instance: Instance | null = null
  try {
    instance = loadInstance(root)
    const drift = differences(instance, root)
    if (drift.length === 0) ok('instance.json and its generated copies agree')
    for (const d of drift) fail(d)
    const left = placeholders(instance)
    if (left.length === 0) ok(`instance.json is configured for ${instance.appOrigin}`)
    else todo(`instance.json is the template (${left.join(', ')}): run node scripts/setup.ts init --config setup.local.json`)
  } catch (e) {
    fail((e as Error).message)
  }

  // setup.local.json
  let config: SetupConfig | null = null
  const setupPath = join(root, 'setup.local.json')
  if (!existsSync(setupPath)) {
    todo('setup.local.json: copy setup.example.json and fill it in (SETUP.md "Core setup")')
  } else {
    try {
      const v = validateSetup(JSON.parse(readFileSync(setupPath, 'utf8')))
      config = v.config
      if (config) {
        ok(`setup.local.json: ${config.members.length} member(s), ${config.budgets.length} budget(s)`)
        if (instance && placeholders(instance).length === 0
            && instance.supabaseUrl !== `https://${config.supabaseProjectRef}.supabase.co`) {
          fail('setup.local.json and instance.json name different Supabase projects: run init again')
        }
      } else {
        for (const p of v.problems) fail(`setup.local.json: ${p}`)
      }
    } catch {
      fail('setup.local.json is not valid JSON')
    }
  }

  // Secret files: gitignored, owner-only; names only
  for (const path of ['setup.local.json', CREDENTIALS, ENV_SECRETS]) {
    if (!ignored(root, path)) fail(`${path} is not gitignored: restore .gitignore before going further`)
  }
  const envPath = join(root, ENV_SECRETS)
  if (existsSync(envPath)) {
    if (!ownerOnly(envPath)) fail(`${ENV_SECRETS} is readable by others: chmod 600 ${ENV_SECRETS}`)
    const names = envFileNames(envPath)
    if (names.includes('CRON_SECRET')) ok('CRON_SECRET is in supabase/.env.secrets')
    else todo('CRON_SECRET: run node scripts/setup.ts vault (SETUP.md "Core setup")')
    const ebKeys = names.filter((n) => /^EB_PRIVATE_KEY_[1-4]_B64$/.test(n))
    if (ebKeys.length > 0) ok(`Enable Banking keys: ${ebKeys.join(', ')}`)
    else todo('no Enable Banking key yet (optional: SETUP.md "Add-on 1"; CSV import works without it)')
  } else {
    todo(`${ENV_SECRETS} does not exist yet: node scripts/setup.ts vault creates it`)
  }
  if (env.setupEnv) {
    if (!existsSync(env.setupEnv)) todo('database access for setup: scripts/setup-secrets.sh db "<session pooler string>" in your own terminal (SETUP.md "Before you start")')
    else if (!ownerOnly(env.setupEnv)) fail(`${env.setupEnv} is readable by others: chmod 600 it`)
    else ok(`setup database access: ${envFileNames(env.setupEnv).join(', ')}`)
  }
  const credPath = join(root, CREDENTIALS)
  if (existsSync(credPath)) {
    if (!ownerOnly(credPath)) fail(`${CREDENTIALS} is readable by others: chmod 600 it`)
    todo(`${CREDENTIALS} still exists: hand the first passwords over, then delete it`)
  }
  if (existsSync(join(root, 'supabase/migrations'))) {
    ok(`${readdirSync(join(root, 'supabase/migrations')).filter((f) => f.endsWith('.sql')).length} migrations in this checkout`)
  }

  if (env.live && instance) await liveChecks(env.live, instance, config, out)
  return out
}

async function liveChecks(live: NonNullable<DoctorEnv['live']>, instance: Instance, config: SetupConfig | null, out: Check[]) {
  const push = (level: Level, text: string) => out.push({ level, text })
  if (placeholders(instance).length > 0) {
    push('todo', 'live checks skipped: instance.json is still the template')
    return
  }
  const get = async (url: string, init?: RequestInit) => {
    try {
      return await live.fetch(url, { ...init, signal: AbortSignal.timeout(15_000) })
    } catch {
      return null
    }
  }
  const app = await get(`${instance.appOrigin}/`)
  if (app?.ok && /<div id="root">/.test(await app.text())) push('ok', `the app answers at ${instance.appOrigin}`)
  else push('todo', `the app does not answer at ${instance.appOrigin} yet: npm run deploy (SETUP.md "Core setup")`)

  const headers = { apikey: instance.supabasePublishableKey, 'content-type': 'application/json' }
  const beat = await get(`${instance.supabaseUrl}/rest/v1/rpc/heartbeat`, { method: 'POST', headers, body: '{}' })
  if (beat?.ok) push('ok', 'heartbeat() answers: migrations are applied and the publishable key works')
  else push('FAIL', `heartbeat() did not answer (HTTP ${beat?.status ?? 'none'}): supabase db push, and check the publishable key`)

  const settings = await get(`${instance.supabaseUrl}/auth/v1/settings`, { headers })
  if (settings?.ok) {
    const s = await settings.json() as { disable_signup?: boolean; external?: Record<string, boolean> }
    if (s.disable_signup === true) push('ok', 'Auth: sign-ups are disabled')
    else push('FAIL', 'Auth: sign-ups are enabled; supabase config push (config.toml has enable_signup = false)')
    const providers = Object.entries(s.external ?? {}).filter(([k, v]) => v && k !== 'email').map(([k]) => k)
    if (providers.length === 0) push('ok', 'Auth: no OAuth providers')
    else push('FAIL', `Auth: OAuth providers are on (${providers.join(', ')}); turn them off`)
  } else {
    push('FAIL', `Auth settings did not answer (HTTP ${settings?.status ?? 'none'})`)
  }

  if (!live.db) return
  const one = async <T>(sql: string, params: unknown[] = []): Promise<T[] | null> => {
    try {
      return (await live.db!.query<T>(sql, params)).rows
    } catch {
      return null
    }
  }
  const vault = await one<{ name: string }>(`select name from vault.secrets where name in ('cron_secret', 'project_url') order by name`)
  if (vault?.length === 2) push('ok', 'Vault holds cron_secret and project_url')
  else push('todo', 'Vault: run node scripts/setup.ts vault')
  if (config) {
    const slots = await one<{ email: string; member_slot: number | null }>(
      `select lower(u.email) as email, p.member_slot from auth.users u left join public.profiles p on p.user_id = u.id
       where lower(u.email) = any($1::text[])`, [config.members.map((m) => m.email)])
    const set = new Set((slots ?? []).filter((r) => r.member_slot !== null).map((r) => r.email))
    const missing = config.members.filter((m) => !set.has(m.email))
    if (slots && missing.length === 0) push('ok', 'every member has a login and a slot')
    else push('todo', `bootstrap: ${missing.map((m) => m.displayName).join(', ') || 'members'} not set up yet: node scripts/setup.ts bootstrap`)
  }
  const jobs = await one<{ n: number }>(`select count(*)::int as n from cron.job`)
  if (jobs && jobs[0]!.n > 0) push('ok', `${jobs[0]!.n} scheduled jobs`)
  else push('todo', 'no pg_cron jobs: supabase db push applies them')
}

export function formatChecks(checks: Check[]): string {
  return checks.map((c) => `${c.level.padEnd(4)}  ${c.text}`).join('\n')
}
