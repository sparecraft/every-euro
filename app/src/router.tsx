import { Navigate, Outlet, createRootRoute, createRoute, createRouter, useNavigate } from '@tanstack/react-router'
import { scopeSearch } from './api/register'
import { CALLBACK_PATH } from './auth/callback-params'
import { AuthGate } from './auth/AuthGate'
import { isMonth, monthOf } from './lib/dates'
import { useToday } from './lib/today'
import { lazyNamed } from './lib/lazy'
import { recall } from './lib/storage'
import { isReportKey, reportSearch, type ReportKey, type ReportSearch } from './reports/search'
import { AppShell, BudgetLayout, useBudgets } from './pages/AppShell'
import { CallbackPage } from './pages/CallbackPage'
import { NotFoundPage } from './pages/NotFoundPage'
import { RouteError } from './pages/RouteError'
import { EmptyState, Loading } from './components/ui'
import { BudgetIcon } from './components/icons'

// Each screen is its own chunk, loaded on first use (AppShell's Suspense shows Loading meanwhile).
const BudgetMonth = lazyNamed(() => import('./budget/BudgetMonth'), 'BudgetMonth')
const UnderfundedView = lazyNamed(() => import('./budget/UnderfundedView'), 'UnderfundedView')
const AccountsView = lazyNamed(() => import('./register/AccountsView'), 'AccountsView')
const ReportsPage = lazyNamed(() => import('./reports/ReportsPage'), 'ReportsPage')
const RegisterView = lazyNamed(() => import('./register/RegisterView'), 'RegisterView')
const CombinedRegisterView = lazyNamed(() => import('./register/CombinedRegisterView'), 'CombinedRegisterView')
const ImportView = lazyNamed(() => import('./import/ImportView'), 'ImportView')
const ExportPage = lazyNamed(() => import('./export/ExportPage'), 'ExportPage')
const QuickAddPage = lazyNamed(() => import('./quickadd/QuickAddPage'), 'QuickAddPage')
const ReviewView = lazyNamed(() => import('./review/ReviewView'), 'ReviewView')
const RulesView = lazyNamed(() => import('./review/RulesView'), 'RulesView')
const ConnectionsPage = lazyNamed(() => import('./connections/ConnectionsPage'), 'ConnectionsPage')
const SettingsPage = lazyNamed(() => import('./pages/SettingsPage'), 'SettingsPage')
const MorePage = lazyNamed(() => import('./pages/MorePage'), 'MorePage')
const ImportStart = lazyNamed(() => import('./import/ImportView'), 'ImportStart')
const ScheduledPage = lazyNamed(() => import('./scheduled/ScheduledPage'), 'ScheduledPage')

// Code-based routes; /privacy and /terms are static files in public/, outside the app. The bank
// callback works without a session (AGENTS.md decision 11); everything else is behind AuthGate.
// accounts/all (the combined register, ?scope=cash|tracking, none for all) is a static segment,
// so it wins over accounts/$accountId.
export function createAppRouter() {
  const root = createRootRoute({ component: Outlet, notFoundComponent: NotFoundPage })
  const callback = createRoute({ getParentRoute: () => root, path: CALLBACK_PATH, component: CallbackPage })
  const app = createRoute({
    getParentRoute: () => root, id: 'app',
    component: () => <AuthGate><AppShell /></AuthGate>,
  })
  const home = createRoute({ getParentRoute: () => app, path: '/', component: Home })
  const settings = createRoute({ getParentRoute: () => app, path: 'settings', component: SettingsPage })
  const more = createRoute({ getParentRoute: () => app, path: 'more', component: MorePage })
  const connections = createRoute({ getParentRoute: () => app, path: 'connections', component: () => <ConnectionsPage /> })
  const budget = createRoute({ getParentRoute: () => app, path: 'b/$budgetId', component: BudgetLayout })
  const budgetMonth = createRoute({
    getParentRoute: () => budget, path: 'budget/$month',
    component: function BudgetRoute() {
      const { budgetId, month } = budgetMonth.useParams()
      const navigate = useNavigate()
      const current = monthOf(useToday())
      if (!isMonth(month)) return <Navigate to="/b/$budgetId/budget/$month" params={{ budgetId, month: current }} />
      return (
        <BudgetMonth budgetId={budgetId} month={month} currentMonth={current}
                     onMonthChange={(m) => void navigate({ to: '/b/$budgetId/budget/$month', params: { budgetId, month: m } })}
                     onUnderfunded={() => void navigate({ to: '/b/$budgetId/underfunded/$month', params: { budgetId, month } })} />
      )
    },
  })
  const underfunded = createRoute({
    getParentRoute: () => budget, path: 'underfunded/$month',
    component: function UnderfundedRoute() {
      const { budgetId, month } = underfunded.useParams()
      const navigate = useNavigate()
      const current = monthOf(useToday())
      if (!isMonth(month)) return <Navigate to="/b/$budgetId/underfunded/$month" params={{ budgetId, month: current }} />
      return (
        <UnderfundedView budgetId={budgetId} month={month} currentMonth={current}
                         onBack={() => void navigate({ to: '/b/$budgetId/budget/$month', params: { budgetId, month } })} />
      )
    },
  })
  const accounts = createRoute({
    getParentRoute: () => budget, path: 'accounts',
    component: function AccountsRoute() {
      const { budgetId } = accounts.useParams()
      const navigate = useNavigate()
      const today = useToday()
      return (
        <AccountsView budgetId={budgetId} today={today}
                      onOpen={(accountId) => void navigate({ to: '/b/$budgetId/accounts/$accountId', params: { budgetId, accountId } })}
                      onNetWorth={() => void navigate({ to: '/b/$budgetId/reports/$report', params: { budgetId, report: 'net-worth' } })}
                      onAll={(scope) => void navigate({
                        to: '/b/$budgetId/accounts/all', params: { budgetId }, search: scope === 'all' ? {} : { scope },
                      })} />
      )
    },
  })
  // Reports: the phone's cards at reports, a report at reports/$report (a wide screen shows the
  // first report at reports). The old net-worth address opens the Net worth report. The months
  // and the categories counted are in the address (reports/search.ts).
  const reports = createRoute({
    getParentRoute: () => budget, path: 'reports', validateSearch: reportSearch,
    component: function ReportsRoute() {
      const { budgetId } = reports.useParams()
      return <ReportsScreen budgetId={budgetId} report={null} search={reports.useSearch()} />
    },
  })
  const report = createRoute({
    getParentRoute: () => budget, path: 'reports/$report', validateSearch: reportSearch,
    component: function ReportRoute() {
      const { budgetId, report: key } = report.useParams()
      const search = report.useSearch()
      if (!isReportKey(key)) return <Navigate to="/b/$budgetId/reports" params={{ budgetId }} replace />
      return <ReportsScreen budgetId={budgetId} report={key} search={search} />
    },
  })
  const netWorth = createRoute({
    getParentRoute: () => budget, path: 'net-worth',
    component: function NetWorthRoute() {
      const { budgetId } = netWorth.useParams()
      return <Navigate to="/b/$budgetId/reports/$report" params={{ budgetId, report: 'net-worth' }} replace />
    },
  })
  const allAccounts = createRoute({
    getParentRoute: () => budget, path: 'accounts/all', validateSearch: scopeSearch,
    component: function AllAccountsRoute() {
      const { budgetId } = allAccounts.useParams()
      const { scope } = allAccounts.useSearch()
      const navigate = useNavigate()
      const today = useToday()
      return (
        <CombinedRegisterView budgetId={budgetId} scope={scope ?? 'all'} today={today}
                              onScope={(s) => void navigate({
                                to: '/b/$budgetId/accounts/all', params: { budgetId }, search: s === 'all' ? {} : { scope: s }, replace: true,
                              })} />
      )
    },
  })
  const register = createRoute({
    getParentRoute: () => budget, path: 'accounts/$accountId',
    component: function RegisterRoute() {
      const { budgetId, accountId } = register.useParams()
      const navigate = useNavigate()
      const today = useToday()
      return (
        <RegisterView budgetId={budgetId} accountId={accountId} today={today}
                      onAccountClosed={() => void navigate({ to: '/b/$budgetId/accounts', params: { budgetId } })}
                      onImport={() => void navigate({ to: '/b/$budgetId/accounts/$accountId/import', params: { budgetId, accountId } })}
                      onReview={() => void navigate({ to: '/b/$budgetId/review', params: { budgetId } })} />
      )
    },
  })
  const importStatement = createRoute({
    getParentRoute: () => budget, path: 'accounts/$accountId/import',
    component: function ImportRoute() {
      const { budgetId, accountId } = importStatement.useParams()
      const navigate = useNavigate()
      const today = useToday()
      return (
        <ImportView budgetId={budgetId} accountId={accountId} today={today}
                    onDone={() => void navigate({ to: '/b/$budgetId/accounts/$accountId', params: { budgetId, accountId } })}
                    onReview={() => void navigate({ to: '/b/$budgetId/review', params: { budgetId } })} />
      )
    },
  })
  const importAny = createRoute({
    getParentRoute: () => budget, path: 'import',
    component: function ImportStartRoute() {
      const { budgetId } = importAny.useParams()
      const navigate = useNavigate()
      return (
        <ImportStart budgetId={budgetId}
                     onPick={(accountId) => void navigate({ to: '/b/$budgetId/accounts/$accountId/import', params: { budgetId, accountId } })}
                     onAccounts={() => void navigate({ to: '/b/$budgetId/accounts', params: { budgetId } })} />
      )
    },
  })
  const exportData = createRoute({
    getParentRoute: () => budget, path: 'export',
    component: function ExportRoute() {
      const { budgetId } = exportData.useParams()
      const today = useToday()
      return <ExportPage budgetId={budgetId} today={today} />
    },
  })
  // A quick-add link (quickadd/parse.ts): the add-transaction sheet filled in from the search. It
  // replaces itself, so Back never opens the filled-in form again.
  const quickAdd = createRoute({
    getParentRoute: () => budget, path: 'add', validateSearch: (search: Record<string, unknown>) => search,
    component: function QuickAddRoute() {
      const { budgetId } = quickAdd.useParams()
      const search = quickAdd.useSearch()
      const navigate = useNavigate()
      const today = useToday()
      return (
        <QuickAddPage budgetId={budgetId} search={search} today={today}
                      onAdded={(accountId) => void navigate({ to: '/b/$budgetId/accounts/$accountId', params: { budgetId, accountId }, replace: true })}
                      onCancel={() => void navigate({ to: '/b/$budgetId/accounts', params: { budgetId }, replace: true })} />
      )
    },
  })
  // /add: the same for the budget last opened on this device; signed out, the login comes first
  const quickAddAny = createRoute({
    getParentRoute: () => root, path: 'add', validateSearch: (search: Record<string, unknown>) => search,
    component: () => <AuthGate><QuickAddAnyBudget search={quickAddAny.useSearch()} /></AuthGate>,
  })
  const review = createRoute({
    getParentRoute: () => budget, path: 'review',
    component: function ReviewRoute() {
      const { budgetId } = review.useParams()
      const navigate = useNavigate()
      return <ReviewView budgetId={budgetId} onRules={() => void navigate({ to: '/b/$budgetId/rules', params: { budgetId } })}
                         onConnections={() => void navigate({ to: '/connections' })} />
    },
  })
  const rules = createRoute({
    getParentRoute: () => budget, path: 'rules',
    component: function RulesRoute() {
      const { budgetId } = rules.useParams()
      return <RulesView budgetId={budgetId} />
    },
  })
  const scheduled = createRoute({
    getParentRoute: () => budget, path: 'scheduled',
    component: function ScheduledRoute() {
      const { budgetId } = scheduled.useParams()
      return <ScheduledPage budgetId={budgetId} today={useToday()} />
    },
  })
  const routeTree = root.addChildren([
    callback,
    quickAddAny,
    app.addChildren([home, settings, more, connections, budget.addChildren([
      exportData, quickAdd,
      budgetMonth, underfunded, accounts, netWorth, reports, report, allAccounts, register, importStatement, importAny, review, rules,
      scheduled,
    ])]),
  ])
  return createRouter({ routeTree, defaultErrorComponent: RouteError })
}

function ReportsScreen({ budgetId, report, search }: { budgetId: string; report: ReportKey | null; search: ReportSearch }) {
  const navigate = useNavigate()
  const current = monthOf(useToday())
  // another report starts at its own months and keeps the categories chosen
  const cats = search.cats === undefined ? {} : { cats: search.cats }
  return (
    <ReportsPage budgetId={budgetId} report={report} search={search} current={current}
                 onReport={(r) => void navigate({ to: '/b/$budgetId/reports/$report', params: { budgetId, report: r }, search: cats })}
                 onSearch={(next) => void navigate({
                   to: report ? '/b/$budgetId/reports/$report' : '/b/$budgetId/reports',
                   // the same screen with other months or categories: it stays where it was scrolled to
                   params: report ? { budgetId, report } : { budgetId }, search: next, replace: true, resetScroll: false,
                 })}
                 onBack={() => void navigate({ to: '/b/$budgetId/reports', params: { budgetId }, search: cats })}
                 onOpenAccount={(accountId) => void navigate({ to: '/b/$budgetId/accounts/$accountId', params: { budgetId, accountId } })} />
  )
}

/** The last budget opened on this phone, else the first one. */
function Home() {
  const budgets = useBudgets()
  const today = useToday()
  if (budgets.isPending) return <Loading hero />
  const list = budgets.data ?? []
  const last = recall('budget')
  const pick = list.find((b) => b.id === last) ?? list.find((b) => !b.is_staging) ?? list[0]
  if (!pick) {
    return (
      <EmptyState icon={<BudgetIcon size={26} />} title="No budget yet">
        You are not a member of any budget yet. Run the setup bootstrap to add your budget memberships.
      </EmptyState>
    )
  }
  return <Navigate to="/b/$budgetId/budget/$month" params={{ budgetId: pick.id, month: monthOf(today) }} />
}

/** /add: a quick-add link for the budget last opened here (else the first real one), search and all. */
function QuickAddAnyBudget({ search }: { search: Record<string, unknown> }) {
  const budgets = useBudgets()
  if (budgets.isPending) return null
  const list = budgets.data ?? []
  const last = recall('budget')
  const pick = list.find((b) => b.id === last) ?? list.find((b) => !b.is_staging) ?? list[0]
  if (!pick) return <Navigate to="/" replace />
  return <Navigate to="/b/$budgetId/add" params={{ budgetId: pick.id }} search={search} replace />
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createAppRouter>
  }
}
