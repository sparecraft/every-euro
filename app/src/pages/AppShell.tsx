// The signed-in frame, the same on every screen (settings and connections included):
//   phone    a translucent top bar with the budget switcher, the screen, and a bottom tab bar
//            with five tabs: Budget, Accounts, Review, Reports and More (Scheduled, Rules, Import,
//            Export, Bank connections, Settings);
//   ≥ 768 px a sidebar instead: the app's mark, the budget switcher, Budget, Review and Reports,
//            the budget's accounts with their balances, and More's links at its foot. The accounts
//            start with "All accounts" (the combined register, accounts/all) and the Cash and
//            Tracking headings open it for their accounts (?scope=cash|tracking); each is marked
//            while its register is open.
// The combined register belongs to the Accounts tab on the phone, like every account's own.
// Every screen starts at the main column's left edge (max 1200 px); a long-form one (settings,
// more, rules, underfunded) caps its own width there but is never centred in it.
// Budgets are only those the login is a member of (row-level security). Outside a budget's own
// pages (settings, connections, more) the frame keeps the budget last opened on this device. On
// the phone and tablet the budget and accounts screens carry a floating "+ Transaction" (above the
// tab bar on the phone) that opens the add-transaction sheet on the account last used
// (register/QuickAdd); on a desktop those screens have it in their header row instead. While it
// floats, the page is marked has-fab so notices (an Undo) sit above it, never under it.
// Offline, and while adds kept on the phone wait or were refused, a thin strip says so
// (pwa/OfflineBanner): in the phone's top bar under the switcher, at the top of the content
// column on wider screens.
import { useQuery } from '@tanstack/react-query'
import { Link, Outlet, useLocation, useNavigate, useParams } from '@tanstack/react-router'
import { Suspense, useEffect, type ComponentType, type ReactNode } from 'react'
import { budgetKeys, fetchBudgets } from '../api/budget'
import { useDb } from '../api/db'
import { scopeSearch, type AccountScope } from '../api/register'
import type { AccountBalance, Budget } from '../api/types'
import {
  AccountsIcon, BankIcon, BudgetIcon, ChartIcon, ChevronDown, GearIcon, ImportIcon, LogoMark, MoreIcon, PlusIcon, ReviewIcon,
  RulesIcon, type IconProps,
} from '../components/icons'
import { Loading, Money } from '../components/ui'
import { monthOf } from '../lib/dates'
import { useToday } from '../lib/today'
import { useBreakpoint } from '../lib/media'
import { recall, remember } from '../lib/storage'
import { useBudgetRealtime } from '../realtime/useBudgetRealtime'
import { useScheduledRealtime } from '../scheduled/useScheduled'
import { RepeatIcon } from '../components/icons'
import { AddTransactionButton } from '../register/AddTransactionButton'
import { OfflineBanner } from '../pwa/OfflineBanner'
import { ExportIcon } from '../export/icons'
import { useAccounts } from '../register/useRegister'

/** The screens with "+ Transaction": a budget month and the accounts list (floating below desktop width). */
export function hasQuickAdd(path: string): boolean {
  return /^\/b\/[^/]+\/(budget\/[^/]+|accounts)\/?$/.test(path)
}

export function useBudgets() {
  const db = useDb()
  return useQuery({ queryKey: budgetKeys.all, queryFn: () => fetchBudgets(db), staleTime: 5 * 60_000 })
}

/** The budget of the page, else the one last opened here, else the first real one. */
export function useCurrentBudget(): { id: string | undefined; budget: Budget | undefined; budgets: Budget[] } {
  const params = useParams({ strict: false }) as { budgetId?: string }
  const budgets = useBudgets().data ?? []
  const last = recall('budget')
  const id = params.budgetId
    ?? (budgets.find((b) => b.id === last) ?? budgets.find((b) => !b.is_staging) ?? budgets[0])?.id
  return { id, budget: budgets.find((b) => b.id === id), budgets }
}

type TabKey = 'budget' | 'accounts' | 'review' | 'reports' | 'more'

/** The scope of the combined register a path and its search show, or null on any other screen. */
export function combinedScope(path: string, search: Record<string, unknown>): AccountScope | null {
  if (!/^\/b\/[^/]+\/accounts\/all\/?$/.test(path)) return null
  return scopeSearch(search).scope ?? 'all'
}

/** A CSV import, from More or from an account's register. */
export function isImport(path: string): boolean {
  return /^\/b\/[^/]+\/(accounts\/[^/]+\/)?import$/.test(path)
}

/** Which tab a path belongs to. Import lives under More, also when started from a register, so
 *  the tab does not jump from More to Accounts once an account is picked. */
export function sectionOf(path: string): TabKey | null {
  if (/^\/b\/[^/]+\/(budget|underfunded)(\/|$)/.test(path)) return 'budget'
  if (isImport(path)) return 'more'
  if (/^\/b\/[^/]+\/export$/.test(path)) return 'more'
  if (/^\/b\/[^/]+\/add$/.test(path)) return 'accounts'
  if (/^\/b\/[^/]+\/accounts(\/|$)/.test(path)) return 'accounts'
  if (/^\/b\/[^/]+\/review$/.test(path)) return 'review'
  if (/^\/b\/[^/]+\/(reports(\/[^/]+)?|net-worth)\/?$/.test(path)) return 'reports'
  if (/^\/(more|settings|connections)$/.test(path) || /^\/b\/[^/]+\/rules$/.test(path)) return 'more'
  if (/^\/b\/[^/]+\/scheduled$/.test(path)) return 'more'
  return null
}

interface Section {
  key: TabKey
  label: string
  icon: ComponentType<IconProps>
  /** where the tab goes in a budget, with today's date (the Budget tab opens this month) */
  to: (budgetId: string, today: string) => { to: string; params?: Record<string, string> }
}

const SECTIONS: Section[] = [
  { key: 'budget', label: 'Budget', icon: BudgetIcon,
    to: (budgetId, today) => ({ to: '/b/$budgetId/budget/$month', params: { budgetId, month: monthOf(today) } }) },
  { key: 'accounts', label: 'Accounts', icon: AccountsIcon, to: (budgetId) => ({ to: '/b/$budgetId/accounts', params: { budgetId } }) },
  { key: 'review', label: 'Review', icon: ReviewIcon, to: (budgetId) => ({ to: '/b/$budgetId/review', params: { budgetId } }) },
  { key: 'reports', label: 'Reports', icon: ChartIcon, to: (budgetId) => ({ to: '/b/$budgetId/reports', params: { budgetId } }) },
  { key: 'more', label: 'More', icon: MoreIcon, to: () => ({ to: '/more' }) },
]

// The budget switcher: a native select (the iPhone's own picker) under a styled face.
function BudgetSwitcher({ wide = false }: { wide?: boolean }) {
  const { id, budget, budgets } = useCurrentBudget()
  const navigate = useNavigate()
  const today = useToday()
  const name = budget ? `${budget.name}${budget.is_staging ? ' (staging)' : ''}` : 'Choose a budget'
  return (
    <label className={`relative flex min-h-11 cursor-pointer items-center gap-2.5 transition-colors ${wide
      ? 'w-full rounded-control border border-line bg-surface px-2.5 hover:bg-sunken'
      : 'max-w-[70vw] rounded-full bg-surface py-1 pr-3 pl-1.5 shadow-card'}`}>
      <span aria-hidden="true"
            className="grid size-7 shrink-0 place-items-center rounded-full bg-accent font-display text-footnote font-bold text-on-accent">
        {(budget?.name ?? '?').charAt(0).toUpperCase()}
      </span>
      <span className="min-w-0 flex-1 truncate text-body font-semibold">{name}</span>
      <ChevronDown size={16} className="text-muted" />
      <select aria-label="Budget" value={id ?? ''} className="absolute inset-0 cursor-pointer opacity-0"
              onChange={(e) => {
                remember('budget', e.target.value)
                void navigate({ to: '/b/$budgetId/budget/$month', params: { budgetId: e.target.value, month: monthOf(today) } })
              }}>
        {id ? null : <option value="">Choose a budget</option>}
        {budgets.map((b) => <option key={b.id} value={b.id}>{b.name}{b.is_staging ? ' (staging)' : ''}</option>)}
      </select>
    </label>
  )
}

function TabBar({ budgetId, active }: { budgetId: string | undefined; active: TabKey | null }) {
  const today = useToday()
  return (
    <nav aria-label="Sections"
         className="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-surface/85 pb-safe backdrop-blur-xl backdrop-saturate-150">
      <ul className="mx-auto flex max-w-lg">
        {SECTIONS.map((s) => {
          const on = active === s.key
          const Icon = s.icon
          const body = (
            <>
              <Icon size={25} strokeWidth={on ? 2.1 : 1.7} />
              <span className={`text-[0.6875rem] leading-none tracking-tight ${on ? 'font-semibold' : 'font-medium'}`}>{s.label}</span>
            </>
          )
          const cls = `flex min-h-[3.25rem] flex-col items-center justify-center gap-1 pt-1.5 transition-colors ${on ? 'text-accent' : 'text-ink-2 hover:text-ink'}`
          return (
            <li key={s.key} className="flex-1">
              {budgetId || s.key === 'more' ? (
                <Link {...s.to(budgetId ?? '', today)} className={cls} aria-current={on ? 'page' : undefined}>{body}</Link>
              ) : (
                <span className={`${cls} opacity-40`} aria-disabled="true">{body}</span>
              )}
            </li>
          )
        })}
      </ul>
    </nav>
  )
}

function SideLink({ to, params, icon: Icon, label, on, trailing }: {
  to: string; params?: Record<string, string>; icon: ComponentType<IconProps>; label: string; on: boolean; trailing?: ReactNode
}) {
  return (
    <Link to={to} params={params} aria-current={on ? 'page' : undefined}
          className={`flex min-h-10 items-center gap-3 rounded-control px-2.5 text-body transition-colors ${on
            ? 'bg-accent-soft font-semibold text-accent-ink' : 'text-ink-2 hover:bg-sunken hover:text-ink'}`}>
      <Icon size={19} strokeWidth={on ? 2 : 1.75} />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {trailing}
    </Link>
  )
}

function SidebarAccounts({ budgetId, path, scope }: { budgetId: string; path: string; scope: AccountScope | null }) {
  const accounts = useAccounts(budgetId)
  const open = (accounts.data ?? []).filter((a) => !a.closed)
  const total = (list: AccountBalance[]) => list.reduce((s, a) => s + a.balance_budget, 0)
  const group = (title: string, list: AccountBalance[], groupScope: AccountScope) => {
    if (list.length === 0) return null
    const on = scope === groupScope
    return (
      <div className="mt-4">
        <Link to="/b/$budgetId/accounts/all" params={{ budgetId }} search={{ scope: groupScope as 'cash' | 'tracking' }}
              activeOptions={{ exact: true }} aria-current={on ? 'page' : undefined}
              className={`mb-1 flex min-h-8 items-center justify-between gap-2 rounded-control px-2.5 text-caption font-semibold tracking-wide uppercase transition-colors ${on
                ? 'bg-accent-soft text-accent-ink' : 'text-muted hover:bg-sunken hover:text-ink'}`}>
          <span>{title}</span>
          <Money cents={total(list)} className="font-semibold normal-case" />
        </Link>
        <ul>
          {list.map((a) => {
            const here = path.startsWith(`/b/${budgetId}/accounts/${a.account_id}`)
            return (
              <li key={a.account_id}>
                <Link to="/b/$budgetId/accounts/$accountId" params={{ budgetId, accountId: a.account_id }}
                      aria-current={here ? 'page' : undefined}
                      className={`flex min-h-9 items-center gap-2 rounded-control px-2.5 text-footnote transition-colors ${here
                        ? 'bg-accent-soft font-semibold text-accent-ink' : 'text-ink-2 hover:bg-sunken hover:text-ink'}`}>
                  <span className="min-w-0 flex-1 truncate">{a.account_name}</span>
                  <Money cents={a.working_balance} currency={a.currency} kind="balance" className="text-footnote" />
                </Link>
              </li>
            )
          })}
        </ul>
      </div>
    )
  }
  const all = scope === 'all'
  return (
    <section aria-label="Accounts" className="px-3">
      <div className="mt-6 flex items-center justify-between px-2.5">
        <Link to="/b/$budgetId/accounts" params={{ budgetId }}
              className="text-caption font-semibold tracking-wide text-ink-2 uppercase hover:text-ink">Accounts</Link>
        <Link to="/b/$budgetId/accounts" params={{ budgetId }} aria-label="Add or manage accounts"
              className="grid size-7 place-items-center rounded-full text-muted hover:bg-sunken hover:text-ink">
          <PlusIcon size={16} />
        </Link>
      </div>
      {accounts.isPending ? <div className="px-2.5 py-2 text-footnote text-muted">…</div> : null}
      {open.length > 0 ? (
        // exact: the router would otherwise also mark it under ?scope=cash
        <Link to="/b/$budgetId/accounts/all" params={{ budgetId }} activeOptions={{ exact: true }} aria-current={all ? 'page' : undefined}
              className={`mt-2 flex min-h-9 items-center gap-2 rounded-control px-2.5 text-footnote font-semibold transition-colors ${all
                ? 'bg-accent-soft text-accent-ink' : 'text-ink hover:bg-sunken'}`}>
          <AccountsIcon size={17} strokeWidth={all ? 2 : 1.75} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">All accounts</span>
          <Money cents={total(open)} kind="balance" className="text-footnote" />
        </Link>
      ) : null}
      {group('Cash', open.filter((a) => a.on_budget), 'cash')}
      {group('Tracking', open.filter((a) => !a.on_budget), 'tracking')}
    </section>
  )
}

function Sidebar({ budgetId, active, path, scope }: {
  budgetId: string | undefined; active: TabKey | null; path: string; scope: AccountScope | null
}) {
  const b = budgetId ?? ''
  const today = useToday()
  return (
    <aside className="sticky top-0 flex h-dvh w-60 shrink-0 flex-col border-r border-line bg-surface/70 pt-safe lg:w-66">
      <div className="flex items-center gap-2.5 px-5 pt-5 pb-4">
        <LogoMark size={28} />
        <span className="font-display text-headline font-bold tracking-tight">Every Euro</span>
      </div>
      <div className="px-3"><BudgetSwitcher wide /></div>
      <nav aria-label="Sections" className="mt-4 space-y-0.5 px-3">
        {budgetId ? (
          <>
            <SideLink {...SECTIONS[0]!.to(b, today)} icon={BudgetIcon} label="Budget" on={active === 'budget'} />
            <SideLink {...SECTIONS[2]!.to(b, today)} icon={ReviewIcon} label="Review" on={active === 'review'} />
            <SideLink {...SECTIONS[3]!.to(b, today)} icon={ChartIcon} label="Reports" on={active === 'reports'} />
          </>
        ) : null}
      </nav>
      <div className="min-h-0 flex-1 overflow-y-auto pb-4">
        {budgetId ? <SidebarAccounts budgetId={budgetId} path={path} scope={scope} /> : null}
      </div>
      <nav aria-label="More" className="space-y-0.5 border-t border-line px-3 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
        {budgetId ? (
          <>
            <SideLink to="/b/$budgetId/scheduled" params={{ budgetId: b }} icon={RepeatIcon} label="Scheduled" on={path.endsWith('/scheduled')} />
            <SideLink to="/b/$budgetId/rules" params={{ budgetId: b }} icon={RulesIcon} label="Rules" on={path.endsWith('/rules')} />
            <SideLink to="/b/$budgetId/import" params={{ budgetId: b }} icon={ImportIcon} label="Import" on={isImport(path)} />
            <SideLink to="/b/$budgetId/export" params={{ budgetId: b }} icon={ExportIcon} label="Export" on={path.endsWith('/export')} />
          </>
        ) : null}
        <SideLink to="/connections" icon={BankIcon} label="Bank connections" on={path === '/connections'} />
        <SideLink to="/settings" icon={GearIcon} label="Settings" on={path === '/settings' || path === '/more'} />
      </nav>
    </aside>
  )
}

export function AppShell() {
  const { id } = useCurrentBudget()
  const path = useLocation({ select: (l) => l.pathname })
  const scopeParam = useLocation({ select: (l) => (l.search as { scope?: unknown }).scope })
  const active = sectionOf(path)
  const layout = useBreakpoint()
  const wide = layout !== 'phone'
  // on a desktop the screen's header row carries it instead
  const quickAdd = id !== undefined && hasQuickAdd(path) && layout !== 'desktop'
  // a new screen starts at the top
  useEffect(() => { window.scrollTo?.({ top: 0 }) }, [path])
  // notices keep clear of the floating button (index.css)
  useEffect(() => {
    document.documentElement.classList.toggle('has-fab', quickAdd)
    return () => document.documentElement.classList.remove('has-fab')
  }, [quickAdd])
  return (
    <div className="min-h-dvh md:flex">
      {wide ? <Sidebar budgetId={id} active={active} path={path} scope={combinedScope(path, { scope: scopeParam })} /> : null}
      <div className="flex min-w-0 flex-1 flex-col">
        {wide ? null : (
          <header className="sticky top-0 z-30 bg-canvas/80 pt-safe backdrop-blur-xl backdrop-saturate-150">
            <div className="flex h-14 items-center justify-between gap-2 px-4">
              <BudgetSwitcher />
              <LogoMark size={26} className="opacity-90" />
            </div>
            <OfflineBanner placement="header" />
          </header>
        )}
        {wide ? <OfflineBanner placement="column" /> : null}
        <main className={`mx-auto w-full max-w-[1200px] px-4 pt-2 md:px-8 md:pt-8 ${quickAdd
          ? 'pb-[calc(9.5rem+env(safe-area-inset-bottom))] md:pb-28' : 'pb-[calc(6.5rem+env(safe-area-inset-bottom))] md:pb-16'}`}>
          <Suspense fallback={<Loading hero />}>
            <Outlet />
          </Suspense>
        </main>
      </div>
      {wide ? null : <TabBar budgetId={id} active={active} />}
      {quickAdd ? <AddTransactionButton key={id} budgetId={id} floating /> : null}
    </div>
  )
}

/** Keeps the other phone's changes coming in while a budget is open, and remembers the budget. */
export function BudgetLayout() {
  const db = useDb()
  const { budgetId } = useParams({ strict: false }) as { budgetId: string }
  useBudgetRealtime(db, budgetId)
  useScheduledRealtime(db, budgetId)
  useEffect(() => { remember('budget', budgetId) }, [budgetId])
  return <Outlet />
}
