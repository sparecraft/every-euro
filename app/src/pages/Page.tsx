// A page outside the signed-in frame (the bank callback, not found): the mark, a title, a card.
import type { ReactNode } from 'react'
import { LogoMark } from '../components/icons'

export function Page({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="mx-auto min-h-dvh max-w-md px-5 pt-[max(4rem,calc(env(safe-area-inset-top)+2rem))] pb-16">
      <div className="mb-8 flex items-center gap-2.5">
        <LogoMark size={32} />
        <span className="font-display text-headline font-bold tracking-tight">Every Euro</span>
      </div>
      <h1 className="mb-4 font-display text-large font-bold tracking-tight text-ink">{title}</h1>
      <div className="rounded-card bg-surface p-5 text-body text-ink-2 shadow-card">{children}</div>
    </main>
  )
}
