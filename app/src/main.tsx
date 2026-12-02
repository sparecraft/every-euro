import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { DbContext } from './api/db'
import { takeCallbackParams } from './auth/callback-params'
import { AuthProvider, LAST_USER } from './auth/session'
import { NoticeProvider } from './components/ui'
import { reloadOnStaleChunks } from './lib/lazy'
import { recall } from './lib/storage'
import { supabase } from './lib/supabase'
import { OfflineSync } from './offline/OfflineSync'
import { persistQueries, restoreQuickly } from './offline/persist'
import { queueUser } from './offline/queue'
import { InstallHint } from './pwa/InstallHint'
import { UpdateBanner } from './pwa/UpdateBanner'
import { registerServiceWorker } from './pwa/update'
import { createAppRouter } from './router'
import './index.css'

// First: strip the bank callback's query before the router reads the URL.
takeCallbackParams()
reloadOnStaleChunks()
void registerServiceWorker()

const router = createAppRouter()
// The cache lives in memory, and a small snapshot of it (the registers, the add form's lists and
// the budget, offline/persist.ts) on the phone for starting without a connection; queries are
// kept a day, so what a screen loaded is still there to show offline. A write offline fails at
// once ("You're offline"), except a new row or transfer: it waits on the phone with its client
// id and goes when the connection is back (offline/queue.ts, OfflineSync), so it is added once.
const queryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 30_000, retry: 1, refetchOnWindowFocus: true, gcTime: 24 * 60 * 60_000 },
    mutations: { networkMode: 'always' },
  },
})

const container = document.getElementById('root')
if (!container) throw new Error('missing #root')

// the snapshot of the login last signed in here goes in first (never holding the launch up for long)
void restoreQuickly(queryClient, recall(LAST_USER)).finally(() => {
  persistQueries(queryClient, queueUser)
  createRoot(container).render(
    <StrictMode>
      <DbContext.Provider value={supabase}>
        <QueryClientProvider client={queryClient}>
          <AuthProvider>
            <NoticeProvider>
              <OfflineSync />
              <RouterProvider router={router} />
              <UpdateBanner />
              <InstallHint />
            </NoticeProvider>
          </AuthProvider>
        </QueryClientProvider>
      </DbContext.Provider>
    </StrictMode>,
  )
})
