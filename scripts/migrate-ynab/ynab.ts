// The YNAB side of the migration (docs/research.md §8, docs/bank-sync.md §11): the parts of
// the API's PlanDetail the script reads, the export file `fetch` writes, and the fetch itself.
// Amounts in YNAB are milliunits (1/1000 of the currency unit); ours are cents.
import { readFileSync } from 'node:fs'

export const API = 'https://api.ynab.com/v1'
export const EXPORT_FORMAT = 'every-euro.ynab-export.v1'

export type Milli = number

export interface YnabAccount {
  id: string
  name: string
  type: string
  on_budget: boolean
  closed: boolean
  note: string | null
  balance: Milli
  deleted: boolean
}

export interface YnabPayee {
  id: string
  name: string
  transfer_account_id: string | null
  deleted: boolean
}

export interface YnabCategoryGroup {
  id: string
  name: string
  hidden: boolean
  deleted: boolean
}

export interface YnabCategory {
  id: string
  category_group_id: string
  category_group_name?: string
  name: string
  hidden: boolean
  note?: string | null
  budgeted: Milli
  activity: Milli
  balance: Milli
  goal_type?: 'TB' | 'TBD' | 'MF' | 'NEED' | 'DEBT' | null
  goal_needs_whole_amount?: boolean | null
  goal_day?: number | null
  goal_cadence?: number | null
  goal_cadence_frequency?: number | null
  goal_creation_month?: string | null
  goal_target?: Milli | null
  goal_target_month?: string | null
  goal_target_date?: string | null
  goal_under_funded?: Milli | null
  goal_overall_funded?: Milli | null
  goal_overall_left?: Milli | null
  goal_snoozed_at?: string | null
  deleted: boolean
}

export interface YnabMonth {
  month: string
  income: Milli
  budgeted: Milli
  activity: Milli
  to_be_budgeted: Milli
  deleted: boolean
  categories: YnabCategory[]
}

export interface YnabTransaction {
  id: string
  date: string
  amount: Milli
  memo: string | null
  cleared: 'cleared' | 'uncleared' | 'reconciled'
  approved: boolean
  flag_color: string | null
  account_id: string
  payee_id: string | null
  category_id: string | null
  transfer_account_id: string | null
  transfer_transaction_id: string | null
  import_id: string | null
  /** an imported row's payee text before YNAB's renaming rules, and as the bank sent it (`aliases`) */
  import_payee_name?: string | null
  import_payee_name_original?: string | null
  /** present on the transactions endpoint's rows, not in the plan export (which has payee_id) */
  payee_name?: string | null
  deleted: boolean
}

export interface YnabSubtransaction {
  id: string
  transaction_id: string
  amount: Milli
  memo: string | null
  payee_id: string | null
  category_id: string | null
  transfer_account_id: string | null
  transfer_transaction_id: string | null
  deleted: boolean
}

export interface PlanDetail {
  id: string
  name: string
  first_month: string
  last_month: string
  currency_format: { iso_code: string } | null
  accounts: YnabAccount[]
  payees: YnabPayee[]
  category_groups: YnabCategoryGroup[]
  categories: YnabCategory[]
  months: YnabMonth[]
  transactions: YnabTransaction[]
  subtransactions: YnabSubtransaction[]
}

/** What the delta request adds: only the deleted entities a full export leaves out. */
export interface Delta {
  server_knowledge: number
  category_groups: YnabCategoryGroup[]
  categories: YnabCategory[]
  months: { month: string; categories: YnabCategory[] }[]
}

/** The file `fetch` writes and `load` and `report` read. `today` is the export's Europe/Dublin date. */
export interface ExportFile {
  format: typeof EXPORT_FORMAT
  fetched_at: string
  today: string
  plan_id: string
  server_knowledge: number
  plan: PlanDetail
  delta: Delta
}

export class MigrationError extends Error {}

const DATE = /^\d{4}-\d{2}-\d{2}$/

/** A YYYY-MM-DD date in Europe/Dublin. */
export function dublinDate(at: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Dublin', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(at)
}

/**
 * Reads an export: the file `fetch` writes, or a raw API response ({data: {plan, server_knowledge}})
 * when `today` is given. Checks the shape only as far as the script relies on it.
 */
export function readExport(path: string, today?: string): ExportFile {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (e) {
    throw new MigrationError(`cannot read ${path} as JSON: ${(e as Error).message}`)
  }
  return asExport(raw, today)
}

export function asExport(raw: unknown, today?: string): ExportFile {
  const r = raw as Record<string, unknown> & { data?: { plan?: PlanDetail; server_knowledge?: number } }
  let exp: ExportFile
  if (r && r.format === EXPORT_FORMAT) {
    exp = { ...(r as unknown as ExportFile) }
  } else if (r && r.data && r.data.plan) {
    if (!today) throw new MigrationError('a raw API response has no export date: pass --today YYYY-MM-DD')
    exp = {
      format: EXPORT_FORMAT, fetched_at: '', today, plan_id: r.data.plan.id, server_knowledge: r.data.server_knowledge ?? 0,
      plan: r.data.plan, delta: { server_knowledge: 0, category_groups: [], categories: [], months: [] },
    }
  } else {
    throw new MigrationError(`not a YNAB export: expected "format": "${EXPORT_FORMAT}" (migrate-ynab fetch) or an API response`)
  }
  if (today) exp.today = today
  if (!DATE.test(exp.today ?? '')) throw new MigrationError('the export has no valid "today" (YYYY-MM-DD)')
  const p = exp.plan
  for (const k of ['accounts', 'payees', 'category_groups', 'categories', 'months', 'transactions', 'subtransactions'] as const) {
    if (!Array.isArray(p?.[k])) throw new MigrationError(`the plan has no ${k} array; was it fetched with GET /plans/{id}?`)
  }
  exp.delta = {
    server_knowledge: exp.delta?.server_knowledge ?? 0,
    category_groups: exp.delta?.category_groups ?? [],
    categories: exp.delta?.categories ?? [],
    months: exp.delta?.months ?? [],
  }
  return exp
}

// Fetch ----------------------------------------------------------------------------------------

export type FetchFn = (url: string, init: { headers: Record<string, string> }) => Promise<{
  ok: boolean
  status: number
  json: () => Promise<unknown>
}>

async function getJson(fetchFn: FetchFn, url: string, token: string): Promise<Record<string, unknown>> {
  const res = await fetchFn(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } })
  let body: Record<string, unknown> = {}
  try {
    body = (await res.json()) as Record<string, unknown>
  } catch {
    // an error page that is not JSON: the status says enough
  }
  if (!res.ok) {
    const err = (body.error ?? {}) as { name?: string; detail?: string }
    throw new MigrationError(`YNAB answered ${res.status}${err.name ? ` ${err.name}` : ''}${err.detail ? `: ${err.detail}` : ''}`)
  }
  return body
}

/**
 * GET /plans/{id} (the full export) and one delta request, GET /plans/{id}?last_knowledge_of_server=0,
 * which also lists deleted entities; only the deleted category groups, categories and month
 * categories are kept from it (bank-sync.md §11 step 1, "verify"). Two requests of YNAB's 200
 * an hour. The token goes in the Authorization header only, never in a URL or a message.
 */
export async function fetchExport(opts: { planId: string; token: string; fetchFn: FetchFn; now?: Date }): Promise<ExportFile> {
  const id = encodeURIComponent(opts.planId)
  const full = await getJson(opts.fetchFn, `${API}/plans/${id}`, opts.token)
  const data = full.data as { plan?: PlanDetail; server_knowledge?: number } | undefined
  if (!data?.plan) throw new MigrationError('YNAB answered without data.plan')
  const delta = await getJson(opts.fetchFn, `${API}/plans/${encodeURIComponent(data.plan.id)}?last_knowledge_of_server=0`, opts.token)
  const d = (delta.data as { plan?: PlanDetail; server_knowledge?: number } | undefined) ?? {}
  const dp = d.plan
  const now = opts.now ?? new Date()
  return asExport({
    format: EXPORT_FORMAT,
    fetched_at: now.toISOString(),
    today: dublinDate(now),
    plan_id: data.plan.id,
    server_knowledge: data.server_knowledge ?? 0,
    plan: data.plan,
    delta: {
      server_knowledge: d.server_knowledge ?? 0,
      category_groups: (dp?.category_groups ?? []).filter((g) => g.deleted),
      categories: (dp?.categories ?? []).filter((c) => c.deleted),
      months: (dp?.months ?? [])
        .map((m) => ({ month: m.month, categories: (m.categories ?? []).filter((c) => c.deleted) }))
        .filter((m) => m.categories.length > 0),
    },
  })
}
