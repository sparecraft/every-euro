// The Cloudflare Worker (cloudflare/worker.ts, docs/self-host.md §2): the daily
// keep-alive, and the answers for requests that match no file and are not page loads.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import worker, { heartbeat, type Env } from '../cloudflare/worker.ts'
import { loadInstance, ROOT } from '../scripts/instance.ts'

const instance = loadInstance()
const APP = instance.appOrigin

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('heartbeat', () => {
  test('runs daily from the cron and POSTs to the heartbeat RPC with only the publishable key', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)

    await worker.scheduled({}, {} as Env, {})

    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(`${instance.supabaseUrl}/rest/v1/rpc/heartbeat`)
    expect(init.method).toBe('POST')
    expect(init.headers).toEqual({ apikey: instance.supabasePublishableKey, 'content-type': 'application/json' })
    expect(init.body).toBe('{}')
  })

  test('fails the cron run when Supabase refuses', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 401 })))
    await expect(heartbeat()).rejects.toThrow('heartbeat: Supabase answered 401')
  })
})

describe('requests that match no file', () => {
  const index = '<!doctype html><title>Every Euro</title>'
  function assets(withCsp = false) {
    const fetch = vi.fn(async (_req: Request) => new Response(index, {
      status: 200,
      headers: { 'content-type': 'text/html', ...(withCsp ? { 'content-security-policy': "default-src 'self'" } : {}) },
    }))
    return { env: { ASSETS: { fetch } } as Env, fetch }
  }
  const get = (path: string, headers: Record<string, string> = {}, method = 'GET') => new Request(`${APP}${path}`, { method, headers })

  test('an old hashed file is a plain 404 with the security headers, never the app', async () => {
    const { env, fetch } = assets()
    const res = await worker.fetch(get('/assets/index-old.js', { accept: '*/*' }), env)
    expect(res.status).toBe(404)
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(res.headers.get('content-security-policy')).toMatch(/^default-src 'self'; connect-src/)
    expect(fetch).not.toHaveBeenCalled()
    // even when a browser asks for it as a page
    expect((await worker.fetch(get('/assets/gone.css', { accept: 'text/html' }), env)).status).toBe(404)
  })

  test('anything else that is not after a page is a 404', async () => {
    const { env, fetch } = assets()
    expect((await worker.fetch(get('/favicon.ico', { accept: 'image/*' }), env)).status).toBe(404)
    expect((await worker.fetch(get('/api/thing'), env)).status).toBe(404)
    expect((await worker.fetch(get('/auth/callback', { accept: 'text/html' }, 'POST'), env)).status).toBe(404)
    expect(fetch).not.toHaveBeenCalled()
  })

  test('a page load Cloudflare did not take for one gets the app, query string intact', async () => {
    const { env, fetch } = assets()
    const req = get('/auth/callback?code=c-1&state=s-1', { accept: 'text/html,application/xhtml+xml' })
    const res = await worker.fetch(req, env)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe(index)
    // the request itself goes to the binding: '/index.html' would answer 307 and lose the query
    expect(fetch).toHaveBeenCalledOnce()
    expect(fetch.mock.calls[0]![0].url).toBe(`${APP}/auth/callback?code=c-1&state=s-1`)
    expect(res.headers.get('content-security-policy')).toMatch(/connect-src 'self' https:\/\/(?:[a-z0-9]{20}|your-project-ref)\.supabase\.co wss:/)
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow')
  })

  test('the CSP is set once even if the files\' headers already carried one', async () => {
    const { env } = assets(true)
    const res = await worker.fetch(get('/b/x/add', { accept: 'text/html' }), env)
    const csp = res.headers.get('content-security-policy')!
    expect(csp).toMatch(/^default-src 'self'; connect-src/)
    expect(csp).not.toContain(', ')
  })
})

describe('wrangler.jsonc', () => {
  // Comments are whole lines in this file; none sits inside a string.
  const config = JSON.parse(
    readFileSync(join(ROOT, 'wrangler.jsonc'), 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n'),
  ) as Record<string, unknown>

  test('keeps the settings the move relies on', () => {
    expect(config.name).toBe(instance.workerName)
    expect(config.main).toBe('cloudflare/worker.ts')
    // page loads that match no file get index.html without running the Worker only from this date
    expect(String(config.compatibility_date) >= '2025-04-01').toBe(true)
    expect(config.assets).toEqual({ directory: 'app/dist', binding: 'ASSETS', not_found_handling: 'single-page-application' })
    expect(config.triggers).toEqual({ crons: ['41 3 * * *'] })
    expect(config.workers_dev).toBe(true)
  })

  test('keeps logs off and holds no vars', () => {
    // the bank callback's address carries its code and state (bank-sync.md §2)
    expect(config.observability).toEqual({ enabled: false })
    // a deploy deletes vars not in this file; the Worker reads instance.json instead
    expect(config).not.toHaveProperty('vars')
    expect(JSON.stringify(config)).not.toContain('run_worker_first')
  })
})
