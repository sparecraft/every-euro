// Per-phone conveniences only (the last budget opened). Storage can be unavailable (private
// mode); every access is guarded and the app works without it.
export function remember(key: string, value: string): void {
  try {
    localStorage.setItem(`every-euro:${key}`, value)
  } catch {
    /* not available */
  }
}

export function recall(key: string): string | null {
  try {
    return localStorage.getItem(`every-euro:${key}`)
  } catch {
    return null
  }
}

export function forget(key: string): void {
  try {
    localStorage.removeItem(`every-euro:${key}`)
  } catch {
    /* not available */
  }
}
