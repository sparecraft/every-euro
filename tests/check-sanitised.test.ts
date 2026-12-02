// scripts/check-sanitised.mjs, the zero-leak gate (AGENTS.md "Hard rules"). Its structural rules
// on synthetic text, and the gate itself on this checkout: `npm test` fails on any finding.
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'
import { createHash } from 'node:crypto'
import { loadTokens, scanText, scanTree, textOf, useTokens } from '../scripts/check-sanitised.mjs'

const root = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')
// The bad samples are assembled at run time, so this file itself passes the gate
const HOME = ['', 'Users', 'someone'].join('/')
const AT = String.fromCharCode(64)
const rules = (text: string, path = '') => scanText(text, path).map((f: { rule: string }) => f.rule)

describe('check-sanitised rules', () => {
  test('flags home paths, real-looking keys and project addresses, and personal email addresses', () => {
    expect(rules(`see ${HOME}/Projects`)).toEqual(['home-directory path'])
    expect(rules(['key sb', 'publishable', 'AbCdEfGhIjKlMnOpQrStUv'].join('_'))).toEqual(['real-looking publishable key'])
    expect(rules(`https://${'zyxwvutsrqponmlkjihg'}.${'supabase'}.co`)).toEqual(['real-looking Supabase project address'])
    expect(rules(`mail someone${AT}gmail.com`)).toEqual(['personal webmail address', 'email address outside the example domains'])
    expect(rules(`mail owner${AT}company.ie`)).toEqual(['email address outside the example domains'])
  })

  test('flags secret keys, JWTs, project refs in context, other home paths, subdomains, other noreply ids and IBANs', () => {
    const J = (n: number) => 'A'.repeat(n)
    expect(rules(['sb', 'secret', 'Q1w2E3r4T5y6U7i8O9p0'].join('_'))).toEqual(['real-looking secret key'])
    expect(rules(`eyJ${J(12)}.eyJ${J(12)}.${J(20)}`)).toEqual(['JWT'])
    expect(rules(`dashboard/project/${'zyxwvutsrqponmlkjihg'}`)).toEqual(['real-looking Supabase project ref'])
    expect(rules(`--project-ref ${'zyxwvutsrqponmlkjihg'}`)).toEqual(['real-looking Supabase project ref'])
    expect(rules(`postgres.${'zyxwvutsrqponmlkjihg'}${AT}pooler`)).toContain('real-looking Supabase project ref')
    expect(rules(['', 'home', 'jdoe'].join('/'))).toEqual(['home-directory path'])
    expect(rules(['C:', 'Users', 'someone'].join('\\'))).toEqual(['home-directory path'])
    expect(rules(`every-euro.${'jdoe'}.workers.dev`)).toEqual(['workers.dev subdomain'])
    expect(rules(`1+${'jdoe'}${AT}users.noreply.github.com`)).toEqual(['GitHub noreply address of another account'])
    expect(rules(['IE29', 'AIBK', '93115212345678'].join(''))).toEqual(['IBAN'])
  })

  test('allows the template and synthetic values', () => {
    for (const text of [
      'https://your-project-ref.supabase.co sb_publishable_placeholder CONTACT_EMAIL',
      'https://abcdefghijklmnopqrst.supabase.co',
      'alice@example.test bob@example.org 204608036+sparecraft@users.noreply.github.com',
      'Co-Authored-By: Claude <noreply@anthropic.com>',
      '/home/you/.config/every-euro',
      'sb_secret_invented_for_tests every-euro.choose-a-subdomain.workers.dev IE00MOCK00000000000000',
      'postgres.abcdefghijklmnopqrst --project-ref <ref>',
    ]) expect(rules(text), text).toEqual([])
  })

  test('the private deny-list is a local file, never in the repository; without it the structural rules still run', () => {
    expect(loadTokens(join(tmpdir(), 'no-such-deny-list.json'))).toEqual([])
    const dir = mkdtempSync(join(tmpdir(), 'every-euro-deny-'))
    const word = ['zq', 'xv', 'wk'].join('')
    const fnv = (t: string) => {
      let h = 0x811c9dc5
      for (let k = 0; k < 3; k++) { h ^= t.charCodeAt(k); h = Math.imul(h, 0x01000193) >>> 0 }
      return h & 0xffff
    }
    try {
      const file = join(dir, 'deny.json')
      writeFileSync(file, JSON.stringify({ tokens: [[word.length, fnv(word), createHash('sha256').update(word).digest('hex')]] }))
      const before = useTokens(loadTokens(file))
      try {
        expect(rules(`hello ${word.toUpperCase()} there`)).toEqual(['forbidden token #1'])
      } finally {
        useTokens(before)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    const ignored = spawnSync('git', ['-C', root, 'check-ignore', '-q', 'scripts/check-sanitised.tokens.local.json'])
    expect(ignored.status).toBe(0)
  })

  test('UTF-16 text with a byte-order mark is read, binary is skipped', () => {
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`mail owner${AT}company.ie`, 'utf16le')])
    expect(scanText(textOf(utf16)!).map((f: { rule: string }) => f.rule)).toEqual(['email address outside the example domains'])
    expect(textOf(Buffer.from([0x89, 0x50, 0x00, 0x01]))).toBeNull()
  })

  test('lockfiles may carry third-party maintainers\' addresses, nothing else', () => {
    expect(rules(`"deprecated": "mail owner${AT}company.ie"`, 'app/package-lock.json')).toEqual([])
    expect(rules(HOME, 'package-lock.json')).toEqual(['home-directory path'])
  })

  test('a fork\'s own instance.json values are allowed; anything else is still a leak', () => {
    const dir = mkdtempSync(join(tmpdir(), 'every-euro-sanitise-'))
    try {
      execFileSync('git', ['init', '-q', dir])
      const ref = 'zyxwvutsrqponmlkjihg'
      const key = ['sb', 'publishable', 'AbCdEfGhIjKlMnOpQrStUv'].join('_')
      writeFileSync(join(dir, 'instance.json'), JSON.stringify({
        supabaseUrl: `https://${ref}.supabase.co`, supabasePublishableKey: key, contactEmail: `owner${AT}company.ie`,
      }))
      writeFileSync(join(dir, 'config.toml'), `site_url = "https://${ref}.supabase.co"\nmail owner${AT}company.ie\n`)
      expect(scanTree(dir)).toEqual([])
      writeFileSync(join(dir, 'other.md'), `https://${'abcdefghijklmnopqrsz'}.supabase.co ${key}x other${AT}company.ie\n`)
      expect(scanTree(dir).map((f: string) => f.replace(/^\S+ /, ''))).toEqual([
        'real-looking publishable key', 'real-looking Supabase project address', 'email address outside the example domains',
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('scans file names and untracked files, and prints locations without the matched text', () => {
    const dir = mkdtempSync(join(tmpdir(), 'every-euro-sanitise-'))
    try {
      execFileSync('git', ['init', '-q', dir])
      writeFileSync(join(dir, 'notes.md'), `line one\nwrite to owner${AT}company.ie\n`)
      writeFileSync(join(dir, 'clean.md'), 'alice@example.test\n')
      expect(scanTree(dir)).toEqual(['notes.md:2:10 email address outside the example domains'])
      const r = spawnSync('node', [join(root, 'scripts/check-sanitised.mjs'), '--root', dir], { encoding: 'utf8' })
      expect(r.status).toBe(1)
      expect(r.stderr).not.toContain(`owner${AT}company.ie`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

test('this checkout passes the gate', () => {
  expect(scanTree(root)).toEqual([])
})
