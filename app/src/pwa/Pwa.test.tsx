// PWA polish: the iOS Safari install hint (only iOS Safari, never installed, once per phone),
// the offline banner and offline Loading text from TanStack's onlineManager, the offline
// message for a failed fetch, and the manifest's icons existing in public/.
import { onlineManager } from '@tanstack/react-query'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test } from 'vitest'
import { Loading } from '../components/ui'
import { DbError, messageOf } from '../lib/errors'
import { recall } from '../lib/storage'
import { InstallHint, shouldShowInstallHint, type InstallEnv } from './InstallHint'
import { OfflineBanner } from './OfflineBanner'
import config from '../../vite.config.ts?raw'
import html from '../../index.html?raw'

// public/ as the build sees it: each file's name, and the PNGs' bytes as data URLs
const publicFiles = Object.keys(import.meta.glob('../../public/*', { query: '?url', eager: true }))
  .map((p) => p.replace('../../public/', ''))
const pngs = import.meta.glob<string>('../../public/*.png', { query: '?inline', import: 'default', eager: true })

const IPHONE_SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1'
const IPHONE_CHROME = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0 Mobile/15E148 Safari/604.1'
const MAC_SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15'
const ANDROID = 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36'
const env = (patch: Partial<InstallEnv>): InstallEnv => ({ userAgent: IPHONE_SAFARI, maxTouchPoints: 5, standalone: false, seen: false, ...patch })

afterEach(() => {
  act(() => onlineManager.setOnline(true))
  localStorage.clear()
})

describe('install hint', () => {
  test('only iOS Safari (iPhone, or an iPad that says Mac), not installed, not seen before', () => {
    expect(shouldShowInstallHint(env({}))).toBe(true)
    expect(shouldShowInstallHint(env({ userAgent: MAC_SAFARI, maxTouchPoints: 5 }))).toBe(true)
    expect(shouldShowInstallHint(env({ userAgent: MAC_SAFARI, maxTouchPoints: 0 }))).toBe(false)
    expect(shouldShowInstallHint(env({ userAgent: IPHONE_CHROME }))).toBe(false)
    expect(shouldShowInstallHint(env({ userAgent: ANDROID }))).toBe(false)
    expect(shouldShowInstallHint(env({ standalone: true }))).toBe(false)
    expect(shouldShowInstallHint(env({ seen: true }))).toBe(false)
  })

  test('shown once: recorded when shown, gone with "Got it"', async () => {
    render(<InstallHint env={env({})} />)
    expect(screen.getByRole('note', { name: 'Install Every Euro' }).textContent).toMatch(/Add to Home Screen/)
    expect(recall('install-hint')).toBe('shown')
    await userEvent.setup().click(screen.getByRole('button', { name: 'Got it' }))
    expect(screen.queryByRole('note')).toBe(null)
  })

  test('not shown in the installed app', () => {
    render(<InstallHint env={env({ standalone: true })} />)
    expect(screen.queryByRole('note')).toBe(null)
    expect(recall('install-hint')).toBe(null)
  })
})

describe('offline', () => {
  test('the banner and Loading say so while offline, and go when the connection is back', () => {
    render(<><OfflineBanner /><Loading /></>)
    expect(screen.queryByText(/Offline\./)).toBe(null)
    expect(screen.getByText('Loading…')).toBeTruthy()
    act(() => onlineManager.setOnline(false))
    expect(screen.getByRole('status').textContent).toBe('Offline. New transactions are saved on this phone until you are back online.')
    expect(screen.getByText(/This loads when the connection is back/)).toBeTruthy()
    act(() => onlineManager.setOnline(true))
    expect(screen.queryByRole('status')).toBe(null)
    expect(screen.getByText('Loading…')).toBeTruthy()
  })

  test('a failed fetch reads as offline, in Chrome\'s and Safari\'s words', () => {
    expect(messageOf(new DbError({ message: 'TypeError: Failed to fetch' }))).toMatch(/^You're offline, or the server cannot be reached/)
    expect(messageOf(new TypeError('Load failed'))).toMatch(/^You're offline/)
    expect(messageOf(new DbError({ message: 'permission denied for table accounts' }))).toBe('Permission denied for table accounts')
  })
})

describe('manifest icons', () => {
  test('every icon the build references exists in public/, and the PNGs are the sizes they claim', () => {
    const refs = [...config.matchAll(/src: '\/([^']+)'/g), ...html.matchAll(/href="\/([^"]+\.(?:png|svg))"/g)].map((m) => m[1]!)
    expect(refs).toEqual(expect.arrayContaining(['icon.svg', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png']))
    for (const f of refs) expect(publicFiles, f).toContain(f)
    // the IHDR chunk: width and height, big-endian, at bytes 16 and 20
    const size = (f: string) => {
      const bytes = Uint8Array.from(atob(pngs[`../../public/${f}`]!.split(',')[1]!), (c) => c.charCodeAt(0))
      const view = new DataView(bytes.buffer)
      return [view.getUint32(16), view.getUint32(20)]
    }
    expect(size('icon-192.png')).toEqual([192, 192])
    expect(size('icon-512.png')).toEqual([512, 512])
    expect(size('icon-maskable-512.png')).toEqual([512, 512])
    expect(size('apple-touch-icon.png')).toEqual([180, 180])
  })
})
