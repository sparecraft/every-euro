// The instance's public settings (docs/self-host.md): instance.json at the repo root is the one
// source for the app's name and address, the Supabase project, the Worker's name and the contact
// address on the legal pages. This module
// checks it and turns it into the response headers; the Worker, the app build
// (app/vite.config.ts) and scripts/instance.ts all use it. Plain TypeScript with no imports, so
// Node runs it with its type stripping and Wrangler bundles it as it is.

export interface Instance {
  /** The app's one address: CORS, the bank callback and the Auth site URL follow it. */
  readonly appOrigin: string
  /** Addresses the app has moved away from, still allowed by CORS until the phones have moved. */
  readonly formerOrigins: readonly string[]
  /** https://<project-ref>.supabase.co */
  readonly supabaseUrl: string
  /** sb_publishable_… (public; in every page's JavaScript, row-level security protects the data) */
  readonly supabasePublishableKey: string
  /** The Worker's name; a workers.dev address starts with it. */
  readonly workerName: string
  /** The name on the legal pages and the installed app (optional; default "Every Euro"). */
  readonly appName: string
  /** The operator's contact address on the legal pages (optional; CONTACT_EMAIL until set). */
  readonly contactEmail: string
}

/** The template's values: valid for tests and `--check`, refused by `--deployable`. */
export const PLACEHOLDER_SUBDOMAIN = 'choose-a-subdomain'
export const PLACEHOLDER_SUPABASE_URL = 'https://your-project-ref.supabase.co'
export const PLACEHOLDER_PUBLISHABLE_KEY = 'sb_publishable_placeholder'
export const PLACEHOLDER_CONTACT_EMAIL = 'CONTACT_EMAIL'
export const DEFAULT_APP_NAME = 'Every Euro'

const KEYS = ['appName', 'appOrigin', 'formerOrigins', 'supabaseUrl', 'supabasePublishableKey', 'workerName', 'contactEmail']

function httpsOrigin(value: unknown, name: string): string {
  let url: URL
  try {
    url = new URL(String(value))
  } catch {
    throw new Error(`instance.json: ${name} is not an address`)
  }
  if (typeof value !== 'string' || url.protocol !== 'https:' || url.origin !== value) {
    throw new Error(`instance.json: ${name} must be an https origin with no path or trailing slash`)
  }
  return value
}

/** instance.json's object, checked; throws with the first thing wrong. */
export function validateInstance(raw: unknown): Instance {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('instance.json must hold an object')
  const o = raw as Record<string, unknown>
  const extra = Object.keys(o).filter((k) => !KEYS.includes(k))
  if (extra.length > 0) throw new Error(`instance.json: unknown keys ${extra.join(', ')}`)

  const appOrigin = httpsOrigin(o.appOrigin, 'appOrigin')
  if (!Array.isArray(o.formerOrigins)) throw new Error('instance.json: formerOrigins must be a list (empty once the old address is gone)')
  const formerOrigins = o.formerOrigins.map((v, i) => httpsOrigin(v, `formerOrigins[${i}]`))
  if (formerOrigins.includes(appOrigin)) throw new Error('instance.json: appOrigin is also among formerOrigins')

  const supabaseUrl = httpsOrigin(o.supabaseUrl, 'supabaseUrl')
  if (supabaseUrl !== PLACEHOLDER_SUPABASE_URL && !/^https:\/\/[a-z0-9]{20}\.supabase\.co$/.test(supabaseUrl)) {
    throw new Error('instance.json: supabaseUrl must be https://<project-ref>.supabase.co')
  }
  const key = o.supabasePublishableKey
  if (typeof key !== 'string' || !/^sb_publishable_[A-Za-z0-9_-]+$/.test(key)) {
    throw new Error('instance.json: supabasePublishableKey must be an sb_publishable_ key, never a secret one')
  }
  const workerName = o.workerName
  if (typeof workerName !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(workerName)) {
    throw new Error('instance.json: workerName must be lower-case letters, digits and dashes')
  }
  const host = new URL(appOrigin).hostname
  if (host.endsWith('.workers.dev') && host.split('.')[0] !== workerName) {
    throw new Error(`instance.json: a workers.dev address is ${workerName}.<subdomain>.workers.dev`)
  }
  const appName = o.appName ?? DEFAULT_APP_NAME
  if (typeof appName !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N} '’.-]{0,39}$/u.test(appName)) {
    throw new Error('instance.json: appName must be 1–40 letters, digits, spaces, apostrophes, dots or dashes')
  }
  const contactEmail = o.contactEmail ?? PLACEHOLDER_CONTACT_EMAIL
  if (typeof contactEmail !== 'string'
    || (contactEmail !== PLACEHOLDER_CONTACT_EMAIL && !/^[^\s@<>"'&]+@[^\s@<>"'&]+\.[a-z]{2,}$/i.test(contactEmail))) {
    throw new Error('instance.json: contactEmail must be an email address (or CONTACT_EMAIL until you choose one)')
  }
  return { appName, appOrigin, formerOrigins, supabaseUrl, supabasePublishableKey: key, workerName, contactEmail }
}

/** Each template value instance.json still holds, by key; empty when the instance is real. */
export function placeholders(instance: Instance): string[] {
  const out: string[] = []
  if (new URL(instance.appOrigin).hostname.split('.').includes(PLACEHOLDER_SUBDOMAIN)) out.push('appOrigin')
  if (instance.supabaseUrl === PLACEHOLDER_SUPABASE_URL) out.push('supabaseUrl')
  if (instance.supabasePublishableKey === PLACEHOLDER_PUBLISHABLE_KEY) out.push('supabasePublishableKey')
  if (instance.contactEmail === PLACEHOLDER_CONTACT_EMAIL) out.push('contactEmail')
  return out
}

/** True while any template value is left: nothing may be deployed from it. */
export function isPlaceholder(instance: Instance): boolean {
  return placeholders(instance).length > 0
}

/**
 * The headers on every page and file. connect-src: the project's REST, Auth and Edge Functions
 * (https) and Realtime (wss). no-referrer also keeps the bank callback's address out of any
 * request (bank-sync.md §3).
 */
export function securityHeaders(instance: Instance): Record<string, string> {
  const project = instance.supabaseUrl.slice('https://'.length)
  return {
    'Content-Security-Policy':
      `default-src 'self'; connect-src 'self' https://${project} wss://${project}; object-src 'none'; ` +
      `base-uri 'self'; form-action 'self'; frame-ancestors 'none'`,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  }
}

/**
 * app/dist/_headers: the security headers on everything, and a year's cache for the hashed files
 * (a name never changes content). The content types come from Wrangler, by file extension.
 */
export function headersFile(instance: Instance): string {
  const lines = ['/*']
  for (const [name, value] of Object.entries(securityHeaders(instance))) lines.push(`  ${name}: ${value}`)
  lines.push('', '/assets/*', '  Cache-Control: public, max-age=31536000, immutable', '')
  return lines.join('\n')
}
