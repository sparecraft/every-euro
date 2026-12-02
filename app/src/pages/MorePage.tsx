// More (the phone's fifth tab): what is not a tab of its own, so no Reports here: the budget's
// Scheduled transactions, Rules, Import (a bank CSV) and Export, then Bank connections and
// Settings. On a wide screen the sidebar shows these directly.
import { Link } from '@tanstack/react-router'
import type { ComponentType, ReactNode } from 'react'
import { BankIcon, ChevronRight, GearIcon, ImportIcon, RulesIcon, type IconProps } from '../components/icons'
import { RepeatIcon } from '../components/icons'
import { PageHeader } from '../components/ui'
import { ExportIcon } from '../export/icons'
import { useCurrentBudget } from './AppShell'

/** One row of a grouped menu: an icon tile, a title with a line under it, a chevron. */
export function MenuRow({ to, params, icon: Icon, title, subtitle, tint = 'bg-accent-soft text-accent-ink' }: {
  to: string; params?: Record<string, string>; icon: ComponentType<IconProps>; title: string; subtitle?: ReactNode; tint?: string
}) {
  return (
    <li>
      <Link to={to} params={params}
            className="flex min-h-15 items-center gap-3.5 px-4 py-3 transition-colors hover:bg-sunken active:bg-sunken">
        <span className={`grid size-9 shrink-0 place-items-center rounded-[10px] ${tint}`}><Icon size={19} /></span>
        <span className="min-w-0 flex-1">
          <span className="block text-body font-semibold text-ink">{title}</span>
          {subtitle ? <span className="block truncate text-footnote text-ink-2">{subtitle}</span> : null}
        </span>
        <ChevronRight size={18} className="text-muted" />
      </Link>
    </li>
  )
}

export function MenuGroup({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <section className="mb-6">
      {label ? <h2 className="mb-2 px-1 text-footnote font-semibold tracking-wide text-ink-2 uppercase">{label}</h2> : null}
      <ul className="divide-y divide-line overflow-hidden rounded-card bg-surface shadow-card">{children}</ul>
    </section>
  )
}

export function MorePage() {
  const { id, budget } = useCurrentBudget()
  return (
    <div className="max-w-2xl">
      <PageHeader title="More" />
      {id ? (
        <MenuGroup label={budget?.name ?? 'This budget'}>
          <MenuRow to="/b/$budgetId/scheduled" params={{ budgetId: id }} icon={RepeatIcon} title="Scheduled"
                   subtitle="Bills and income that repeat" tint="bg-positive-soft text-positive" />
          <MenuRow to="/b/$budgetId/rules" params={{ budgetId: id }} icon={RulesIcon} title="Rules"
                   subtitle="Rename and categorise bank payees" />
          <MenuRow to="/b/$budgetId/import" params={{ budgetId: id }} icon={ImportIcon} title="Import"
                   subtitle="Bring in a bank CSV" />
          <MenuRow to="/b/$budgetId/export" params={{ budgetId: id }} icon={ExportIcon} title="Export"
                   subtitle="Transactions or the budget as CSV" />
        </MenuGroup>
      ) : null}
      <MenuGroup label="Every Euro">
        <MenuRow to="/connections" icon={BankIcon} title="Bank connections" subtitle="Connect, renew and link your banks"
                 tint="bg-caution-soft text-caution" />
        <MenuRow to="/settings" icon={GearIcon} title="Settings" subtitle="Your login, signing out, privacy"
                 tint="bg-sunken text-ink-2" />
      </MenuGroup>
    </div>
  )
}
