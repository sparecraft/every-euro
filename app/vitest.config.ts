import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

// Component and logic tests against a mocked Supabase client (src/test/mockDb.ts); the SQL is
// tested in PGlite at the repo root.
export default defineConfig({
  plugins: [react()],
  // The CSV adapter tests read the synthetic bank files in ../tests/fixtures/csv (?raw imports).
  server: { fs: { allow: ['.', '../tests/fixtures'] } },
  // vite-plugin-pwa's virtual module exists only in a build; tests get a stand-in (src/pwa/update.ts
  // imports it only in production)
  resolve: { alias: { 'virtual:pwa-register': '/src/test/pwa-register.ts' } },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['src/test/setup.ts'],
    env: { TZ: 'UTC' },
    // CSS is left out of tests, but the app stylesheet's own text is read by one (?raw, the date fields)
    css: { include: [/src\/index\.css/] },
  },
})
