// The signed-in state, read from Supabase Auth and refreshed on every auth event and whenever
// the connection comes back. Opened without a connection after the access token expired (an
// hour), Supabase cannot refresh it and reports no session although the login is still on the
// phone; the app then stays signed in as the login it last had, offline (its snapshot of the
// screens and its offline adds, src/offline/), and asks again once it is online: a login that
// was really signed out (elsewhere, "Sign out everywhere") goes to the login screen then.
import { isAuthRetryableFetchError, type Session } from '@supabase/supabase-js'
import { onlineManager, useQueryClient } from '@tanstack/react-query'
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { DbContext } from '../api/db'
import { forget, recall, remember } from '../lib/storage'
import { forgetQueries } from '../offline/persist'
import { authStep, type AuthSnapshot, type AuthStep } from './steps'

interface AuthState {
  snapshot: AuthSnapshot
  step: AuthStep
  session: Session | null
  /** the signed-in login; while offline without a session, the login last signed in here */
  userId: string | null
  refresh: () => Promise<void>
}

/** The login last signed in on this phone (its id only): who an offline start belongs to. */
export const LAST_USER = 'user'

const AuthContext = createContext<AuthState | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const db = useContext(DbContext)
  const qc = useQueryClient()
  const [session, setSession] = useState<Session | null>(null)
  const [userId, setUserId] = useState<string | null>(null)
  const [snapshot, setSnapshot] = useState<AuthSnapshot>({
    configured: db !== null, loading: true, signedIn: false, mustChangePassword: false,
  })

  const refresh = useCallback(async () => {
    if (!db) return
    const { data, error } = await db.auth.getSession()
    const s = data.session
    const last = recall(LAST_USER)
    if (!s && error && isAuthRetryableFetchError(error) && last) {
      // offline with an expired token: still this phone's login, until the connection says otherwise
      setSession(null)
      setUserId(last)
      setSnapshot({ configured: true, loading: false, signedIn: true, mustChangePassword: false })
      return
    }
    setSession(s)
    setUserId(s?.user.id ?? null)
    if (!s) {
      // signed out: nothing of the last login's budgets stays in memory for the next one, nor on the phone
      qc.clear()
      forget(LAST_USER)
      void forgetQueries()
      setSnapshot({ configured: true, loading: false, signedIn: false, mustChangePassword: false })
      return
    }
    if (s.user.id) remember(LAST_USER, s.user.id)
    setSnapshot({
      configured: true, loading: false, signedIn: true,
      // app metadata: only the server writes it (the bootstrap sets it, the database clears it)
      mustChangePassword: s.user.app_metadata?.must_change_password === true,
    })
  }, [db, qc])

  useEffect(() => {
    if (!db) return
    void refresh()
    // supabase-js: never call back into auth from inside the callback itself
    const { data } = db.auth.onAuthStateChange(() => {
      setTimeout(() => void refresh(), 0)
    })
    // back online: the session again (an offline start becomes a real one, or the login screen)
    const offOnline = onlineManager.subscribe((online) => { if (online) void refresh() })
    return () => {
      data.subscription.unsubscribe()
      offOnline()
    }
  }, [db, refresh])

  const value = useMemo(() => ({ snapshot, step: authStep(snapshot), session, userId, refresh }), [snapshot, session, userId, refresh])
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthState {
  const auth = useContext(AuthContext)
  if (!auth) throw new Error('useAuth outside AuthProvider')
  return auth
}
