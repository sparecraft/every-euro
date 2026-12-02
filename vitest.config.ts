import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['engine/tests/**/*.test.ts', 'tests/**/*.test.ts'],
    // Each test file boots its own PGlite (WASM Postgres); a few seconds each on CI.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
})
