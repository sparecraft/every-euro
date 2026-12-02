// The one Supabase client. URL and publishable key are public values: a build takes them from
// instance.json (app/vite.config.ts), the dev server from app/.env.local (app/.env.example);
// row-level security is what protects the data.
import { createClient, type SupabaseClient } from '@supabase/supabase-js'

const url = import.meta.env.VITE_SUPABASE_URL
const publishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY

export const supabase: SupabaseClient | null =
  url && publishableKey
    ? createClient(url, publishableKey, {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          // No OAuth or email links exist (AGENTS.md decision 5), and the bank callback's
          // ?code= must never be mistaken for an auth code.
          detectSessionInUrl: false,
        },
      })
    : null
