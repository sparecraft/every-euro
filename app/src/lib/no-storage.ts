// Every Euro stores no files (AGENTS.md decision 9: no upload, no storage), but createClient()
// builds a Supabase Storage client anyway. vite.config.ts resolves @supabase/storage-js to this
// stand-in so the real one (about 28 kB with iceberg-js) stays out of the bundle. It exports
// what supabase-js imports; a supabase-js that needs more fails the build, not the app.
export class StorageClient {
  from(): never {
    throw new Error('Supabase Storage is not part of Every Euro.')
  }
}

export class StorageApiError extends Error {}
