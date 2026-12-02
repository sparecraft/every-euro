// Route-level code splitting (React.lazy): a screen's module loads the first time it is shown,
// so the first paint carries only the shell, the router and the Supabase client.
import { lazy, type ComponentType, type LazyExoticComponent } from 'react'
import { applyPendingUpdate } from '../pwa/update'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyComponent = ComponentType<any>

/**
 * React.lazy for a named export. A chunk the page could not load and is reloading for
 * (reloadOnStaleChunks: the import resolves to nothing) keeps the screen's loading state until
 * the new build is in, rather than flashing an error.
 */
export function lazyNamed<M extends Record<K, AnyComponent>, K extends keyof M>(
  load: () => Promise<M>, name: K,
): LazyExoticComponent<M[K]> {
  return lazy(() => load().then((m: M | undefined) => (m ? { default: m[name] } : new Promise<never>(() => undefined))))
}

/** An error from loading a screen's code (a chunk an old build names that a deploy removed). */
export function isChunkLoadError(e: unknown): boolean {
  const message = e instanceof Error ? e.message : String(e)
  return /dynamically imported module|Importing a module script failed|Unable to preload CSS|MIME type|Loading chunk/i.test(message)
}

const RELOADED = 'every-euro:chunk-reload'

/**
 * A new deploy replaces the hashed chunks an open page was built with; loading one of the old
 * ones then fails. Load the new build instead (the waiting service worker's when there is one,
 * else a reload, which fetches it), at most once a minute so a real outage cannot loop; past
 * that the error reaches the screen (pages/RouteError) with a button to reload.
 */
export function reloadOnStaleChunks(): void {
  window.addEventListener('vite:preloadError', (event) => {
    let last = 0
    try {
      last = Number(sessionStorage.getItem(RELOADED) ?? 0)
      if (Date.now() - last < 60_000) return
      sessionStorage.setItem(RELOADED, String(Date.now()))
    } catch {
      /* no storage: still reload once for this event */
    }
    event.preventDefault()
    if (!applyPendingUpdate()) window.location.reload()
  })
}
