// Shared by the setup CLI tests (tests/setup-cli.test.ts, tests/agent-setup.test.ts): a scratch
// checkout with the files `setup.ts init` and `doctor` read and write, a PGlite database standing
// in for the Supabase project (the migrations, a Vault shim), and an Io that captures output.
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PGlite } from '@electric-sql/pglite'
import { validateInstance } from '../cloudflare/instance.ts'
import { writeDerived } from '../scripts/instance.ts'
import type { Io } from '../scripts/setup.ts'

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const COPIED = ['instance.json', 'wrangler.jsonc', 'supabase/config.toml', 'supabase/functions/_shared/instance.ts',
  'app/public/privacy.html', 'app/public/terms.html', '.gitignore', 'setup.example.json']

/**
 * The template instance.json as the project ships it (tests/fixtures/instance.template.json), so the
 * tests pass in a fork whose own instance.json holds real values.
 */
export const TEMPLATE_INSTANCE = JSON.parse(readFileSync(join(REPO, 'tests/fixtures/instance.template.json'), 'utf8'))

/** A git checkout with the template instance and its copies, nothing else. */
export function scratchCheckout(): string {
  const root = mkdtempSync(join(tmpdir(), 'every-euro-setup-'))
  for (const path of COPIED) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    cpSync(join(REPO, path), join(root, path))
  }
  writeJson(root, 'instance.json', TEMPLATE_INSTANCE)
  writeDerived(validateInstance(TEMPLATE_INSTANCE), root)
  mkdirSync(join(root, 'supabase/migrations'), { recursive: true })
  execFileSync('git', ['init', '-q', root])
  return root
}

export function writeJson(root: string, path: string, value: unknown) {
  writeFileSync(join(root, path), `${JSON.stringify(value, null, 2)}\n`)
}

/** Supabase Vault as far as `setup.ts vault` uses it. */
export async function addVaultShim(db: PGlite) {
  await db.exec(`
    create schema if not exists vault;
    create table if not exists vault.secrets (id uuid primary key default gen_random_uuid(), name text unique, secret text not null);
    create or replace function vault.create_secret(new_secret text, new_name text) returns uuid language sql as $$
      insert into vault.secrets (name, secret) values (new_name, new_secret) returning id $$;
    create or replace function vault.update_secret(secret_id uuid, new_secret text) returns void language sql as $$
      update vault.secrets set secret = new_secret where id = secret_id $$;
  `)
}

export interface Captured extends Io {
  stdout: string[]
  stderr: string[]
  text: () => string
}

/** An Io over a PGlite database, any URL connecting to it; `fetch` defaults to refusing. */
export function captureIo(db: PGlite | null, extra: Partial<Io> = {}): Captured {
  const stdout: string[] = []
  const stderr: string[] = []
  return {
    stdout, stderr,
    text: () => stdout.join('') + stderr.join(''),
    out: (s) => stdout.push(s),
    err: (s) => stderr.push(s),
    env: { SETUP_DB_URL: 'postgresql://postgres@localhost:5432/postgres' },
    fetch: (async () => { throw new Error('no network in tests') }) as unknown as typeof fetch,
    connect: async () => {
      if (!db) throw new Error('no database in this test')
      return {
        query: async <T>(sql: string, params?: unknown[]) => ({ rows: (await db.query<T>(sql, params)).rows }),
        end: async () => {},
      }
    },
    ...extra,
  }
}
