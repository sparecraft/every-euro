// The zero-leak gate (scripts/check-sanitised.sh). Every file git would publish (tracked, plus
// untracked files that are not ignored) is scanned, case-insensitively, for:
//   1. the maintainer's private deny-list (names, handles and infrastructure ids from the
//      project's origin), only where that local, gitignored file exists (loadTokens below);
//   2. structural patterns, everywhere: home-directory paths, real-looking Supabase keys, JWTs
//      and project refs, workers.dev subdomains, GitHub noreply addresses other than the
//      project's, IBANs, and email addresses outside the reserved example domains.
// The instance's own public values in instance.json (a fork's project address, publishable key
// and contact address, written by `node scripts/setup.ts init`) are allowed: they are public by
// design and the generated files must repeat them.
// Findings print as path:line:column and a rule name, never the matched text.
//   node scripts/check-sanitised.mjs              scan the working tree (what the next commit holds)
//   node scripts/check-sanitised.mjs --history    also scan every commit message and every
//                                                 version of every file in the git history
//   node scripts/check-sanitised.mjs --root <dir> scan another checkout (tests)
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The maintainer's deny-list: [token length, FNV-1a of the first 3 characters & 0xffff, sha256 of
 * the lowercased token]. Short hashed tokens can be brute-forced, so the list is never published:
 * it lives in scripts/check-sanitised.tokens.local.json (gitignored) or the file named by
 * EVERY_EURO_DENY_TOKENS, on the maintainer's computer only. Without it, only the structural rules
 * run (CI, contributors).
 */
const HERE = dirname(fileURLToPath(import.meta.url))
export function loadTokens(path = process.env.EVERY_EURO_DENY_TOKENS || join(HERE, 'check-sanitised.tokens.local.json')) {
  if (!existsSync(path)) return []
  const parsed = JSON.parse(readFileSync(path, 'utf8'))
  return Array.isArray(parsed) ? parsed : parsed.tokens
}
let TOKENS = loadTokens()

/** Synthetic values the tests and docs use on purpose. */
const SYNTHETIC_PROJECT_REFS = new Set(['abcdefghijklmnopqrst', 'aaaaaaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbbbbbb'])
const ALLOWED_EMAIL_DOMAINS = /(^|\.)(example\.(test|org|com|net)|example|test|invalid|localhost|users\.noreply\.github\.com)$/i
/** Addresses that are part of the tooling, not of a person. */
const ALLOWED_EMAILS = new Set(['noreply@anthropic.com'])

/** Placeholder words that mark a value as invented (keys, IBANs, subdomains in docs and tests). */
const PLACEHOLDER = /test|invented|placeholder|example|mock|synthetic|your|choose|someone|elsewhere|subdomain/i
const DOC_HOMES = new Set(['you', 'runner', 'user', 'someone', 'ubuntu', 'node', 'me'])
const NOREPLY_OK = /^\d+\+sparecraft@users\.noreply\.github\.com$/i
const REF_CONTEXT = /(?:dashboard\/project\/|--project-ref[ =]|postgres\.|claude_m[1-4]\.)([a-z]{20})(?![a-z0-9])/g

const STRUCTURAL = [
  ['home-directory path', /\/Users\/[A-Za-z0-9._-]+/g, () => true],
  ['home-directory path', /\/home\/([A-Za-z0-9_-][A-Za-z0-9._-]*)/g, (m) => !DOC_HOMES.has(m[1].toLowerCase())],
  ['home-directory path', /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/g, () => true],
  ['real-looking secret key', /sb_secret_[A-Za-z0-9_-]{16,}/g, (m) => !PLACEHOLDER.test(m[0])],
  ['JWT', /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}/g, () => true],
  ['real-looking Supabase project ref', REF_CONTEXT, (m) => !SYNTHETIC_PROJECT_REFS.has(m[1])],
  ['workers.dev subdomain', /\b[a-z0-9-]+\.([a-z0-9-]+)\.workers\.dev\b/gi, (m) => !PLACEHOLDER.test(m[1])],
  ['GitHub noreply address of another account', /[A-Za-z0-9._%+-]+@users\.noreply\.github\.com/gi, (m) => !NOREPLY_OK.test(m[0])],
  ['IBAN', /\b[A-Z]{2}\d{2}[A-Z]{4}\d{12,16}\b/g, (m) => !PLACEHOLDER.test(m[0]) && !/^[A-Z]{2}\d{2}[A-Z]{4}0+$/.test(m[0])],
  ['real-looking publishable key', /sb_publishable_[A-Za-z0-9_-]{20,}/g, () => true],
  ['real-looking Supabase project address', /\b([a-z0-9]{20})\.supabase\.co\b/gi, (m) => !SYNTHETIC_PROJECT_REFS.has(m[1].toLowerCase())],
  ['personal webmail address', /[A-Za-z0-9._%+-]+@(gmail|googlemail|outlook|hotmail|icloud|me|yahoo|proton|protonmail)\.[a-z.]+/gi, () => true],
  ['email address outside the example domains', /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)\b/g,
    (m) => !ALLOWED_EMAIL_DOMAINS.test(m[1]) && !ALLOWED_EMAILS.has(m[0].toLowerCase())],
]

let byPrefix = new Map()
/** Replaces the deny-list (tests); returns the previous one. */
export function useTokens(tokens) {
  const before = TOKENS
  TOKENS = tokens
  byPrefix = new Map()
  for (const [len, pre, sha] of TOKENS) {
    if (!byPrefix.has(pre)) byPrefix.set(pre, [])
    byPrefix.get(pre).push({ len, sha })
  }
  return before
}
useTokens(TOKENS)
export const tokenCount = () => TOKENS.length

const prefixHash = (text, i) => {
  let h = 0x811c9dc5
  for (let k = 0; k < 3; k++) {
    h ^= text.charCodeAt(i + k)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h & 0xffff
}

/** The public values of the instance in `root`'s instance.json, which its files may repeat. */
export function instanceAllowances(root) {
  const allow = { refs: new Set(), keys: new Set(), emails: new Set(), hosts: new Set() }
  let instance
  try {
    instance = JSON.parse(readFileSync(join(root, 'instance.json'), 'utf8'))
  } catch {
    return allow
  }
  const ref = /^https:\/\/([a-z0-9]{20})\.supabase\.co\/?$/.exec(String(instance.supabaseUrl ?? ''))?.[1]
  if (ref) allow.refs.add(ref)
  if (typeof instance.supabasePublishableKey === 'string') allow.keys.add(instance.supabasePublishableKey)
  if (typeof instance.contactEmail === 'string' && instance.contactEmail.includes('@')) allow.emails.add(instance.contactEmail.toLowerCase())
  for (const origin of [instance.appOrigin, ...(Array.isArray(instance.formerOrigins) ? instance.formerOrigins : [])]) {
    const host = /^https:\/\/([^/]+)/.exec(String(origin ?? ''))?.[1]
    if (host) allow.hosts.add(host.toLowerCase())
  }
  return allow
}

/** Lockfiles carry third-party package metadata (maintainers' addresses in deprecation notes). */
const THIRD_PARTY_METADATA = /(^|\/)package-lock\.json$/
const THIRD_PARTY_EXEMPT_RULES = new Set(['email address outside the example domains'])

/** Findings in one text: [{ offset, rule }]. `path` exempts lockfiles from the generic email rule;
 *  `allow` (instanceAllowances) exempts the instance's own public values. */
export function scanText(text, path = '', allow = { refs: new Set(), keys: new Set(), emails: new Set(), hosts: new Set() }) {
  const thirdParty = THIRD_PARTY_METADATA.test(path)
  const found = []
  const lower = text.toLowerCase()
  for (let i = 0; i + 3 <= lower.length; i++) {
    const candidates = byPrefix.get(prefixHash(lower, i))
    if (!candidates) continue
    for (const { len, sha } of candidates) {
      if (i + len > lower.length) continue
      if (createHash('sha256').update(lower.slice(i, i + len)).digest('hex') === sha) {
        found.push({ offset: i, rule: `forbidden token #${TOKENS.findIndex((t) => t[2] === sha) + 1}` })
      }
    }
  }
  for (const [rule, re, keep] of STRUCTURAL) {
    if (thirdParty && THIRD_PARTY_EXEMPT_RULES.has(rule)) continue
    for (const m of text.matchAll(re)) {
      if (!keep(m) || allowed(rule, m, text, allow)) continue
      found.push({ offset: m.index, rule })
    }
  }
  return found
}

function allowed(rule, m, text, allow) {
  if (rule === 'real-looking Supabase project address' || rule === 'real-looking Supabase project ref') return allow.refs.has(m[1].toLowerCase())
  if (rule === 'workers.dev subdomain') return allow.hosts?.has(m[0].toLowerCase()) ?? false
  if (rule === 'real-looking publishable key') {
    for (const key of allow.keys) if (text.startsWith(key, m.index) && !/[A-Za-z0-9_-]/.test(text[m.index + key.length] ?? '')) return true
    return false
  }
  if (rule === 'email address outside the example domains' || rule === 'personal webmail address') {
    return allow.emails.has(m[0].toLowerCase())
  }
  return false
}

function position(text, offset) {
  const before = text.slice(0, offset)
  const line = before.split('\n').length
  return `${line}:${offset - before.lastIndexOf('\n')}`
}

/** A file's text: UTF-8, or UTF-16 with a byte-order mark (spreadsheet "Unicode text" exports); null for binary. */
export function textOf(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le')
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.subarray(2))
    swapped.swap16()
    return swapped.toString('utf16le')
  }
  return buf.includes(0) ? null : buf.toString('utf8')
}

const git = (root, args, opts = {}) => execFileSync('git', ['-C', root, ...args], { maxBuffer: 1 << 30, ...opts })

/** Findings across the working tree: ['path:line:col rule']. */
export function scanTree(root) {
  const files = git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
    .toString('utf8').split('\0').filter(Boolean)
  const allow = instanceAllowances(root)
  const out = []
  for (const path of [...new Set(files)]) {
    for (const f of scanText(path)) out.push(`(file name) ${path} ${f.rule}`)
    let buf
    try {
      buf = readFileSync(join(root, path))
    } catch {
      continue // deleted in the working tree
    }
    const text = textOf(buf)
    if (text === null) continue // binary
    for (const f of scanText(text, path, allow)) out.push(`${path}:${position(text, f.offset)} ${f.rule}`)
  }
  return out
}

/** Findings in every commit message and every blob in the history. */
export function scanHistory(root) {
  let hasCommits = true
  try {
    git(root, ['rev-parse', '--verify', '-q', 'HEAD'], { stdio: 'ignore' })
  } catch {
    hasCommits = false
  }
  if (!hasCommits) return []
  const allow = instanceAllowances(root)
  const out = []
  const log = git(root, ['log', '--all', '--format=%H%n%an <%ae>%n%cn <%ce>%n%B%x00']).toString('utf8')
  for (const entry of log.split('\0')) {
    const commit = entry.trim().split('\n')[0]
    for (const f of scanText(entry, '', allow)) out.push(`commit ${commit?.slice(0, 12)} (message or identity) ${f.rule}`)
  }
  const tags = git(root, ['for-each-ref', 'refs/tags', '--format=%(refname:short)%0a%(taggername) %(taggeremail)%0a%(contents)%00']).toString('utf8')
  for (const entry of tags.split('\0')) {
    for (const f of scanText(entry, '', allow)) out.push(`tag ${entry.trim().split('\n')[0]} (message or identity) ${f.rule}`)
  }
  const objects = git(root, ['rev-list', '--all', '--objects']).toString('utf8').split('\n').filter(Boolean)
  const paths = new Set()
  const seen = new Set()
  for (const line of objects) {
    const [sha, ...rest] = line.split(' ')
    const path = rest.join(' ')
    if (path && !paths.has(path)) {
      paths.add(path)
      for (const f of scanText(path)) out.push(`(file name in history) ${path} ${f.rule}`)
    }
    if (seen.has(sha)) continue
    seen.add(sha)
    if (git(root, ['cat-file', '-t', sha]).toString().trim() !== 'blob') continue
    const text = textOf(git(root, ['cat-file', 'blob', sha]))
    if (text === null) continue
    for (const f of scanText(text, path, allow)) out.push(`blob ${sha.slice(0, 12)} (${path}):${position(text, f.offset)} ${f.rule}`)
  }
  return out
}

function main(argv) {
  const rootFlag = argv.indexOf('--root')
  const root = rootFlag >= 0 ? argv[rootFlag + 1] : join(HERE, '..')
  const findings = scanTree(root)
  if (argv.includes('--history')) findings.push(...scanHistory(root))
  if (findings.length > 0) {
    process.stderr.write(`check-sanitised: ${findings.length} finding(s):\n${findings.map((f) => `  ${f}\n`).join('')}`)
    return 1
  }
  const scope = argv.includes('--history') ? 'working tree and history' : 'working tree'
  const rules = TOKENS.length > 0 ? `structural rules and ${TOKENS.length} private tokens` : 'structural rules only; no local deny-list'
  process.stdout.write(`check-sanitised: ok (${scope}; ${rules})\n`)
  return 0
}

// realpathSync: run through a symbolic link (a checkout under a linked folder) it is still the main module
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) process.exitCode = main(process.argv.slice(2))
