// docs/db-guide.md and the project skills (.claude/skills/*/SKILL.md) are what Claude Code
// follows against the real database (M5), so every SQL block in them runs here, as
// claude_m1 on the synthetic world, inside a transaction that is rolled back (the writers'
// examples change nothing). Also the guide's own rules for its SQL: a limit on every
// v_transactions read, no unbounded select *, writers only in blocks marked for
// every-euro-write; and the skills' shape. The MCP setup snippet of db-guide §8.2 runs against
// stand-ins for claude, security and uvx, so its quoting and its password read (keychain or file) are checked too.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { asClaude, freshDb } from './harness'
import { seedWorld, type World } from './seed'

const root = resolve(fileURLToPath(new URL('.', import.meta.url)), '../..')
const skillsDir = join(root, '.claude/skills')
const SKILLS = ['categorise-new-transactions', 'csv-import-help', 'monthly-review', 'reconcile-help']
// Setup and contributor skills: no SQL, no database; their own checks below.
const SETUP_SKILLS = ['add-csv-bank', 'setup-instance']
const DOCS = ['docs/db-guide.md', ...SKILLS.map((s) => `.claude/skills/${s}/SKILL.md`)]
const WRITERS = new RegExp('public\\.(set_category|set_payee|set_memo|approve|add_payee_alias|link_transfer|unlink_transfer|apply_rules'
  + '|add_category_group|add_category|update_category_group|update_category|delete_category_group|delete_category)\\s*\\(')
const WRITE_MARKER = '-- every-euro-write, after the person agreed'

interface Block { file: string; line: number; lang: string; text: string }

/** Fenced code blocks, also inside list items (the fence's indentation is removed from each line). */
function blocks(file: string): Block[] {
  const lines = readFileSync(join(root, file), 'utf8').split('\n')
  const out: Block[] = []
  for (let i = 0; i < lines.length; i++) {
    const open = /^(\s*)```(\w+)\s*$/.exec(lines[i])
    if (!open) continue
    const indent = open[1].length
    const body: string[] = []
    let j = i + 1
    for (; j < lines.length && !/^\s*```\s*$/.test(lines[j]); j++) body.push(lines[j].slice(Math.min(indent, lines[j].search(/\S|$/))))
    out.push({ file, line: i + 1, lang: open[2], text: body.join('\n') })
    i = j
  }
  return out
}

const sqlBlocks = () => DOCS.flatMap(blocks).filter((b) => b.lang === 'sql')

let db: PGlite
let world: World
let values: Record<string, string>
beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
  const H = world.budgets.H
  const one = async (sql: string, params: unknown[]) => (await db.query<{ id: string }>(sql, params)).rows[0].id
  const tesco = await one(`insert into public.payees (budget_id, name) values ($1, 'Tesco') returning id`, [H.budget])
  // a booked bank row waiting for review, and the other side of what might be a transfer
  const txn = await one(
    `insert into public.transactions (budget_id, account_id, date, bank_date, amount, payee_id, bank_payee_raw, import_source,
                                      bank_status, cleared, approved)
     values ($1, $2, '2026-10-12', '2026-10-12', -2500, $3, 'TESCO STORES 3297', 'csv', 'booked', 'cleared', false) returning id`,
    [H.budget, H.current, tesco])
  const other = await one(
    `insert into public.transactions (budget_id, account_id, date, bank_date, amount, bank_payee_raw, import_source,
                                      bank_status, cleared, approved)
     values ($1, $2, '2026-10-12', '2026-10-12', 2500, 'FROM CURRENT', 'csv', 'booked', 'cleared', false) returning id`,
    [H.budget, H.savings])
  // a second group, for db-guide §5.1's moves and group merge
  const otherGroup = await one(`insert into public.category_groups (budget_id, name, sort_order) values ($1, 'Savings goals', 1)
                                returning id`, [H.budget])
  values = {
    budget_id: H.budget, month: '2026-10-01', from: '2026-07-01', to: '2026-10-01', today: '2026-10-21',
    through: '2026-10-21', txn_id: txn, other_txn_id: other, category_id: H.rent, account_id: H.current,
    transfer_id: H.transfer, payee: 'Tesco', pattern: 'TESCO STORES 3297', raw: 'CARD PAYMENT TO TESCO STORES 3297',
    group_id: H.group, other_group_id: otherGroup, move_to: H.fun,
  }
})

/** The block with each :'name' placeholder replaced by its quoted test value. */
function bind(b: Block): string {
  return b.text.replace(/:'([a-z_]+)'/g, (_, name: string) => {
    if (!(name in values)) throw new Error(`${b.file}:${b.line}: unknown placeholder :'${name}'`)
    return `'${values[name].replace(/'/g, "''")}'`
  })
}

class Rollback extends Error {}

async function runAsClaude(sql: string): Promise<void> {
  try {
    await asClaude(db, 'claude_m1', async (tx) => {
      await tx.exec(sql)
      throw new Rollback()
    })
  } catch (e) {
    if (!(e instanceof Rollback)) throw e
  }
}

describe('SQL in docs/db-guide.md and the skills', () => {
  test('there is SQL in every file', () => {
    for (const file of DOCS) expect({ file, blocks: blocks(file).filter((b) => b.lang === 'sql').length > 0 })
      .toEqual({ file, blocks: true })
  })

  test('every block runs as claude_m1 on the synthetic world', async () => {
    const failures: string[] = []
    for (const b of sqlBlocks()) {
      try {
        await runAsClaude(bind(b))
      } catch (e) {
        failures.push(`${b.file}:${b.line}: ${(e as Error).message}`)
      }
    }
    expect(failures).toEqual([])
  })

  test('the egress rules hold: a limit on every v_transactions read, no select * without one', () => {
    const offending = sqlBlocks()
      .filter((b) => (/\bv_transactions\b/.test(b.text) || /select\s+\*/i.test(b.text)) && !/\blimit\b/i.test(b.text))
      .map((b) => `${b.file}:${b.line}`)
    expect(offending).toEqual([])
  })

  test('the writers appear only in blocks marked for every-euro-write, and those blocks write', () => {
    const misplaced = sqlBlocks()
      .filter((b) => WRITERS.test(b.text) !== b.text.startsWith(WRITE_MARKER))
      .map((b) => `${b.file}:${b.line}`)
    expect(misplaced).toEqual([])
  })
})

describe('the project skills', () => {
  test('are the four analysis skills and the two setup skills', () => {
    expect(readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort())
      .toEqual([...SKILLS, ...SETUP_SKILLS].sort())
  })

  for (const skill of SETUP_SKILLS) {
    test(`${skill} has its name and a description, never asks for a secret in chat, and has no SQL`, () => {
      const text = readFileSync(join(skillsDir, skill, 'SKILL.md'), 'utf8')
      const front = /^---\nname: (.+)\ndescription: (.+)\n---\n/.exec(text)
      expect(front?.[1]).toBe(skill)
      expect(front?.[2].length).toBeGreaterThan(80)
      expect(text.replace(/\s+/g, ' ')).toContain('Never ask the person to paste a password, key or token into the chat')
      expect(blocks(`.claude/skills/${skill}/SKILL.md`).filter((b) => b.lang === 'sql')).toEqual([])
    })
  }

  for (const skill of SKILLS) {
    test(`${skill} has its name and a description, keeps to the person's budgets, and ends with what to show`, () => {
      const text = readFileSync(join(skillsDir, skill, 'SKILL.md'), 'utf8')
      const front = /^---\nname: (.+)\ndescription: (.+)\n---\n/.exec(text)
      expect(front?.[1]).toBe(skill)
      expect(front?.[2].length).toBeGreaterThan(80)
      expect(text.replace(/\s+/g, ' ')).toContain("Never look for, ask for or guess another member's private budget.")
      const headings = [...text.matchAll(/^## (.+)$/gm)].map((m) => m[1])
      expect(headings.at(-1)).toBe('What to show the person')
    })
  }
})

describe('db-guide §8.2, the MCP setup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'every-euro-mcp-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  const fake = (name: string, body: string) => {
    const path = join(dir, 'bin', name)
    writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`)
    chmodSync(path, 0o755)
  }

  test('adds two project-local servers whose command reads the password from the keychain or the file, never from the config', () => {
    execFileSync('mkdir', ['-p', join(dir, 'bin'), join(dir, 'home')])
    // claude records its arguments, one JSON array per call
    fake('claude', `node -e 'require("fs").appendFileSync(process.env.CALLS, JSON.stringify(process.argv.slice(1)) + "\\n")' -- "$@"`)
    const snippet = blocks('docs/db-guide.md').find((b) => b.lang === 'bash' && b.text.includes('claude mcp add-json'))
    expect(snippet).toBeDefined()
    const home = join(dir, 'home')
    const env = { PATH: `${join(dir, 'bin')}:/usr/bin:/bin:${process.env.PATH ?? ''}`, HOME: home, CALLS: join(dir, 'calls') }
    execFileSync('bash', ['-c', snippet!.text], { env, cwd: root })
    const calls = readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
    expect(calls.map((c) => c.slice(0, 4))).toEqual([
      ['mcp', 'add-json', '--scope', 'local'],
      ['mcp', 'add-json', '--scope', 'local'],
    ])
    const servers = Object.fromEntries(calls.map((c) => [c[4], JSON.parse(c[5]) as {
      type: string; command: string; args: string[]; env: Record<string, string>
    }]))
    expect(Object.keys(servers)).toEqual(['every-euro', 'every-euro-write'])
    // the project ref comes from instance.json (the template's placeholder here)
    const ref = /^https:\/\/([^.]+)\.supabase\.co$/.exec(JSON.parse(readFileSync(join(root, 'instance.json'), 'utf8')).supabaseUrl)![1]
    for (const [name, s] of Object.entries(servers)) {
      expect(s.type).toBe('stdio')
      expect(s.command).toBe('/bin/sh')
      expect(s.env.DATABASE_URI).toBe(`postgresql://claude_m1.${ref}@aws-0-REGION.pooler.supabase.com:5432/`
        + `postgres?sslmode=verify-full&sslrootcert=${home}/.config/every-euro/supabase-ca.crt`)
      expect(s.args[1]).toContain(`--access-mode=${name === 'every-euro' ? 'restricted' : 'unrestricted'}`)
      expect(s.args[1]).toContain('postgres-mcp==0.3.0')
      // the password by the repo's helper, uvx by absolute path, with the overrides file for
      // 0.3.0's broken pins (research.md §3)
      expect(s.args[1]).toContain(`PGPASSWORD="$('${root}/scripts/claude-role-secret.sh' claude_m1)"`)
      expect(s.args[1]).toContain(`exec '${home}/.local/bin/uvx' --overrides `)
    }

    // the server command: the helper reads the keychain on a Mac, uvx shows what it was given
    fake('security', `[ "$1" = find-generic-password ] && [ "$3" = every-euro-claude-claude_m1 ] && printf 'pw-from-keychain\\n'`)
    execFileSync('mkdir', ['-p', join(home, '.local', 'bin')])
    fake('../home/.local/bin/uvx', `printf '%s\\n' "PGPASSWORD=$PGPASSWORD" "DATABASE_URI=$DATABASE_URI" "$*"`)
    const s = servers['every-euro']
    const start = (store: string, stdio: 'pipe' | undefined = undefined) =>
      execFileSync(s.command, s.args, { env: { ...env, ...s.env, EVERY_EURO_SECRET_STORE: store }, stdio }).toString()
    expect(start('keychain').split('\n').slice(0, 3)).toEqual([
      'PGPASSWORD=pw-from-keychain',
      `DATABASE_URI=${s.env.DATABASE_URI}`,
      `--overrides ${home}/.config/every-euro/postgres-mcp-overrides.txt `
        + '--from postgres-mcp==0.3.0 postgres-mcp --access-mode=restricted',
    ])
    expect(JSON.stringify(servers)).not.toContain('pw-from-keychain')
    // no password in the keychain: the server does not start
    fake('security', 'exit 44')
    expect(() => start('keychain', 'pipe')).toThrow()

    // Linux and WSL: a mode-600 file; a file others can read is refused
    const file = join(home, '.config', 'every-euro', 'claude-claude_m1.pass')
    execFileSync('mkdir', ['-p', join(home, '.config', 'every-euro')])
    writeFileSync(file, 'pw-from-file')
    chmodSync(file, 0o644)
    expect(() => start('file', 'pipe')).toThrow()
    chmodSync(file, 0o600)
    expect(start('file').split('\n')[0]).toBe('PGPASSWORD=pw-from-file')
    expect(existsSync(join(dir, 'calls'))).toBe(true)
  })
})
