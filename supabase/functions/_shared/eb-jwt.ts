// Enable Banking JWTs (docs/bank-sync.md §2; research.md §1): RS256, header kid = the
// application id, claims iss enablebanking.com, aud api.enablebanking.com, iat and exp = iat +
// 1 h, minted fresh in every invocation with WebCrypto. The private key is the base64 of the
// PKCS#8 key (DER, or the PEM file itself, both accepted) in the Edge Function secret that the
// connection's key_secret_name names, e.g. EB_PRIVATE_KEY_1_B64 or EB_SANDBOX_KEY_B64. Only names
// of that shape are read, so a connection row can never point the function at another secret.
import { b64ToBytes, textToB64url, bytesToB64url } from './b64.ts'
import { CodedError, type Env } from './http.ts'

export const EB_ISS = 'enablebanking.com'
export const EB_AUD = 'api.enablebanking.com'
export const EB_JWT_LIFETIME = 3600

const KEY_NAME = /^EB_[A-Z0-9_]{1,60}_B64$/
export const keySecretNameOk = (name: string) => KEY_NAME.test(name)

/** The DER bytes of a base64 secret holding either DER or a PEM "PRIVATE KEY" block. */
function derOf(secret: string): Uint8Array {
  const bytes = b64ToBytes(secret.trim())
  const text = new TextDecoder().decode(bytes.subarray(0, 64))
  if (!text.startsWith('-----BEGIN')) return bytes
  const pem = new TextDecoder().decode(bytes)
  if (/-----BEGIN (RSA |ENCRYPTED )PRIVATE KEY-----/.test(pem)) throw new CodedError('eb_key_not_pkcs8')
  const body = /-----BEGIN PRIVATE KEY-----([\s\S]+?)-----END PRIVATE KEY-----/.exec(pem)?.[1]
  if (!body) throw new CodedError('eb_key_invalid')
  return b64ToBytes(body)
}

export async function importEbKey(secret: string): Promise<CryptoKey> {
  let der: Uint8Array
  try {
    der = derOf(secret)
  } catch (e) {
    throw e instanceof CodedError ? e : new CodedError('eb_key_invalid')
  }
  try {
    return await crypto.subtle.importKey('pkcs8', der as BufferSource, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'])
  } catch {
    throw new CodedError('eb_key_invalid')
  }
}

export async function mintEbJwt(applicationId: string, key: CryptoKey, nowSeconds = Math.floor(Date.now() / 1000)): Promise<string> {
  const header = textToB64url(JSON.stringify({ typ: 'JWT', alg: 'RS256', kid: applicationId }))
  const claims = textToB64url(JSON.stringify({ iss: EB_ISS, aud: EB_AUD, iat: nowSeconds, exp: nowSeconds + EB_JWT_LIFETIME }))
  const input = new TextEncoder().encode(`${header}.${claims}`)
  const signature = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, input))
  return `${header}.${claims}.${bytesToB64url(signature)}`
}

/**
 * A JWT provider for one invocation: the key is read from the named secret and the token
 * minted on first use, then reused (it lives an hour; an invocation lives at most 150 s).
 */
export function ebJwtProvider(env: Env, keySecretName: string, applicationId: string, now = () => Date.now()): () => Promise<string> {
  let token: Promise<string> | null = null
  return () => {
    token ??= (async () => {
      if (!keySecretNameOk(keySecretName)) throw new CodedError('eb_key_name_invalid')
      const secret = env.get(keySecretName)
      if (!secret) throw new CodedError('eb_key_missing')
      return mintEbJwt(applicationId, await importEbKey(secret), Math.floor(now() / 1000))
    })()
    return token
  }
}
