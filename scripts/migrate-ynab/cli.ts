// migrate-ynab: the one-off YNAB migration (docs/bank-sync.md §11, SETUP.md "Add-on 2").
//
//   node --env-file=scripts/migrate-ynab/.env scripts/migrate-ynab/cli.ts fetch --plan <id> --out <file.json>
//   node scripts/migrate-ynab/cli.ts load --from <file.json> --budget-name <name> [--staging] --db <ENV_VAR>
//   node scripts/migrate-ynab/cli.ts report --budget <uuid> --from <file.json> --db <ENV_VAR>
//   node scripts/migrate-ynab/cli.ts delete-staging --budget <uuid> --db <ENV_VAR>
//   node scripts/migrate-ynab/cli.ts usd-cutover --budget <uuid> --account <name> --usd <amount> --db <ENV_VAR>
//   node scripts/migrate-ynab/cli.ts aliases --budget <uuid> --from <file.json> --db <ENV_VAR>
//
// fetch calls YNAB with the token in YNAB_TOKEN (never printed); load and report connect with
// the URL in the environment variable --db names, never a URL on the command line. Exit codes:
// 0 done and parity clean, 1 parity differences or a refused load, 2 a usage error.
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { loadAliases } from './aliases.ts'
import { openPg, urlFromEnv, UsageError, type Db } from './db.ts'
import { CutoverBlocked, deleteStaging, load, usdCutover } from './load.ts'
import { formatReport, parity } from './report.ts'
import { dublinDate, fetchExport, MigrationError, readExport, type FetchFn } from './ynab.ts'

export interface Io {
  env: Record<string, string | undefined>
  out: (line: string) => void
  err: (line: string) => void
  openDb?: (url: string) => Promise<Db>
  fetchFn?: FetchFn
  now?: () => Date
}

const here = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(here, '../..')

const USAGE = `usage:
  migrate-ynab fetch  --plan <plan id> --out <file.json>          (token in YNAB_TOKEN)
  migrate-ynab load   --from <file.json> --budget-name <name> [--staging] --db <ENV_VAR> [--today YYYY-MM-DD]
  migrate-ynab report --budget <budget uuid> --from <file.json> --db <ENV_VAR> [--today YYYY-MM-DD]
  migrate-ynab delete-staging --budget <budget uuid> --db <ENV_VAR>
  migrate-ynab usd-cutover --budget <budget uuid> --account <migrated account> --usd <USD balance, e.g. 866.00> --db <ENV_VAR>
              [--new-name <name>] [--today YYYY-MM-DD] [--tracking [--category <name>]]
  migrate-ynab aliases --budget <budget uuid> --from <file.json> --db <ENV_VAR>
  --tracking opens the USD account off-budget; an on-budget balance then leaves the budget through --category.
  aliases makes the bank texts YNAB kept name keys of the budget's payees (idempotent; counts only).
--db names the environment variable that holds the Postgres URL (session pooler, user postgres).`

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DATE = /^\d{4}-\d{2}-\d{2}$/

function insideRepo(path: string): boolean {
  const rel = relative(REPO_ROOT.toLowerCase(), resolve(path).toLowerCase())  // macOS paths ignore case
  return !rel.startsWith('..') && !isAbsolute(rel)
}

function opt(values: Record<string, unknown>, name: string): string | undefined {
  const v = values[name]
  return typeof v === 'string' ? v : undefined
}
function required(values: Record<string, unknown>, name: string): string {
  const v = opt(values, name)
  if (!v) throw new UsageError(`--${name} is required\n${USAGE}`)
  return v
}
function todayFlag(values: Record<string, unknown>): string | undefined {
  const t = opt(values, 'today')
  if (t !== undefined && !DATE.test(t)) throw new UsageError('--today takes YYYY-MM-DD')
  return t
}

async function withDb<T>(io: Io, envName: string | undefined, fn: (db: Db) => Promise<T>): Promise<T> {
  const url = urlFromEnv(envName, io.env)
  const db = await (io.openDb ?? openPg)(url)
  try {
    return await fn(db)
  } finally {
    await db.close()
  }
}

async function cmdFetch(values: Record<string, unknown>, io: Io): Promise<number> {
  const plan = required(values, 'plan')
  const out = required(values, 'out')
  if (!UUID.test(plan) && plan !== 'last-used' && plan !== 'default') throw new UsageError('--plan takes a plan id (a UUID), last-used or default')
  if (insideRepo(out)) {
    throw new UsageError(`refusing to write a real YNAB export inside the repository (${REPO_ROOT}); use a path outside it and outside iCloud`)
  }
  const token = io.env.YNAB_TOKEN
  if (!token) throw new UsageError('YNAB_TOKEN is not set: node --env-file=scripts/migrate-ynab/.env … (SETUP.md "Add-on 2")')
  const fetchFn = io.fetchFn ?? (globalThis.fetch as unknown as FetchFn)
  const exp = await fetchExport({ planId: plan, token, fetchFn, now: io.now?.() })
  mkdirSync(dirname(resolve(out)), { recursive: true, mode: 0o700 })
  writeFileSync(resolve(out), JSON.stringify(exp), { mode: 0o600 })
  if (resolve(out).includes(`${sep}Library${sep}Mobile Documents${sep}`)) {
    io.err('warning: the export is in iCloud Drive; real financial data is better kept outside it')
  }
  const p = exp.plan
  io.out(`Saved the export of plan ${exp.plan_id} (${p.months.length} months, ${p.transactions.length} transactions, `
    + `${exp.delta.categories.length} deleted categories from the delta; server_knowledge ${exp.server_knowledge}, today ${exp.today}).`)
  return 0
}

async function cmdLoad(values: Record<string, unknown>, io: Io): Promise<number> {
  const from = required(values, 'from')
  const budgetName = required(values, 'budget-name')
  const staging = values.staging === true
  const today = todayFlag(values)
  const exp = readExport(from, today)
  return withDb(io, opt(values, 'db'), async (db) => {
    try {
      const r = await load(db, exp, { budgetName, staging, today })
      io.out(`Loaded plan ${exp.plan_id} into ${staging ? 'staging' : 'the real'} budget "${budgetName}" ${r.budgetId}`
        + `${r.replaced ? ' (replacing the previous staging load)' : ''}.`)
      io.out(Object.entries(r.counts).map(([k, v]) => `${k} ${v}`).join(', '))
      for (const line of formatReport(r.parity, `Parity report (budget-rules.md §16), export of ${exp.today}:`)) io.out(line)
      if (r.parity.diffs.length) io.out(`Fix, then reload: … load --from ${from} --budget-name "${budgetName}" --staging --db …`)
      return r.parity.diffs.length ? 1 : 0
    } catch (e) {
      if (e instanceof CutoverBlocked) {
        for (const line of formatReport(e.parity, `Parity report (budget-rules.md §16), export of ${exp.today}:`)) io.out(line)
        io.err(e.message)
        return 1
      }
      throw e
    }
  })
}

async function cmdReport(values: Record<string, unknown>, io: Io): Promise<number> {
  const budget = required(values, 'budget')
  if (!UUID.test(budget)) throw new UsageError('--budget takes the budget id (a UUID) that load printed')
  const from = required(values, 'from')
  const today = todayFlag(values)
  const exp = readExport(from, today)
  return withDb(io, opt(values, 'db'), async (db) => {
    const p = await db.transaction((q) => parity(q, budget, exp, today ?? exp.today))
    for (const line of formatReport(p, `Parity report (budget-rules.md §16) for budget ${budget}, export of ${exp.today}:`)) io.out(line)
    return p.diffs.length ? 1 : 0
  })
}

async function cmdDeleteStaging(values: Record<string, unknown>, io: Io): Promise<number> {
  const budget = required(values, 'budget')
  if (!UUID.test(budget)) throw new UsageError('--budget takes the staging budget id (a UUID) that load printed')
  return withDb(io, opt(values, 'db'), async (db) => {
    const { name } = await deleteStaging(db, budget)
    io.out(`Deleted staging budget "${name}" ${budget}.`)
    return 0
  })
}

async function cmdUsdCutover(values: Record<string, unknown>, io: Io): Promise<number> {
  const budget = required(values, 'budget')
  if (!UUID.test(budget)) throw new UsageError('--budget takes the real budget id (a UUID)')
  const account = required(values, 'account')
  const usdText = required(values, 'usd')
  if (!/^\d+(\.\d{1,2})?$/.test(usdText)) throw new UsageError('--usd takes the USD balance the provider shows, e.g. 866.00')
  const [whole, frac = ''] = usdText.split('.')
  const usd = Number(whole) * 100 + Number(frac.padEnd(2, '0'))
  const today = todayFlag(values) ?? dublinDate(io.now?.() ?? new Date())
  return withDb(io, opt(values, 'db'), async (db) => {
    const r = await usdCutover(db, { budgetId: budget, account, usd, newName: opt(values, 'new-name'), today,
                                     tracking: values.tracking === true, category: opt(values, 'category') })
    io.out(`Opened USD account ${r.newAccountId}${r.onBudget ? '' : ' as a tracking account'}, moved ${(r.movedEur / 100).toFixed(2)} EUR into it as `
      + `${(r.arrivedUsd / 100).toFixed(2)} USD on ${today}${r.categoryId ? ` through "${opt(values, 'category')}"` : ''}, closed "${account}".`)
    return 0
  })
}

async function cmdAliases(values: Record<string, unknown>, io: Io): Promise<number> {
  const budget = required(values, 'budget')
  if (!UUID.test(budget)) throw new UsageError('--budget takes the budget id (a UUID) that load printed')
  const from = required(values, 'from')
  const exp = readExport(from, todayFlag(values))
  return withDb(io, opt(values, 'db'), async (db) => {
    const c = await loadAliases(db, exp, budget)
    io.out(`Payee aliases for budget ${budget} from plan ${exp.plan_id}: ${c.transactions} transactions with a bank payee text, `
      + `${c.keys} keys.`)
    io.out(`written ${c.written}, already known ${c.known}, the payee's own key ${c.own_key}, `
      + `more than one payee (left out) ${c.ambiguous}, payee not in the budget ${c.payee_missing}`)
    return 0
  })
}

export async function main(argv: string[], io: Io): Promise<number> {
  const [command, ...rest] = argv
  try {
    const { values } = parseArgs({
      args: rest,
      options: {
        plan: { type: 'string' }, out: { type: 'string' }, from: { type: 'string' }, 'budget-name': { type: 'string' },
        staging: { type: 'boolean' }, db: { type: 'string' }, budget: { type: 'string' }, today: { type: 'string' },
        account: { type: 'string' }, usd: { type: 'string' }, 'new-name': { type: 'string' },
        tracking: { type: 'boolean' }, category: { type: 'string' },
      },
      strict: true,
    })
    if (command === 'fetch') return await cmdFetch(values, io)
    if (command === 'load') return await cmdLoad(values, io)
    if (command === 'report') return await cmdReport(values, io)
    if (command === 'delete-staging') return await cmdDeleteStaging(values, io)
    if (command === 'usd-cutover') return await cmdUsdCutover(values, io)
    if (command === 'aliases') return await cmdAliases(values, io)
    throw new UsageError(USAGE)
  } catch (e) {
    if (e instanceof UsageError || (e as { code?: string }).code?.startsWith('ERR_PARSE_ARGS')) {
      io.err((e as Error).message)
      return 2
    }
    if (e instanceof MigrationError) {
      io.err(e.message)
      return 1
    }
    io.err(`failed: ${(e as Error).message}`)
    return 1
  }
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2), {
    env: process.env,
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  }).then((code) => {
    process.exitCode = code
  })
}
