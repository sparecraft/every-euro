// instance.json and everything that follows it (docs/self-host.md): the checks on its
// values, the headers made from it, the copies compared with it, and the Edge Functions' CORS.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { headersFile, isPlaceholder, placeholders, securityHeaders, validateInstance } from '../cloudflare/instance.ts'
import {
  deployProblems, differences, FUNCTIONS_MODULE, functionsModule, loadInstance, main, privacyPage, ROOT, termsPage, writeDerived,
} from '../scripts/instance.ts'
import { CALLBACK_URL, cors, preflight } from '../supabase/functions/_shared/http.ts'

// The template the project ships; a fork's own instance.json may hold real values instead
const TEMPLATE = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/instance.template.json'), 'utf8'))
const instance = validateInstance(TEMPLATE)
// The checkout's own instance.json: the generated copies and the CORS code follow this one
const REPO = loadInstance()
const good = {
  appName: 'Every Euro',
  appOrigin: 'https://every-euro.someone.workers.dev',
  formerOrigins: ['https://budget.example.org'],
  supabaseUrl: 'https://abcdefghijklmnopqrst.supabase.co',
  supabasePublishableKey: 'sb_publishable_abc-DEF_123',
  workerName: 'every-euro',
  contactEmail: 'owner@example.org',
}

describe('validateInstance', () => {
  test('accepts the repo\'s instance.json, the template and a well-formed one', () => {
    expect(() => loadInstance()).not.toThrow()
    expect(instance.workerName).toBe('every-euro')
    expect(validateInstance(good)).toEqual(good)
  })

  test.each([
    ['an http address', { appOrigin: 'http://every-euro.someone.workers.dev' }],
    ['a trailing slash', { appOrigin: 'https://every-euro.someone.workers.dev/' }],
    ['a path', { formerOrigins: ['https://budget.example.org/app'] }],
    ['the address among the former ones', { formerOrigins: ['https://every-euro.someone.workers.dev'] }],
    ['a former list that is not a list', { formerOrigins: 'https://budget.example.org' }],
    ['another host than supabase.co', { supabaseUrl: 'https://abcdefghijklmnopqrst.example.com' }],
    ['a secret key', { supabasePublishableKey: 'sb_secret_abc' }],
    ['a workers.dev address for another Worker', { appOrigin: 'https://other.someone.workers.dev' }],
    ['an upper-case Worker name', { workerName: 'Every-Euro', appOrigin: 'https://app.example' }],
    ['an unknown key', { cronSecret: 'x' }],
    ['a contact address that is not one', { contactEmail: 'someone' }],
    ['markup in the contact address', { contactEmail: '"><script>@x.org' }],
    ['markup in the app name', { appName: '<b>Budget</b>' }],
    ['an empty app name', { appName: '' }],
  ])('refuses %s', (_what, change) => {
    expect(() => validateInstance({ ...good, ...change })).toThrow(/instance\.json/)
  })

  test('the placeholder address is valid but not deployable', () => {
    expect(isPlaceholder(validateInstance({ ...good, appOrigin: 'https://every-euro.choose-a-subdomain.workers.dev' }))).toBe(true)
    expect(isPlaceholder(validateInstance(good))).toBe(false)
  })

  test('the repo ships the template: every placeholder is valid and named, and the app name and contact default', () => {
    expect(placeholders(instance)).toEqual(['appOrigin', 'supabaseUrl', 'supabasePublishableKey', 'contactEmail'])
    const { appName: _n, contactEmail: _c, ...minimal } = good
    expect(validateInstance(minimal)).toMatchObject({ appName: 'Every Euro', contactEmail: 'CONTACT_EMAIL' })
  })
})

describe('headers', () => {
  test('the CSP allows this project only', () => {
    expect(securityHeaders(validateInstance(good))['Content-Security-Policy']).toBe(
      "default-src 'self'; connect-src 'self' https://abcdefghijklmnopqrst.supabase.co wss://abcdefghijklmnopqrst.supabase.co; " +
        "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
    )
  })

  test('_headers puts the five headers on everything and a year\'s cache on hashed files', () => {
    const file = headersFile(instance)
    expect(file).toContain('/*\n  Content-Security-Policy: default-src')
    for (const name of ['Referrer-Policy: no-referrer', 'X-Content-Type-Options: nosniff', 'X-Robots-Tag: noindex, nofollow',
      'Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()']) {
      expect(file).toContain(`\n  ${name}\n`)
    }
    expect(file).toContain('\n/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n')
    // Cloudflare's limits: 100 rules, 2,000 characters a line
    expect(Math.max(...file.split('\n').map((l) => l.length))).toBeLessThan(2000)
  })
})

describe('copies of instance.json', () => {
  let dir: string | null = null
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = null
  })

  test('the repo\'s copies agree with it', () => {
    expect(differences(REPO)).toEqual([])
    expect(readFileSync(join(ROOT, FUNCTIONS_MODULE), 'utf8')).toBe(functionsModule(REPO))
  })

  test('each copy that drifts is named', () => {
    dir = mkdtempSync(join(tmpdir(), 'instance-'))
    for (const f of COPIES) cpSync(join(ROOT, f), join(dir, f), { recursive: true })
    writeDerived(instance, dir)
    const moved = validateInstance({ ...instance, appOrigin: 'https://every-euro.elsewhere.workers.dev' })
    const found = differences(moved, dir)
    expect(found).toHaveLength(2)
    expect(found[0]).toMatch(/_shared\/instance\.ts is out of date/)
    expect(found[1]).toMatch(/config\.toml has site_url/)
    const renamed = validateInstance({ ...instance, contactEmail: 'owner@example.org' })
    expect(differences(renamed, dir)).toEqual([
      'app/public/privacy.html is out of date: run node scripts/instance.ts --write',
      'app/public/terms.html is out of date: run node scripts/instance.ts --write',
    ])

    writeFileSync(join(dir, 'wrangler.jsonc'), readFileSync(join(dir, 'wrangler.jsonc'), 'utf8').replace('"name": "every-euro"', '"name": "other"'))
    expect(differences(instance, dir).join('\n')).toMatch(/wrangler\.jsonc has name other/)
  })
})

const COPIES = [FUNCTIONS_MODULE, 'supabase/config.toml', 'wrangler.jsonc', 'app/public/privacy.html', 'app/public/terms.html']

describe('instance.ts --write', () => {
  let dir: string | null = null
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = null
  })
  const workspace = (values: Record<string, unknown>) => {
    dir = mkdtempSync(join(tmpdir(), 'instance-write-'))
    for (const f of COPIES) {
      mkdirSync(join(dir, f, '..'), { recursive: true })
      cpSync(join(ROOT, f), join(dir, f))
    }
    // Start from the template's copies, whatever this checkout's own instance.json holds
    writeDerived(instance, dir)
    writeFileSync(join(dir, 'instance.json'), JSON.stringify(values, null, 2))
    return dir
  }
  const io = () => {
    const out: string[] = []
    const err: string[] = []
    return { out, err, io: { out: { write: (s: string) => out.push(s) }, err: { write: (s: string) => err.push(s) } } as never }
  }

  test('one command brings every copy into line, and a second run writes nothing', () => {
    const root = workspace({ ...good, appName: 'Kitchen Table Budget' })
    const first = io()
    expect(main(['--write'], root, first.io)).toBe(0)
    expect(first.out.join('')).toBe(COPIES.filter((p) => p !== 'wrangler.jsonc').map((p) => `wrote ${p}\n`).join(''))
    expect(main(['--deployable'], root, io().io)).toBe(0)
    const again = io()
    expect(main(['--write'], root, again.io)).toBe(0)
    expect(again.out.join('')).toMatch(/already up to date/)

    const read = (p: string) => readFileSync(join(root, p), 'utf8')
    expect(read('supabase/config.toml')).toContain('site_url = "https://every-euro.someone.workers.dev"')
    expect(read('wrangler.jsonc')).toContain('  "name": "every-euro",')
    expect(read(FUNCTIONS_MODULE)).toContain(`export const APP_ORIGIN = 'https://every-euro.someone.workers.dev'`)
    expect(read('app/public/privacy.html')).toContain('<title>Privacy · Kitchen Table Budget</title>')
    expect(read('app/public/terms.html')).toContain('<a href="mailto:owner@example.org">owner@example.org</a>')
  })

  test('the template is consistent but not deployable, and says which values are left', () => {
    const root = workspace(TEMPLATE)
    expect(main(['--check'], root, io().io)).toBe(0)
    const d = io()
    expect(main(['--deployable'], root, d.io)).toBe(1)
    expect(d.err.join('')).toMatch(/template value for appOrigin[\s\S]*supabaseUrl[\s\S]*supabasePublishableKey[\s\S]*contactEmail/)
    expect(deployProblems(loadInstance(root), root)).toHaveLength(4)
  })

  test('the legal pages name no person and escape what they print', () => {
    for (const page of [privacyPage(instance), termsPage(instance)]) {
      expect(page).toContain('CONTACT_EMAIL')
      expect(page).not.toMatch(/mailto:/)
      expect(page).toContain('Every Euro')
    }
    const odd = validateInstance({ ...good, appName: "Pat's Budget" })
    expect(privacyPage(odd)).toContain('Pat&#39;s Budget')
    expect(writeDerived).toBeTypeOf('function')
  })
})

describe('Edge Function CORS', () => {
  const ask = (origin?: string) => new Request('https://x.supabase.co/functions/v1/eb-sync-now', { method: 'OPTIONS', headers: origin ? { origin } : {} })

  test('the app\'s address and each former one are answered, each with its own origin', () => {
    for (const origin of [REPO.appOrigin, ...REPO.formerOrigins]) {
      const res = preflight(ask(origin))!
      expect(res.status).toBe(204)
      expect(res.headers.get('access-control-allow-origin')).toBe(origin)
      expect(res.headers.get('vary')).toBe('origin')
    }
  })

  test('any other origin, or none, is refused and gets no CORS headers', () => {
    for (const origin of ['https://evil.example', `${REPO.appOrigin}.evil.example`, undefined]) {
      const res = preflight(ask(origin))!
      expect(res.status).toBe(403)
      expect(res.headers.get('access-control-allow-origin')).toBe(null)
      expect(cors(ask(origin))).toEqual({ vary: 'origin' })
    }
  })

  test('the bank returns to the current address only', () => {
    expect(CALLBACK_URL).toBe(`${REPO.appOrigin}/auth/callback`)
  })
})
