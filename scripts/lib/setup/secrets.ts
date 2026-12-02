// The setup CLI's secret handling (SETUP.md; AGENTS.md "Hard rules"). Secrets come in through
// files or environment variables, go out only to mode-600 gitignored files or the database, and
// are never printed: every function here returns names and counts, never values.
import { createPrivateKey, randomInt } from 'node:crypto'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from 'node:fs'

export const ENV_SECRETS = 'supabase/.env.secrets'
export const CREDENTIALS = 'setup.credentials.local.txt'

const NAME = /^[A-Z][A-Z0-9_]*$/

/** Mode bits for group and others are all clear (the file is the owner's alone). */
export function ownerOnly(path: string): boolean {
  return (statSync(path).mode & 0o077) === 0
}

/**
 * Sets NAME=value lines in an env file (supabase secrets set --env-file reads it), keeping every
 * other line, creating it mode 600 and tightening an existing one to 600. Returns the names set.
 */
export function upsertEnvFile(path: string, entries: Record<string, string>): string[] {
  for (const [name, value] of Object.entries(entries)) {
    if (!NAME.test(name)) throw new Error(`not a secret name: ${name}`)
    if (/[\r\n]/.test(value) || value === '') throw new Error(`the value for ${name} is empty or spans lines`)
  }
  const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter((l, i, all) => l !== '' || i < all.length - 1) : []
  const pending = new Map(Object.entries(entries))
  const out = lines.map((line) => {
    const name = /^([A-Z][A-Z0-9_]*)=/.exec(line)?.[1]
    if (name && pending.has(name)) {
      const next = `${name}=${pending.get(name)}`
      pending.delete(name)
      return next
    }
    return line
  })
  for (const [name, value] of pending) out.push(`${name}=${value}`)
  const fd = openSync(path, 'w', 0o600)
  try {
    writeSync(fd, `${out.join('\n')}\n`)
  } finally {
    closeSync(fd)
  }
  chmodSync(path, 0o600)
  return Object.keys(entries)
}

/** The names an env file sets, never their values. */
export function envFileNames(path: string): string[] {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').map((l) => /^([A-Z][A-Z0-9_]*)=/.exec(l)?.[1]).filter((n): n is string => !!n)
}

/**
 * An Enable Banking private key (the .pem the Control Panel downloads, PKCS#1 or PKCS#8, never
 * encrypted) as base64 PKCS#8 DER: what supabase/functions/_shared/eb-jwt.ts importEbKey() reads.
 */
export function ebKeySecret(pem: string): string {
  let key
  try {
    key = createPrivateKey({ key: pem, format: 'pem' })
  } catch {
    throw new Error('the file is not an unencrypted PEM private key (Enable Banking gives a .pem when you register the application)')
  }
  if (key.asymmetricKeyType !== 'rsa') throw new Error(`the key is ${key.asymmetricKeyType ?? 'unknown'}, not RSA`)
  return key.export({ type: 'pkcs8', format: 'der' }).toString('base64')
}

/**
 * A first password: 20 characters from letters and digits without look-alikes (≥ 12, AGENTS.md
 * decision 5), with at least one upper-case letter, one lower-case letter and one digit, as
 * supabase/config.toml's password_requirements demands. About one draw in twenty lacks a digit,
 * so a draw that misses a class is drawn again.
 */
export function newPassword(length = 20): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  for (;;) {
    const p = Array.from({ length }, () => alphabet[randomInt(alphabet.length)]).join('')
    if (/[A-Z]/.test(p) && /[a-z]/.test(p) && /[0-9]/.test(p)) return p
  }
}

/** Appends one sign-in to the mode-600 credentials file, header first. */
export function appendCredential(path: string, appOrigin: string, email: string, password: string): void {
  const fresh = !existsSync(path)
  const fd = openSync(path, 'a', 0o600)
  try {
    if (fresh) {
      writeSync(fd, [
        '# First sign-ins made by scripts/setup.ts bootstrap. Each person signs in once at the address',
        `# below and is asked for a new password at once. Hand each line over in person or through a`,
        '# password manager, then delete this file. Never commit it, paste it into a chat, or email it.',
        `# ${appOrigin}`,
        '',
      ].join('\n'))
    }
    writeSync(fd, `${email}\t${password}\n`)
  } finally {
    closeSync(fd)
  }
  chmodSync(path, 0o600)
}

/**
 * Creates a confirmed email+password login through the Auth Admin API with the service role key
 * (or an sb_secret_ key). Returns the new user's id. The key comes from the environment only.
 */
export async function createAuthUser(
  supabaseUrl: string, serviceKey: string, email: string, password: string, displayName: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const res = await fetchImpl(`${supabaseUrl}/auth/v1/admin/users`, {
    method: 'POST',
    headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, email_confirm: true, user_metadata: { display_name: displayName } }),
  })
  if (!res.ok) {
    let code = ''
    try {
      const body = await res.json() as { error_code?: string; code?: string | number }
      code = String(body.error_code ?? body.code ?? '')
    } catch {
      // no body
    }
    throw new Error(`the Auth Admin API refused to create ${email}: HTTP ${res.status}${code ? ` (${code})` : ''}`)
  }
  const user = await res.json() as { id?: string }
  if (!user.id) throw new Error(`the Auth Admin API returned no id for ${email}`)
  return user.id
}

/** Where a person's own setup secrets live outside any repository: ${XDG_CONFIG_HOME:-~/.config}/every-euro. */
export function configDir(env: Record<string, string | undefined>): string {
  const base = env.XDG_CONFIG_HOME || (env.HOME ? `${env.HOME}/.config` : '')
  if (!base) throw new Error('neither HOME nor XDG_CONFIG_HOME is set')
  return `${base}/every-euro`
}

/**
 * Writes a whole env file of single-quoted NAME='value' lines, mode 600 in a mode-700 directory:
 * node --env-file, a shell's `.` and supabase's --env-file all read it the same way. A value
 * holding a quote or a line break is refused rather than escaped.
 */
export function writeSecretEnv(path: string, entries: Record<string, string>): string[] {
  for (const [name, value] of Object.entries(entries)) {
    if (!NAME.test(name)) throw new Error(`not a secret name: ${name}`)
    if (value === '' || /['\r\n]/.test(value)) throw new Error(`the value for ${name} is empty or holds a quote or line break`)
  }
  const dir = path.slice(0, path.lastIndexOf('/'))
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const fd = openSync(path, 'w', 0o600)
  try {
    writeSync(fd, `${Object.entries(entries).map(([n, v]) => `${n}='${v}'`).join('\n')}\n`)
  } finally {
    closeSync(fd)
  }
  chmodSync(path, 0o600)
  return Object.keys(entries)
}
