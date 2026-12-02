// scripts/lib/scram.mjs and scripts/claude-role-password.sh (M5; SETUP.md "Add-on 3").
// The verifier is checked against RFC 7677's published exchange and against Postgres itself
// (PGlite computes one for a password, and stores ours unchanged only when it parses as a SCRAM
// secret); the script runs against a stand-in for macOS's `security`, so CI on Linux runs it too,
// and against the file store that Linux and WSL use.
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHmac, randomBytes } from 'node:crypto'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { parseVerifier, scramKeys, scramVerifier } from '../scripts/lib/scram.mjs'

const root = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')
const script = join(root, 'scripts/claude-role-password.sh')
const helper = join(root, 'scripts/lib/scram.mjs')

let pg: PGlite
beforeAll(async () => {
  pg = new PGlite()
  await pg.exec(`create role claude_m1 login`)
})

const xor = (a: Buffer, b: Buffer) => Buffer.from(a.map((x, i) => x ^ b[i]))

describe('scram.mjs', () => {
  test('reproduces RFC 7677 §3: the client proof and the server signature for "pencil"', () => {
    const salt = Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64')
    const { clientKey, storedKey, serverKey } = scramKeys('pencil', salt, 4096)
    const authMessage = 'n=user,r=rOprNGfwEbeRWgbNEkqO,'
      + 'r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096,'
      + 'c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0'
    const clientSignature = createHmac('sha256', storedKey).update(authMessage).digest()
    expect(xor(clientKey, clientSignature).toString('base64')).toBe('dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=')
    expect(createHmac('sha256', serverKey).update(authMessage).digest('base64'))
      .toBe('6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=')
  })

  test('matches the verifier Postgres computes for the same password and salt', async () => {
    const password = randomBytes(32).toString('hex')
    await pg.exec(`set password_encryption = 'scram-sha-256'; create role scram_probe password '${password}'`)
    const { rows } = await pg.query<{ v: string }>(`select rolpassword as v from pg_authid where rolname = 'scram_probe'`)
    const theirs = rows[0].v
    const { salt, iterations } = parseVerifier(theirs)
    expect(iterations).toBe(4096)
    expect(scramVerifier(password, { salt, iterations })).toBe(theirs)
  })

  test('a fresh verifier has 4096 iterations and a random 16-byte salt', () => {
    const a = parseVerifier(scramVerifier('a'.repeat(64)))
    const b = parseVerifier(scramVerifier('a'.repeat(64)))
    expect(a.iterations).toBe(4096)
    expect(a.salt.length).toBe(16)
    expect(a.salt.equals(b.salt)).toBe(false)
    expect(a.storedKey.length).toBe(32)
    expect(a.serverKey.length).toBe(32)
  })

  test('as a command: the password on stdin, the verifier on stdout; never from arguments, never non-ASCII', () => {
    const password = 'f'.repeat(64)
    const out = execFileSync('node', [helper], { input: `${password}\n` }).toString()
    expect(out.trim()).toMatch(/^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/)
    expect(out).not.toContain(password)
    const { salt } = parseVerifier(out.trim())
    expect(scramVerifier(password, { salt })).toBe(out.trim())
    expect(spawnSync('node', [helper, password]).status).toBe(2)
    expect(spawnSync('node', [helper], { input: 'pässwörd-pässwörd-pässwörd' }).status).toBe(1)
    expect(spawnSync('node', [helper], { input: 'short' }).status).toBe(1)
  })
})

describe('claude-role-password.sh', () => {
  const dir = mkdtempSync(join(tmpdir(), 'every-euro-pw-'))
  const bin = join(dir, 'bin')
  const store = join(dir, 'keychain.json')
  const argvLog = join(dir, 'argv.log')
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  beforeAll(() => {
    mkdirSync(bin)
    // A stand-in for macOS's security: add-generic-password through -i on stdin, find-generic-password
    // with or without -w. Every argument list it is called with is logged.
    writeFileSync(join(bin, 'security'), `#!/usr/bin/env node
const fs = require('fs')
const store = process.env.FAKE_KEYCHAIN, log = process.env.FAKE_ARGV_LOG
fs.appendFileSync(log, JSON.stringify(process.argv.slice(2)) + '\\n')
const items = fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, 'utf8')) : {}
const opt = (args, flag) => { const i = args.indexOf(flag); return i < 0 ? undefined : args[i + 1] }
const run = (args) => {
  if (args[0] === 'add-generic-password') {
    if (process.env.FAKE_KEYCHAIN_BROKEN) return 1
    const key = opt(args, '-s') + '/' + opt(args, '-a')
    if (items[key] && !args.includes('-U')) return 45
    items[key] = opt(args, '-w'); fs.writeFileSync(store, JSON.stringify(items)); return 0
  }
  if (args[0] === 'find-generic-password') {
    const key = opt(args, '-s') + '/' + opt(args, '-a')
    if (!(key in items)) return 44
    process.stdout.write(args.includes('-w') ? items[key] + '\\n' : 'keychain: "login"\\n'); return 0
  }
  return 1
}
const args = process.argv.slice(2)
if (args[0] === '-i') {
  for (const line of fs.readFileSync(0, 'utf8').split('\\n').filter(Boolean)) run(line.trim().split(/\\s+/))
  process.exit(0)
}
process.exit(run(args))
`)
    chmodSync(join(bin, 'security'), 0o755)
  })

  const env = () => ({ ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, FAKE_KEYCHAIN: store, FAKE_ARGV_LOG: argvLog,
    EVERY_EURO_SECRET_STORE: 'keychain' })
  const run = (args: string[], extra: Record<string, string> = {}) =>
    spawnSync('bash', [script, ...args], { env: { ...env(), ...extra }, encoding: 'utf8' })
  const keychain = () => JSON.parse(readFileSync(store, 'utf8')) as Record<string, string>

  test('stores a 32-byte password in the keychain and prints only the alter role line with its verifier', async () => {
    const r = run(['claude_m1'])
    expect(r.status, r.stderr).toBe(0)
    const password = keychain()['every-euro-claude-claude_m1/claude_m1']
    expect(password).toMatch(/^[0-9a-f]{64}$/)
    const lines = r.stdout.split('\n').filter(Boolean)
    expect(lines).toHaveLength(1)
    const m = /^alter role claude_m1 password '(SCRAM-SHA-256\$[^']+)';$/.exec(lines[0])
    expect(m).not.toBeNull()
    const verifier = m![1]
    const { salt, iterations } = parseVerifier(verifier)
    expect(scramVerifier(password, { salt, iterations })).toBe(verifier)
    // the password is in no output and in no process's arguments
    expect(r.stdout + r.stderr).not.toContain(password)
    expect(readFileSync(argvLog, 'utf8')).not.toContain(password)
    const ref = /^https:\/\/([^.]+)\.supabase\.co$/.exec(JSON.parse(readFileSync(join(root, 'instance.json'), 'utf8')).supabaseUrl)![1]
    expect(r.stderr).toContain(`postgresql://claude_m1.${ref}:<password>@<pooler host>:5432/postgres?sslmode=verify-full`)
    expect(r.stderr).toContain('Session pooler')
    // Postgres takes the line as a pre-computed verifier and stores it as it is
    await pg.exec(lines[0])
    const { rows } = await pg.query<{ v: string }>(`select rolpassword as v from pg_authid where rolname = 'claude_m1'`)
    expect(rows[0].v).toBe(verifier)
  })

  test('refuses to replace a stored password without --rotate; --rotate makes a new one', () => {
    const before = keychain()['every-euro-claude-claude_m1/claude_m1']
    const again = run(['claude_m1'])
    expect(again.status).toBe(1)
    expect(again.stdout).toBe('')
    expect(again.stderr).toContain('--rotate')
    const rotated = run(['claude_m1', '--rotate'])
    expect(rotated.status, rotated.stderr).toBe(0)
    const after = keychain()['every-euro-claude-claude_m1/claude_m1']
    expect(after).not.toBe(before)
    const verifier = /'(SCRAM-SHA-256\$[^']+)'/.exec(rotated.stdout)![1]
    expect(scramVerifier(after, { salt: parseVerifier(verifier).salt })).toBe(verifier)
  })

  test('refuses other roles and arguments, and prints nothing when the keychain does not take the password', () => {
    for (const args of [[], ['postgres'], ['claude_m5'], ['claude_m1', '--force'], ['claude_m2', '--rotate', 'x']]) {
      const r = run(args)
      expect({ args, status: r.status, stdout: r.stdout }).toEqual({ args, status: 2, stdout: '' })
    }
    const broken = run(['claude_m2'], { FAKE_KEYCHAIN_BROKEN: '1' })
    expect(broken.status).toBe(1)
    expect(broken.stdout).toBe('')
    expect(broken.stderr).toContain('could not store the password')
  })
})

describe('claude-role-password.sh with the file store (Linux, WSL)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'every-euro-pw-file-'))
  const config = join(dir, 'config')
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const run = (args: string[]) => spawnSync('bash', [script, ...args], {
    env: { ...process.env, EVERY_EURO_SECRET_STORE: 'file', XDG_CONFIG_HOME: config }, encoding: 'utf8',
  })
  const secret = (role: string) => spawnSync('bash', [join(root, 'scripts/claude-role-secret.sh'), role], {
    env: { ...process.env, EVERY_EURO_SECRET_STORE: 'file', XDG_CONFIG_HOME: config }, encoding: 'utf8',
  })

  test('writes a mode-600 file in a mode-700 folder that claude-role-secret.sh reads back; prints only the verifier', () => {
    const r = run(['claude_m3'])
    expect(r.status, r.stderr).toBe(0)
    const file = join(config, 'every-euro', 'claude-claude_m3.pass')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(statSync(join(config, 'every-euro')).mode & 0o777).toBe(0o700)
    const password = readFileSync(file, 'utf8').trim()
    expect(password).toMatch(/^[0-9a-f]{64}$/)
    expect(r.stdout + r.stderr).not.toContain(password)
    const verifier = /^alter role claude_m3 password '(SCRAM-SHA-256\$[^']+)';$/.exec(r.stdout.trim())![1]!
    expect(scramVerifier(password, { salt: parseVerifier(verifier).salt })).toBe(verifier)
    const read = secret('claude_m3')
    expect(read.status, read.stderr).toBe(0)
    expect(read.stdout.trim()).toBe(password)
  })

  test('refuses to replace without --rotate; --rotate writes a new one', () => {
    const file = join(config, 'every-euro', 'claude-claude_m3.pass')
    const before = readFileSync(file, 'utf8')
    const again = run(['claude_m3'])
    expect(again.status).toBe(1)
    expect(again.stderr).toContain('--rotate')
    expect(run(['claude_m3', '--rotate']).status).toBe(0)
    expect(readFileSync(file, 'utf8')).not.toBe(before)
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  test('claude-role-secret.sh refuses a file others can read', () => {
    const file = join(config, 'every-euro', 'claude-claude_m3.pass')
    chmodSync(file, 0o644)
    const read = secret('claude_m3')
    expect(read.status).toBe(1)
    expect(read.stdout).toBe('')
    expect(read.stderr).toContain('chmod 600')
    chmodSync(file, 0o600)
  })
})
