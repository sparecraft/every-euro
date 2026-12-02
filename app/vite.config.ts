import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'
import instanceJson from '../instance.json'
import { headersFile, validateInstance } from '../cloudflare/instance'

// instance.json: the app's address, its Supabase project and the headers that follow from them
// (docs/self-host.md)
const instance = validateInstance(instanceJson)

/** dist/_headers, which Cloudflare puts on every file it serves: the CSP and the asset cache. */
function cloudflareHeaders(): Plugin {
  return {
    name: 'every-euro:headers',
    apply: 'build',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: '_headers', source: headersFile(instance) })
    },
  }
}

export default defineConfig(({ command }) => ({
  // Supabase Storage is never used; src/lib/no-storage.ts stands in for its client (an absolute
  // path, so the dev server's dependency optimiser finds it too)
  resolve: {
    alias: { '@supabase/storage-js': decodeURIComponent(new URL('./src/lib/no-storage.ts', import.meta.url).pathname) },
  },
  // the build's stamp: the snapshot of screens kept on the phone for offline starts belongs to one
  // build (src/offline/persist.ts)
  // A build takes the Supabase project from instance.json, whatever app/.env says; only the dev
  // server still reads app/.env (to point at a local Supabase).
  define: {
    __BUILD_ID__: JSON.stringify(new Date().toISOString()),
    ...(command === 'build'
      ? {
          'import.meta.env.VITE_SUPABASE_URL': JSON.stringify(instance.supabaseUrl),
          'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY': JSON.stringify(instance.supabasePublishableKey),
        }
      : {}),
  },
  plugins: [
    react(),
    tailwindcss(),
    cloudflareHeaders(),
    VitePWA({
      // A new build waits until the person taps "A new version is ready" (src/pwa/update.ts), so the
      // app never swaps under an edit. src/pwa/update.ts registers the worker from the bundle (the
      // CSP in dist/_headers allows no inline script), hence no injected registerSW.js.
      registerType: 'prompt',
      injectRegister: false,
      manifest: {
        name: instance.appName,
        short_name: instance.appName,
        description: 'Private zero-based budgeting for one household.',
        lang: 'en-IE',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        // the canvas colour of src/styles/tokens.css (light)
        background_color: '#f2f3f6',
        theme_color: '#f2f3f6',
        // drawn by scripts/make-icons.mjs (npm run icons): no third-party assets
        icons: [
          { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
          { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          { src: '/icon-maskable.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'maskable' },
        ],
      },
      workbox: {
        // The offline shell: the built app (every screen's chunk, so a screen not opened yet still
        // opens offline), its icons and the legal pages; the fonts are the system's. There is
        // deliberately no runtimeCaching: Supabase responses (balances, rows, every number) are
        // never written to the service worker's cache. What the app opens with offline is its own
        // small snapshot in IndexedDB (src/offline/persist.ts: the registers, the add form's lists
        // and the budget, for the login that loaded them, gone at sign-out), and the adds made
        // offline wait there too (src/offline/queue.ts).
        globPatterns: ['**/*.{js,css,html,svg,png}'],
        navigateFallback: '/index.html',
        // The static legal pages are real documents, never the app shell.
        navigateFallbackDenylist: [/^\/privacy/, /^\/terms/],
      },
    }),
  ],
}))
