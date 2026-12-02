import { Suspense, type ReactNode } from 'react'
import { LogoMark } from '../components/icons'
import { lazyNamed } from '../lib/lazy'
import { useAuth } from './session'

// The sign-in screens load only when needed: a phone that is signed in never fetches them.
const screens = () => import('./AuthScreens')
const ChangePasswordScreen = lazyNamed(screens, 'ChangePasswordScreen')
const LoginScreen = lazyNamed(screens, 'LoginScreen')
const UnconfiguredScreen = lazyNamed(screens, 'UnconfiguredScreen')

/** Renders the app for a signed-in user whose password is their own; otherwise the next auth step. */
export function AuthGate({ children }: { children: ReactNode }) {
  const { step } = useAuth()
  if (step === 'ready') return <>{children}</>
  return <Suspense fallback={<Splash />}><AuthStep step={step} /></Suspense>
}

/** While the session is read: the mark, quietly. */
function Splash() {
  return (
    <div className="grid min-h-dvh place-items-center" aria-live="polite">
      <LogoMark size={56} className="animate-shimmer rounded-[14px]" />
      <span className="sr-only">Opening…</span>
    </div>
  )
}

function AuthStep({ step }: { step: Exclude<ReturnType<typeof useAuth>['step'], 'ready'> }) {
  switch (step) {
    case 'unconfigured': return <UnconfiguredScreen />
    case 'loading': return <Splash />
    case 'login': return <LoginScreen />
    case 'change-password': return <ChangePasswordScreen />
  }
}
