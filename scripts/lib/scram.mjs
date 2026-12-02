// SCRAM-SHA-256 verifiers in the form Postgres stores them (RFC 5802, RFC 7677; PostgreSQL's
// src/common/scram-common.c), computed locally so that a Claude role's password never reaches
// the database, the dashboard or a log: only the verifier does (docs/data-model.md §3; used by
// scripts/claude-role-password.sh, SETUP.md "Add-on 3").
//
//   SaltedPassword = PBKDF2-HMAC-SHA-256(password, salt, iterations, 32 bytes)
//   ClientKey      = HMAC-SHA-256(SaltedPassword, "Client Key");  StoredKey = SHA-256(ClientKey)
//   ServerKey      = HMAC-SHA-256(SaltedPassword, "Server Key")
//   verifier       = SCRAM-SHA-256$<iterations>:<base64 salt>$<base64 StoredKey>:<base64 ServerKey>
//
// Postgres passes the password through SASLprep first, which leaves printable ASCII unchanged;
// this helper accepts printable ASCII only, so the two always agree. As a command it reads the
// password on stdin (never from its arguments) and prints only the verifier:
//
//   printf '%s' "$password" | node scripts/lib/scram.mjs
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

/** Postgres's scram_iterations default. */
export const ITERATIONS = 4096
/** Postgres's SCRAM_DEFAULT_SALT_LEN. */
export const SALT_BYTES = 16

const PRINTABLE_ASCII = /^[\x20-\x7e]+$/

/**
 * @param {string} password printable ASCII
 * @param {Buffer} salt
 * @param {number} iterations
 * @returns {{ saltedPassword: Buffer, clientKey: Buffer, storedKey: Buffer, serverKey: Buffer }}
 */
export function scramKeys(password, salt, iterations) {
  if (typeof password !== 'string' || !PRINTABLE_ASCII.test(password)) {
    throw new Error('the password must be printable ASCII')
  }
  if (!Number.isInteger(iterations) || iterations < 1) throw new Error('iterations must be a positive integer')
  const saltedPassword = pbkdf2Sync(Buffer.from(password, 'utf8'), salt, iterations, 32, 'sha256')
  const clientKey = createHmac('sha256', saltedPassword).update('Client Key').digest()
  const storedKey = createHash('sha256').update(clientKey).digest()
  const serverKey = createHmac('sha256', saltedPassword).update('Server Key').digest()
  return { saltedPassword, clientKey, storedKey, serverKey }
}

/**
 * The verifier for `alter role … password '<verifier>'`.
 * @param {string} password printable ASCII
 * @param {{ salt?: Buffer, iterations?: number }} [options] a random 16-byte salt and 4096 iterations by default
 */
export function scramVerifier(password, { salt = randomBytes(SALT_BYTES), iterations = ITERATIONS } = {}) {
  const { storedKey, serverKey } = scramKeys(password, salt, iterations)
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`
}

/**
 * The parts of a verifier (Postgres's parse_scram_secret).
 * @param {string} verifier
 * @returns {{ iterations: number, salt: Buffer, storedKey: Buffer, serverKey: Buffer }}
 */
export function parseVerifier(verifier) {
  const m = /^SCRAM-SHA-256\$(\d+):([A-Za-z0-9+/=]+)\$([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+)$/.exec(verifier)
  if (!m) throw new Error('not a SCRAM-SHA-256 verifier')
  return {
    iterations: Number(m[1]), salt: Buffer.from(m[2], 'base64'),
    storedKey: Buffer.from(m[3], 'base64'), serverKey: Buffer.from(m[4], 'base64'),
  }
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url
  } catch {
    return false
  }
}

if (isMain()) {
  if (process.argv.length > 2) {
    process.stderr.write('scram: the password is read on stdin, never from arguments\n')
    process.exit(2)
  }
  const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '')
  if (password.length < 16 || !PRINTABLE_ASCII.test(password)) {
    process.stderr.write('scram: expected one line of at least 16 printable ASCII characters on stdin\n')
    process.exit(1)
  }
  process.stdout.write(`${scramVerifier(password)}\n`)
}
