// "A new version is ready": the service worker (vite-plugin-pwa, registerType 'prompt') installs a
// new build in the background and waits; main.tsx registers it and hands the update over here,
// and UpdateBanner offers it. Tapping it activates the new worker and reloads the page, so the
// app never changes under someone mid-edit and never stays on an old build for weeks either.
// Two cases apply it without asking: a build that was already waiting when the app opened, before
// anyone has touched it (the usual case on an iPhone: the update downloaded last time), and a
// screen whose code the old build can no longer load (lib/lazy.ts, after a deploy). Never on the
// bank's return to /auth/callback: that page holds the bank's code and state in memory only and
// posts them once, so a reload there would lose them (and the connection with them).
import { useSyncExternalStore } from 'react'
import { CALLBACK_PATH } from '../auth/callback-params'

type Apply = () => void | Promise<void>

let pending: Apply | null = null
const listeners = new Set<() => void>()

/** The new build is installed and waiting; `apply` activates it and reloads. */
export function offerUpdate(apply: Apply): void {
  pending = apply
  for (const l of listeners) l()
}

/** Applies a waiting new build now (activate and reload); false when none waits. */
export function applyPendingUpdate(): boolean {
  if (!pending) return false
  void pending()
  return true
}

/** How soon after opening, and untouched, a waiting build goes in without asking. */
export const LAUNCH_WINDOW_MS = 10_000

/**
 * A waiting build goes in by itself only at launch: nobody has tapped or typed, no sheet is open,
 * and the page is not the bank callback (its code and state live in memory only).
 */
export function applyAtLaunch(p: { sinceLoad: number; touched: boolean; sheetOpen: boolean; path: string }): boolean {
  return p.sinceLoad < LAUNCH_WINDOW_MS && !p.touched && !p.sheetOpen && p.path !== CALLBACK_PATH
}

/** Tests only. */
export function resetUpdateForTests(): void {
  pending = null
  for (const l of listeners) l()
}

export function useUpdate(): Apply | null {
  return useSyncExternalStore(
    (notify) => {
      listeners.add(notify)
      return () => listeners.delete(notify)
    },
    () => pending,
    () => null,
  )
}

/**
 * Registers the service worker (production builds only) and checks for a new build when the app
 * comes back to the foreground and every hour while it stays open; an iPhone keeps an installed
 * app alive for days.
 */
export async function registerServiceWorker(): Promise<void> {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return
  let touched = false
  const touch = () => { touched = true }
  window.addEventListener('pointerdown', touch, { once: true, capture: true })
  window.addEventListener('keydown', touch, { once: true, capture: true })
  const { registerSW } = await import('virtual:pwa-register')
  let registration: ServiceWorkerRegistration | undefined
  const check = () => void registration?.update().catch(() => undefined)
  const updateSW = registerSW({
    immediate: true,
    onNeedRefresh: () => {
      const apply = async () => {
        // the new worker takes over and the page reloads; if the browser does not reload by
        // itself, do it after a moment
        setTimeout(() => window.location.reload(), 2500)
        await updateSW(true)
      }
      const sheetOpen = document.documentElement.classList.contains('sheet-open')
      const path = window.location.pathname
      if (applyAtLaunch({ sinceLoad: performance.now(), touched, sheetOpen, path })) void apply()
      else offerUpdate(apply)
    },
    onRegisteredSW: (_url, reg) => {
      registration = reg
      setInterval(check, 60 * 60_000)
    },
  })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') check()
  })
}
