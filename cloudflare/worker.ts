// The Worker beside the app's static files (docs/self-host.md §2). Cloudflare serves
// every file in app/dist, and every page load that matches no file gets index.html, without
// running this script. It runs for two things only:
// - scheduled(): the daily keep-alive for the Supabase project (AGENTS.md decision 12,
//   bank-sync.md §9), calling the heartbeat() RPC with the publishable key, a public value;
// - fetch(): a request that matches no file and is not a page load. A hashed file the build no
//   longer has (an open page from before a deploy asking for its old chunks) is a plain 404, not
//   the app; so is anything else that is not after a page. A page load Cloudflare did not
//   recognise as one (no Sec-Fetch-Mode) still gets the app, with its query string intact: the
//   bank's return to /auth/callback carries its code and state there.
import raw from '../instance.json'
import { securityHeaders, validateInstance } from './instance.ts'

const instance = validateInstance(raw)
const SECURITY_HEADERS = securityHeaders(instance)

export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> }
}

/** POSTs to heartbeat(); throws when Supabase does not answer 2xx, so the cron run shows failed. */
export async function heartbeat(): Promise<void> {
  const res = await fetch(`${instance.supabaseUrl}/rest/v1/rpc/heartbeat`, {
    method: 'POST',
    headers: { apikey: instance.supabasePublishableKey, 'content-type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(20_000),
  })
  if (!res.ok) throw new Error(`heartbeat: Supabase answered ${res.status}`)
}

function withSecurityHeaders(res: Response): Response {
  const out = new Response(res.body, res)
  // set, not append: whether _headers also reaches a response made here is not documented
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) out.headers.set(name, value)
  return out
}

function notFound(): Response {
  return withSecurityHeaders(new Response('Not found\n', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } }))
}

export default {
  async scheduled(_controller: unknown, _env: Env, _ctx: unknown): Promise<void> {
    await heartbeat()
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url)
    if (pathname.startsWith('/assets/')) return notFound()
    const pageLoad = (request.method === 'GET' || request.method === 'HEAD') && (request.headers.get('accept') ?? '').includes('text/html')
    if (!pageLoad) return notFound()
    // The request itself, never '/index.html': through the binding that answers 307 to '/',
    // losing the query string. No file matches, so the single-page fallback answers index.html.
    return withSecurityHeaders(await env.ASSETS.fetch(request))
  },
}
