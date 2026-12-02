// The thin strip at the top of the signed-in frame (pages/AppShell): inside the phone's top bar,
// at the top of the content column on a wider screen, so it moves nothing it could cover.
//   offline              "Offline. New transactions are saved on this phone until you are back
//                        online." and, when some wait, "2 waiting"
//   online, refused      "1 transaction saved on this phone needs attention" and Review
//   online, still kept   "Sending 2 saved transactions…" while they go, else "2 waiting to sync"
// The two buttons open the list of what is kept (offline/QueuedSheets, loaded when first used).
// What is on screen offline is the app's last snapshot (offline/persist.ts) or what this session
// loaded; the Loading placeholder says when a screen has nothing yet.
import { Suspense, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { AlertIcon, ChevronRight, CloudOffIcon, RefreshIcon } from '../components/icons'
import { lazyNamed } from '../lib/lazy'
import { useQueue } from '../offline/queue'
import { useOnline } from './online'

const QueueListSheet = lazyNamed(() => import('../offline/QueuedSheets'), 'QueueListSheet')

const plural = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`)

export function OfflineBanner({ placement = 'column' }: { placement?: 'header' | 'column' }) {
  const online = useOnline()
  const { entries, sending } = useQueue()
  const [open, setOpen] = useState(false)
  const waiting = entries.filter((e) => e.state === 'waiting').length
  const attention = entries.length - waiting
  let tone: 'quiet' | 'alert'
  let body: ReactNode
  let action: string | null = null
  if (!online) {
    tone = 'quiet'
    body = <><strong className="font-semibold text-ink">Offline.</strong> New transactions are saved on this phone until you are back online.</>
    if (entries.length > 0) action = `${entries.length} waiting`
  } else if (attention > 0) {
    tone = 'alert'
    body = <strong className="font-semibold text-ink">{plural(attention, 'transaction saved on this phone needs', 'transactions saved on this phone need')} attention.</strong>
    action = 'Review'
  } else if (waiting > 0) {
    tone = 'quiet'
    body = sending ? `Sending ${plural(waiting, 'saved transaction', 'saved transactions')}…` : `${plural(waiting, 'transaction', 'transactions')} waiting to sync.`
    action = 'View'
  } else {
    return null
  }
  const Icon = tone === 'alert' ? AlertIcon : online && sending ? RefreshIcon : CloudOffIcon
  const strip = (
    <div role="status" aria-live="polite" data-testid="offline-banner"
         className={`flex items-start gap-2 rounded-control px-3 py-1.5 text-caption md:py-2 md:text-footnote ${tone === 'alert'
           ? 'bg-negative-soft text-ink-2' : 'bg-ink/[0.055] text-ink-2'}`}>
      <Icon size={15} className={`mt-px shrink-0 md:mt-0.5 ${tone === 'alert' ? 'text-negative' : 'text-ink-2'} ${Icon === RefreshIcon ? 'animate-spin' : ''}`} />
      <p className="min-w-0 flex-1">
        {body}
        {action ? (
          <>
            {' '}
            <button type="button" onClick={() => setOpen(true)}
                    className="hit inline-flex items-baseline gap-0.5 font-semibold whitespace-nowrap text-accent-ink hover:underline">
              {action}<ChevronRight size={12} strokeWidth={2.4} className="self-center" />
            </button>
          </>
        ) : null}
      </p>
    </div>
  )
  return (
    <>
      {placement === 'header' ? <div className="px-4 pb-2">{strip}</div> : (
        <div className="sticky top-0 z-20 bg-canvas/85 pt-3 backdrop-blur-xl backdrop-saturate-150 md:pt-4">
          <div className="mx-auto w-full max-w-[1200px] px-4 md:px-8">{strip}</div>
        </div>
      )}
      {/* to the body: the phone's top bar blurs what is behind it, which would pin a fixed sheet inside it */}
      {open ? createPortal(<Suspense fallback={null}><QueueListSheet onClose={() => setOpen(false)} /></Suspense>, document.body) : null}
    </>
  )
}
