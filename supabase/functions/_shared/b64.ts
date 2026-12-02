// Base64 and base64url without Node or Deno specifics (atob/btoa exist in both and in browsers).

export function bytesToB64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

export function b64ToBytes(b64: string): Uint8Array {
  const s = atob(b64.replace(/\s+/g, ''))
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
  return out
}

export const bytesToB64url = (bytes: Uint8Array) => bytesToB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

export function b64urlToBytes(text: string): Uint8Array {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/')
  return b64ToBytes(b64 + '='.repeat((4 - (b64.length % 4)) % 4))
}

export const textToB64url = (text: string) => bytesToB64url(new TextEncoder().encode(text))
export const b64urlToText = (text: string) => new TextDecoder().decode(b64urlToBytes(text))

/** 32 random bytes as 43 base64url characters: the callback's single-use state nonce. */
export function randomNonce(): string {
  return bytesToB64url(crypto.getRandomValues(new Uint8Array(32)))
}
