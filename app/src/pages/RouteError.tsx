// A screen that failed to render, in place of the screen inside the frame (the router's
// errorComponent), so the tab bar and the budget stay reachable. A screen whose code the page can
// no longer load is almost always a deploy since the page opened: that says so and reloads into
// the new version; anything else offers to try again.
import type { ErrorComponentProps } from '@tanstack/react-router'
import { AlertIcon, RefreshIcon } from '../components/icons'
import { Button, Card, EmptyState } from '../components/ui'
import { messageOf } from '../lib/errors'
import { isChunkLoadError } from '../lib/lazy'
import { applyPendingUpdate } from '../pwa/update'

export function RouteError({ error, reset }: ErrorComponentProps) {
  const stale = isChunkLoadError(error)
  return (
    <Card className="mt-2">
      <EmptyState icon={<AlertIcon size={26} />}
                  title={stale ? 'A new version of Every Euro is out' : 'This screen did not load'}
                  action={(
                    <Button variant="primary" icon={<RefreshIcon size={18} />}
                            onClick={() => { if (!stale) reset(); else if (!applyPendingUpdate()) window.location.reload() }}>
                      {stale ? 'Reload' : 'Try again'}
                    </Button>
                  )}>
        {stale ? 'This page was opened before the update. Reload to continue in the new version.' : messageOf(error)}
      </EmptyState>
    </Card>
  )
}
