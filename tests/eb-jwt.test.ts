// The Enable Banking JWT helper (docs/bank-sync.md §2): RS256 with kid = the application id,
// iss/aud/iat/exp as the API requires, from a base64 PKCS#8 key in the secret the connection
// names. The key is generated here for the test and never written anywhere.
import { describe, expect, test } from 'vitest'
import { b64urlToBytes, b64urlToText, bytesToB64 } from '../supabase/functions/_shared/b64.ts'
import { EB_AUD, EB_ISS, ebJwtProvider, importEbKey, keySecretNameOk, mintEbJwt } from '../supabase/functions/_shared/eb-jwt.ts'
import type { Env } from '../supabase/functions/_shared/http.ts'

const APP_ID = '11111111-2222-4333-8444-555555555555'

async function testKey() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'])
  const der = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
  return { pair, b64: bytesToB64(der), der }
}
const envOf = (values: Record<string, string>): Env => ({ get: (k) => values[k] })

async function verifies(token: string, publicKey: CryptoKey): Promise<boolean> {
  const [h, p, s] = token.split('.') as [string, string, string]
  return crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, b64urlToBytes(s) as BufferSource, new TextEncoder().encode(`${h}.${p}`))
}

describe('Enable Banking JWT', () => {
  test('RS256, kid = the application id, iss, aud, iat and exp one hour later; the signature verifies', async () => {
    const { pair, b64 } = await testKey()
    const token = await mintEbJwt(APP_ID, await importEbKey(b64), 1_792_000_000)
    const [h, p] = token.split('.') as [string, string]
    expect(JSON.parse(b64urlToText(h))).toEqual({ typ: 'JWT', alg: 'RS256', kid: APP_ID })
    expect(JSON.parse(b64urlToText(p))).toEqual({ iss: EB_ISS, aud: EB_AUD, iat: 1_792_000_000, exp: 1_792_003_600 })
    expect([EB_ISS, EB_AUD]).toEqual(['enablebanking.com', 'api.enablebanking.com'])
    expect(await verifies(token, pair.publicKey)).toBe(true)
    expect(token).not.toMatch(/[+/=]/)
  })

  test('the secret may hold the DER or the PEM file, base64-encoded', async () => {
    const { pair, der } = await testKey()
    const body = bytesToB64(der).match(/.{1,64}/g)!.join('\n')
    const pem = `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`
    const pemB64 = bytesToB64(new TextEncoder().encode(pem))
    const jwt = ebJwtProvider(envOf({ EB_SANDBOX_KEY_B64: pemB64 }), 'EB_SANDBOX_KEY_B64', APP_ID, () => 1_792_000_000_000)
    expect(await verifies(await jwt(), pair.publicKey)).toBe(true)
  })

  test('one token per invocation, minted on first use with the provider\'s clock', async () => {
    const { b64 } = await testKey()
    let calls = 0
    const jwt = ebJwtProvider(envOf({ EB_PRIVATE_KEY_1_B64: b64 }), 'EB_PRIVATE_KEY_1_B64', APP_ID, () => {
      calls += 1
      return 1_800_000_000_500
    })
    const [a, b] = [await jwt(), await jwt()]
    expect(a).toBe(b)
    expect(calls).toBe(1)
    expect(JSON.parse(b64urlToText(a.split('.')[1]!))).toMatchObject({ iat: 1_800_000_000, exp: 1_800_003_600 })
  })

  test('only EB_*_B64 secrets are read; a missing, foreign or broken key is a coded error', async () => {
    expect(['EB_PRIVATE_KEY_1_B64', 'EB_SANDBOX_KEY_B64', 'EB_PRIVATE_KEY_2_B64'].every(keySecretNameOk)).toBe(true)
    expect(['SUPABASE_SERVICE_ROLE_KEY', 'CRON_SECRET', 'EB_KEY', 'eb_private_key_1_b64', 'EB_X_B64; rm'].some(keySecretNameOk)).toBe(false)
    const env = envOf({ SUPABASE_SERVICE_ROLE_KEY: 'sb_secret', EB_BROKEN_B64: bytesToB64(new Uint8Array([1, 2, 3])),
      EB_RSA_B64: bytesToB64(new TextEncoder().encode('-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----\n')) })
    await expect(ebJwtProvider(env, 'SUPABASE_SERVICE_ROLE_KEY', APP_ID)()).rejects.toMatchObject({ code: 'eb_key_name_invalid' })
    await expect(ebJwtProvider(env, 'EB_MISSING_B64', APP_ID)()).rejects.toMatchObject({ code: 'eb_key_missing' })
    await expect(ebJwtProvider(env, 'EB_BROKEN_B64', APP_ID)()).rejects.toMatchObject({ code: 'eb_key_invalid' })
    await expect(ebJwtProvider(env, 'EB_RSA_B64', APP_ID)()).rejects.toMatchObject({ code: 'eb_key_not_pkcs8' })
  })
})
