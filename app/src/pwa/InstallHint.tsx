// A one-time hint on iOS Safari, where installing is "Share, then Add to Home Screen" and the
// browser offers no prompt of its own. Shown once per phone (storage permitting), never inside
// the installed app or another browser.
import { useState } from 'react'
import { LogoMark } from '../components/icons'
import { Button } from '../components/ui'
import { recall, remember } from '../lib/storage'

const KEY = 'install-hint'

export interface InstallEnv {
  userAgent: string
  maxTouchPoints: number
  /** navigator.standalone on iOS, or display-mode: standalone */
  standalone: boolean
  /** shown before on this phone */
  seen: boolean
}

export function shouldShowInstallHint(env: InstallEnv): boolean {
  if (env.standalone || env.seen) return false
  const ua = env.userAgent
  // iPadOS reports itself as a Mac; touch points tell them apart
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && env.maxTouchPoints > 1)
  const safari = /Safari\//.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|GSA\//.test(ua)
  return ios && safari
}

export function currentInstallEnv(): InstallEnv {
  const nav = navigator as Navigator & { standalone?: boolean }
  let standalone = nav.standalone === true
  try {
    standalone ||= window.matchMedia('(display-mode: standalone)').matches
  } catch {
    /* no matchMedia */
  }
  return { userAgent: nav.userAgent, maxTouchPoints: nav.maxTouchPoints ?? 0, standalone, seen: recall(KEY) !== null }
}

// decided once per page load (StrictMode renders twice) and recorded at once, so the next
// visit does not show it again
let decided: boolean | null = null
function decide(env: InstallEnv | undefined): boolean {
  if (env === undefined && decided !== null) return decided
  const yes = shouldShowInstallHint(env ?? currentInstallEnv())
  if (yes) remember(KEY, 'shown')
  if (env === undefined) decided = yes
  return yes
}

/** `env` for tests; the app reads the browser's. */
export function InstallHint({ env }: { env?: InstallEnv }) {
  const [show, setShow] = useState(() => decide(env))
  if (!show) return null
  return (
    <div role="note" aria-label="Install Every Euro"
         className="fixed inset-x-4 bottom-[calc(5.25rem+env(safe-area-inset-bottom))] z-40 mx-auto max-w-md animate-rise rounded-card bg-surface p-4 shadow-float">
      <div className="flex items-start gap-3">
        <LogoMark size={40} className="rounded-[10px]" />
        <div>
          <p className="text-body font-semibold">Install Every Euro on this iPhone</p>
          <p className="mt-1 text-footnote text-ink-2">
            Tap the Share button in Safari, then <strong className="text-ink">Add to Home Screen</strong>. It opens like an app,
            full screen, and works on a poor connection.
          </p>
        </div>
      </div>
      <Button variant="tinted" className="mt-3 w-full" onClick={() => setShow(false)}>Got it</Button>
    </div>
  )
}
