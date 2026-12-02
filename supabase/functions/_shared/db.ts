// The database through PostgREST's RPC endpoint with the service-role (or secret) key. Every
// Enable Banking write is one of the eb_* functions (migration 20261022040100), which check
// the run, set app.job for the audit actor and run under one transaction each, so the
// functions never touch a table directly. Created only after the caller check passed.
import { CodedError, type Env, type Fetch } from './http.ts'

const TIMEOUT_MS = 60_000

export class DbCallError extends CodedError {
  constructor(readonly sqlstate: string, status: number, readonly detail: string) {
    super(`db_${sqlstate}`, status)
    this.name = 'DbCallError'
  }
}

export type Rpc = <T = unknown>(name: string, args: Record<string, unknown>) => Promise<T>

export function serviceRpc(env: Env, fetchFn: Fetch): Rpc {
  const url = env.get('SUPABASE_URL')
  const key = env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!url || !key) throw new CodedError('supabase_env_missing')
  const base = `${url.replace(/\/+$/, '')}/rest/v1/rpc`
  const headers: Record<string, string> = { apikey: key, 'content-type': 'application/json', accept: 'application/json' }
  if (key.split('.').length === 3) headers.authorization = `Bearer ${key}` // a legacy JWT key
  return async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
    if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new CodedError('db_function_name')
    let res: Response
    try {
      res = await fetchFn(`${base}/${name}`, {
        method: 'POST', headers, body: JSON.stringify(args), signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    } catch {
      throw new CodedError('db_unreachable', 503)
    }
    const text = await res.text()
    let body: unknown = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = null
    }
    if (!res.ok) {
      const e = (body ?? {}) as { code?: unknown; message?: unknown }
      const code = typeof e.code === 'string' && /^[A-Z0-9]{5}$/.test(e.code) ? e.code : `http${res.status}`
      throw new DbCallError(code, res.status, typeof e.message === 'string' ? e.message.slice(0, 300) : '')
    }
    return body as T
  }
}
