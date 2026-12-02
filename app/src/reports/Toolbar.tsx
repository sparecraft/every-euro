// The row of controls above a report: the months first, then the report's own options. On the
// phone the months are a row of chips with the options (groups or categories) under them, and the
// report's toggles (hidden categories, accounts) sit beside its title; on a wide screen everything
// is one bar.
import type { ReactNode } from 'react'

export function Toolbar({ range, wide, children, actions }: {
  range: ReactNode; wide: boolean; children?: ReactNode
  /** a wide screen's toggles, at the bar's end (the phone shows them beside the title) */
  actions?: ReactNode
}) {
  if (wide) {
    return (
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3" data-testid="report-toolbar">
        {range}
        {children || actions ? <div className="flex flex-wrap items-center gap-2">{children}{actions}</div> : null}
      </div>
    )
  }
  return (
    <div className="mb-4 space-y-3" data-testid="report-toolbar">
      {range}
      {children ? <div className="flex items-center gap-2">{children}</div> : null}
    </div>
  )
}
