// PGlite test database: Supabase shim, then every migration in order. Each call returns a
// fresh in-memory Postgres 17 with the extensions the migrations create (pg_trgm, bundled with
// PGlite; Supabase has it too).
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite, type Transaction } from '@electric-sql/pglite'
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'

const here = fileURLToPath(new URL('.', import.meta.url))
const root = resolve(here, '../..')
const migrationsDir = join(root, 'supabase/migrations')
const SKIP_MARKER = '-- pglite: skip'

/** Migration files in apply order, minus those whose first line is the skip marker. */
export function migrationFiles(): { name: string; sql: string }[] {
  return readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(migrationsDir, name), 'utf8') }))
    .filter(({ sql }) => sql.split('\n', 1)[0].trim() !== SKIP_MARKER)
}

/** A PGlite that can run `create extension pg_trgm` (migration 20261024100100). */
export function newPglite(): PGlite {
  return new PGlite({ extensions: { pg_trgm } })
}

export async function freshDb(): Promise<PGlite> {
  const db = newPglite()
  await db.exec(readFileSync(join(here, 'shim.sql'), 'utf8'))
  for (const { name, sql } of migrationFiles()) {
    try {
      await db.exec(sql)
    } catch (e) {
      throw new Error(`migration ${name} failed: ${(e as Error).message}`)
    }
  }
  return db
}

/**
 * The JWT claims of a signed-in user's password session; `extra` overrides them. Login is
 * password-only (AGENTS.md decision 5, 2026-10-22), so no aal claim is needed: the database
 * identifies a JWT caller by its sub alone.
 */
function userClaims(userId: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ sub: userId, role: 'authenticated', ...extra })
}

/**
 * The claim a session carried after a TOTP step, to pass as `claims` (with any others). Unused
 * since login became password-only; kept in case two-factor returns.
 */
export function aal2Claims(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { aal: 'aal2', ...extra }
}

/**
 * Runs fn in a transaction as PostgREST would for a logged-in user (a password session).
 * `claims` overrides the JWT claims: `{ sub: undefined }` is a JWT that names no user.
 */
export function asUser<T>(
  db: PGlite,
  userId: string,
  fn: (tx: Transaction) => Promise<T>,
  claims?: Record<string, unknown>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.query(`select set_config('request.jwt.claims', $1, true)`, [userClaims(userId, claims)])
    await tx.exec('set local role authenticated')
    return fn(tx)
  })
}

/**
 * Runs fn the way the security definer writers reach the tables: with the user's JWT claims,
 * so the identity helpers and the audit see the user, but the owner's privileges, because the
 * app has no direct write grant on the register (transactions, lines, transfers). For tests of
 * the triggers behind the writers.
 */
export function asWriter<T>(db: PGlite, userId: string, fn: (tx: Transaction) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.query(`select set_config('request.jwt.claims', $1, true)`, [userClaims(userId)])
    return fn(tx)
  })
}

/** Runs fn in a transaction as PostgREST would for a request with only the publishable key. */
export function asAnon<T>(db: PGlite, fn: (tx: Transaction) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ role: 'anon' })])
    await tx.exec('set local role anon')
    return fn(tx)
  })
}

/**
 * Runs fn in a transaction as a Claude Code session logged in as `role` (claude_m1,
 * claude_m2): session_user becomes the role, as over the pooler. `spoofSub` puts another
 * user's id in request.jwt.claims, which a raw SQL session can do and the helpers must ignore.
 * PGlite keeps even a SET LOCAL SESSION AUTHORIZATION after the transaction ends and ignores
 * RESET SESSION AUTHORIZATION, so the session is set back to postgres explicitly afterwards.
 */
export async function asClaude<T>(
  db: PGlite,
  role: string,
  fn: (tx: Transaction) => Promise<T>,
  spoofSub?: string,
): Promise<T> {
  if (!/^claude_[a-z0-9_]+$/.test(role)) throw new Error(`not a Claude role: ${role}`)
  try {
    return await db.transaction(async (tx) => {
      await tx.exec(`set session authorization ${role}`)
      if (spoofSub) {
        await tx.query(`select set_config('request.jwt.claims', $1, true)`, [userClaims(spoofSub)])
      }
      return fn(tx)
    })
  } finally {
    await db.exec('set session authorization postgres')
  }
}

/** Creates a login the way Supabase Auth does; the migration's trigger adds the profile. */
export async function createUser(db: PGlite, email: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>(`insert into auth.users (email) values ($1) returning id`, [email])
  return rows[0].id
}

/** Runs fn in a transaction as PostgREST would for a request with the service-role key. */
export function asService<T>(db: PGlite, fn: (tx: Transaction) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ role: 'service_role' })])
    await tx.exec('set local role service_role')
    return fn(tx)
  })
}

/**
 * One PostgREST RPC with the service-role key: POST /rest/v1/rpc/<name> with JSON arguments
 * matched by name, one transaction, the function's result as JSON. What the Edge Functions'
 * serviceRpc() reaches in production.
 */
export async function rpcAsService<T = unknown>(db: PGlite, name: string, args: Record<string, unknown>): Promise<T> {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`not a function name: ${name}`)
  const keys = Object.keys(args)
  if (keys.some((k) => !/^p_[a-z0-9_]+$/.test(k))) throw new Error(`RPC arguments are named p_*: ${keys.join(', ')}`)
  const sql = `select public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`
  return asService(db, async (tx) => (await tx.query<{ r: T }>(sql, keys.map((k) => args[k] ?? null))).rows[0]!.r)
}
