// "+ Transaction": opens the add-transaction sheet (QuickAdd) on the account last used. On the
// phone and tablet it floats above the content (the shell places it on the budget and accounts
// screens); on a desktop those screens put it in their header row instead, so it never covers
// the budget's right-hand panel.
import { Suspense, useState } from 'react'
import { PlusIcon } from '../components/icons'
import { Button } from '../components/ui'
import { todayDublin } from '../lib/dates'
import { lazyNamed } from '../lib/lazy'

const QuickAdd = lazyNamed(() => import('./QuickAdd'), 'QuickAdd')

export function AddTransactionButton({ budgetId, floating = false }: { budgetId: string; floating?: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      {floating ? (
        <button type="button" onClick={() => setOpen(true)} aria-label="Add transaction"
                className="fixed right-4 bottom-[calc(4.25rem+env(safe-area-inset-bottom))] z-30 inline-flex h-12 items-center gap-1.5 rounded-full bg-accent pr-5 pl-4 text-body font-semibold text-on-accent shadow-float transition-[transform,background-color] duration-150 animate-rise hover:bg-accent-hover active:scale-95 md:right-8 md:bottom-8">
          <PlusIcon size={20} strokeWidth={2.4} />Transaction
        </button>
      ) : (
        <Button variant="primary" className="shrink-0" icon={<PlusIcon size={18} />} onClick={() => setOpen(true)}
                aria-label="Add transaction">
          Transaction
        </Button>
      )}
      {open ? (
        <Suspense fallback={null}>
          <QuickAdd budgetId={budgetId} today={todayDublin()} onClose={() => setOpen(false)} />
        </Suspense>
      ) : null}
    </>
  )
}
