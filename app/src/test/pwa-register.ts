// Stand-in for vite-plugin-pwa's virtual:pwa-register in tests (vitest.config.ts): no service worker.
export function registerSW(): (reload?: boolean) => Promise<void> {
  return async () => {}
}
