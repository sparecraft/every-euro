/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** https://<project-ref>.supabase.co (public) */
  readonly VITE_SUPABASE_URL?: string
  /** sb_publishable_… (public; safe in the bundle, RLS does the protecting) */
  readonly VITE_SUPABASE_PUBLISHABLE_KEY?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

/** The build's time stamp (vite.config.ts define); absent in tests and the dev server's first load. */
declare const __BUILD_ID__: string | undefined
