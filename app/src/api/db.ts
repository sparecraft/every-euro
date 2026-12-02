// The database client as a React context, so screens can be tested against a mock client.
import type { SupabaseClient } from '@supabase/supabase-js'
import { createContext, useContext } from 'react'

export type Db = SupabaseClient

export const DbContext = createContext<Db | null>(null)

export function useDb(): Db {
  const db = useContext(DbContext)
  if (!db) throw new Error('The app is not configured: VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY are missing.')
  return db
}
