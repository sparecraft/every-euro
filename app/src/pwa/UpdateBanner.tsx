// The bar that says a new version is ready; one tap reloads into it (pwa/update.ts). It sits above
// the tab bar and above the floating "+ Transaction" where a screen has one, under any open sheet
// (never over its buttons), and while it shows the notices stack above it (index.css, has-update).
import { useEffect, useState } from 'react'
import { RefreshIcon } from '../components/icons'
import { useUpdate } from './update'

export function UpdateBanner() {
  const apply = useUpdate()
  const [busy, setBusy] = useState(false)
  const shown = apply !== null
  useEffect(() => {
    document.documentElement.classList.toggle('has-update', shown)
    return () => document.documentElement.classList.remove('has-update')
  }, [shown])
  if (!apply) return null
  return (
    <div className="update-banner fixed inset-x-0 bottom-[calc(4.75rem+env(safe-area-inset-bottom))] z-[35] flex justify-center px-4 md:inset-x-auto md:bottom-6 md:left-[calc(15rem+1.5rem)] lg:left-[calc(16.5rem+1.5rem)]">
      <button type="button" disabled={busy}
              onClick={() => { setBusy(true); void apply() }}
              className="flex min-h-12 w-full max-w-md animate-rise items-center gap-3 rounded-card bg-accent px-4 py-2.5 text-left text-on-accent shadow-float md:w-auto">
        <RefreshIcon size={20} className={busy ? 'animate-spin' : ''} />
        <span className="flex-1 text-body">
          <span className="font-semibold">A new version is ready</span>
          <span className="opacity-85">{busy ? ', reloading…' : ', tap to reload'}</span>
        </span>
      </button>
    </div>
  )
}
