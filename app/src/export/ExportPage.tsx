// Export (More → Export, the sidebar's lower group): a budget's transactions, its budget months or
// its categories as a CSV file, built in the browser from the same reads the app makes (no upload,
// no storage, no Edge Function). Two steps: "Make CSV" reads page by page with the rows counted as
// they come, then "Save" hands the file over (save.ts: the share sheet on a phone, a download
// elsewhere; the share sheet needs that second tap of its own) and "Copy as CSV" puts a small one
// on the clipboard. Changing a choice after a file was made starts again from "Make CSV".
//   phone    one column: what to export, its choices, then the file card
//   desktop  the choices on the left, the file card on the right, staying in view
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { budgetKeys, fetchCategories, fetchGroups } from '../api/budget'
import { useDb } from '../api/db'
import { fetchBudgetMonths, fetchExportTransactions, type Progress } from '../api/export'
import { fetchTargets, targetKeys } from '../api/targets'
import type { AccountBalance } from '../api/types'
import { CheckIcon, FileIcon, ImportIcon, RefreshIcon } from '../components/icons'
import { Badge, Button, Card, ErrorText, Field, inputClass, PageHeader, SectionLabel, Segmented, Select, Skeleton, useNotice } from '../components/ui'
import { addMonths, monthOf, type IsoDate } from '../lib/dates'
import { messageOf } from '../lib/errors'
import { useBudgets } from '../pages/AppShell'
import { ChipRow } from '../reports/filters'
import { monthShortYear, type MonthRange } from '../reports/model'
import { useAccounts } from '../register/useRegister'
import { budgetCsv, categoriesCsv, exportFileName, fileSize, transactionsCsv, type Csv, type FileSpan } from './csv'
import { CopyIcon, ShareIcon } from './icons'
import {
  accountFilter, accountList, accountsLabel, DATE_PRESETS, dateRange, dateRangeLabel, isChosen, MONTH_PRESETS, monthRange,
  monthsCount, monthsIn, rangeLabel, toggleAccount, type AccountChoice, type DatePreset, type DateRange, type ExportKind,
  type MonthPreset,
} from './model'
import { copyCsv, prefersShare, saveCsv } from './save'

/** Copying is for small files: past this many rows the file is the way. */
export const COPY_LIMIT = 1000

type Job =
  | { state: 'idle' }
  | { state: 'working'; key: string; progress: Progress }
  | { state: 'done'; key: string; csv: Csv; size: string }
  | { state: 'error'; key: string; message: string }

const KINDS: { value: ExportKind; label: string }[] = [
  { value: 'transactions', label: 'Transactions' },
  { value: 'budget', label: 'Budget' },
  { value: 'categories', label: 'Categories' },
]

const count = (n: number) => n.toLocaleString('en-IE')
const plural = (n: number, one: string, many = `${one}s`) => `${count(n)} ${n === 1 ? one : many}`

export function ExportPage({ budgetId, today }: { budgetId: string; today: IsoDate }) {
  const db = useDb()
  const qc = useQueryClient()
  const { notify } = useNotice()
  const budget = (useBudgets().data ?? []).find((b) => b.id === budgetId)
  const currency = budget?.currency ?? 'EUR'
  const accounts = useAccounts(budgetId)
  const categories = useQuery({ queryKey: budgetKeys.categories(budgetId), queryFn: () => fetchCategories(db, budgetId) })
  const groups = useQuery({ queryKey: budgetKeys.groups(budgetId), queryFn: () => fetchGroups(db, budgetId) })
  const current = monthOf(today)

  const [kind, setKind] = useState<ExportKind>('transactions')
  const [datePreset, setDatePreset] = useState<DatePreset>('this-month')
  const [customDates, setCustomDates] = useState<DateRange>(() => dateRange('this-month', today, { from: null, to: null }))
  const [choice, setChoice] = useState<AccountChoice>('all')
  const [uncleared, setUncleared] = useState(true)
  const [monthPreset, setMonthPreset] = useState<MonthPreset>('this-year')
  const [customMonths, setCustomMonths] = useState<MonthRange>({ from: addMonths(current, -2), to: current })
  const [job, setJob] = useState<Job>({ state: 'idle' })
  const run = useRef(0)

  const list = accountList(accounts.data ?? [])
  const ids = list.map((a) => a.account_id)
  const dates = dateRange(datePreset, today, customDates)
  const months = monthRange(monthPreset, current, customMonths)
  const span: FileSpan = kind === 'transactions' ? { kind, from: dates.from, to: dates.to, today }
    : kind === 'budget' ? { kind, from: months.from, to: months.to } : { kind, today }
  const fileName = exportFileName(budget?.name ?? 'budget', span)
  // a file made for other choices is not this one
  const key = JSON.stringify([budgetId, kind, kind === 'transactions' ? [dates, choice, uncleared] : kind === 'budget' ? months : today])
  const shown: Job = job.state !== 'idle' && job.key === key ? job : { state: 'idle' }
  const nothingChosen = kind === 'transactions' && choice !== 'all' && choice.length === 0

  // what was in flight for other choices is let go
  useEffect(() => { run.current += 1 }, [key])

  async function make() {
    const mine = ++run.current
    const live = () => run.current === mine
    setJob({ state: 'working', key, progress: { done: 0, total: kind === 'budget' ? monthsIn(months).length : null } })
    const progress = (p: Progress) => { if (live()) setJob({ state: 'working', key, progress: p }) }
    try {
      const [cats, grps] = await Promise.all([
        qc.fetchQuery({ queryKey: budgetKeys.categories(budgetId), queryFn: () => fetchCategories(db, budgetId) }),
        qc.fetchQuery({ queryKey: budgetKeys.groups(budgetId), queryFn: () => fetchGroups(db, budgetId) }),
      ])
      let csv: Csv
      if (kind === 'transactions') {
        const rows = await fetchExportTransactions(db, budgetId,
          { from: dates.from, to: dates.to, accountIds: accountFilter(choice), uncleared }, progress)
        csv = transactionsCsv(rows, { currency, categories: cats, groups: grps })
      } else if (kind === 'budget') {
        csv = budgetCsv(await fetchBudgetMonths(db, budgetId, monthsIn(months), progress), { currency, categories: cats, groups: grps })
      } else {
        const targets = await qc.fetchQuery({ queryKey: targetKeys.list(budgetId), queryFn: () => fetchTargets(db, budgetId) })
        csv = categoriesCsv(cats, grps, targets)
      }
      if (live()) setJob({ state: 'done', key, csv, size: fileSize(csv.text) })
    } catch (e) {
      if (live()) setJob({ state: 'error', key, message: messageOf(e) })
    }
  }

  async function save(csv: Csv) {
    const how = await saveCsv(csv.text, fileName)
    if (how === 'downloaded') notify(`Downloaded ${plural(csv.rows, 'row')}.`, 'success')
  }
  async function copy(csv: Csv) {
    if (await copyCsv(csv.text)) notify(`Copied ${plural(csv.rows, 'row')} as CSV.`, 'success')
    else notify('This browser did not allow copying. Save the file instead.', 'error')
  }

  const summary: { label: string; value: string }[] = kind === 'transactions' ? [
    { label: 'Dates', value: dateRangeLabel(dates) },
    { label: 'Accounts', value: accountsLabel(choice, ids.length) },
    { label: 'Uncleared rows', value: uncleared ? 'Included' : 'Left out' },
  ] : kind === 'budget' ? [
    { label: 'Months', value: rangeLabel(months) },
    { label: 'Columns', value: 'Assigned, Activity, Available' },
  ] : [
    { label: 'Columns', value: 'Group, Category, Hidden, Target' },
    { label: 'Order', value: 'As on the budget screen' },
  ]

  return (
    <div className="max-w-5xl">
      <PageHeader title="Export" subtitle="Transactions, the budget or the categories as a CSV file, made on this device. Nothing is uploaded." />
      <div className="lg:grid lg:grid-cols-[minmax(0,1fr)_21.5rem] lg:items-start lg:gap-x-8 lg:gap-y-6">
        <div className="min-w-0 space-y-6 lg:col-start-1 lg:row-start-1">
          <Segmented label="What to export" value={kind} onChange={setKind} options={KINDS} />
          {kind === 'transactions' ? (
            <>
              <section aria-label="Dates">
                <SectionLabel trailing={<span className="num">{dateRangeLabel(dates)}</span>}>Dates</SectionLabel>
                <ChipRow label="Dates" options={DATE_PRESETS} value={datePreset} onChange={setDatePreset} />
                {datePreset === 'custom' ? (
                  <Card className="mt-3 grid grid-cols-2 gap-3 p-4 [&>*]:min-w-0">
                    <Field label="From">
                      <input type="date" className={inputClass} aria-label="From" value={customDates.from ?? ''}
                             onChange={(e) => setCustomDates((r) => ({ ...r, from: e.target.value || null }))} />
                    </Field>
                    <Field label="To">
                      <input type="date" className={inputClass} aria-label="To" value={customDates.to ?? ''}
                             onChange={(e) => setCustomDates((r) => ({ ...r, to: e.target.value || null }))} />
                    </Field>
                  </Card>
                ) : null}
              </section>
              <AccountsChoice accounts={list} loading={accounts.isPending} error={accounts.error} choice={choice} onChange={setChoice}
                              budgetCurrency={currency} />
              <section aria-label="Rows">
                <SectionLabel>Rows</SectionLabel>
                <Card className="px-4 py-1">
                  <label className="flex min-h-12 cursor-pointer items-center justify-between gap-4 py-2">
                    <span className="min-w-0">
                      <span className="block text-body font-medium text-ink">Include uncleared rows</span>
                      <span className="block text-footnote text-ink-2">Rows not on a bank statement yet</span>
                    </span>
                    <Switch checked={uncleared} onChange={setUncleared} label="Include uncleared rows" />
                  </label>
                </Card>
              </section>
            </>
          ) : kind === 'budget' ? (
            <section aria-label="Months">
              <SectionLabel trailing={<span className="num">{rangeLabel(months)} · {monthsCount(months)}</span>}>Months</SectionLabel>
              <ChipRow label="Months" options={MONTH_PRESETS} value={monthPreset} onChange={setMonthPreset} />
              {monthPreset === 'custom' ? (
                <Card className="mt-3 grid grid-cols-2 gap-3 p-4">
                  <Field label="From">
                    <MonthSelect label="From month" value={months.from} current={current}
                                 onChange={(m) => setCustomMonths({ from: m, to: months.to })} />
                  </Field>
                  <Field label="To">
                    <MonthSelect label="To month" value={months.to} current={current}
                                 onChange={(m) => setCustomMonths({ from: months.from, to: m })} />
                  </Field>
                </Card>
              ) : null}
              <Note>Each category's assigned, activity and available, one row per category and month.</Note>
            </section>
          ) : (
            <section aria-label="Categories">
              <SectionLabel>Categories</SectionLabel>
              <Card className="p-4">
                {categories.isPending || groups.isPending ? <Skeleton className="h-4 w-2/3" /> : (
                  <p className="text-body text-ink">
                    {plural((categories.data ?? []).filter((c) => !c.is_inflow).length, 'category', 'categories')} in{' '}
                    {plural((groups.data ?? []).length, 'group')}
                  </p>
                )}
                <p className="mt-1 text-footnote text-ink-2">
                  Every category with its group, whether it is hidden, and its target in words, in the budget's order.
                </p>
              </Card>
            </section>
          )}
        </div>
        <FileCard className="mt-6 lg:sticky lg:top-8 lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:mt-0" fileName={fileName} kind={kind}
                  summary={summary} job={shown} disabled={nothingChosen} onMake={() => void make()} onSave={(csv) => void save(csv)}
                  onCopy={(csv) => void copy(csv)} />
        {/* after the file card on the phone, so making the file never moves its buttons; under the choices on a desktop */}
        {shown.state === 'done' && shown.csv.rows > 0 ? <Preview csv={shown.csv} className="mt-6 lg:col-start-1 lg:row-start-2 lg:mt-0" /> : null}
      </div>
    </div>
  )
}

/** The file's first rows as a table, scrolling sideways when its columns are wider than the screen. */
function Preview({ csv, className = '' }: { csv: Csv; className?: string }) {
  const right = (h: string) => /^(Outflow|Inflow|Assigned|Activity|Available|Currency)$/.test(h)
  // the right edge fades while there is more to scroll to
  const box = useRef<HTMLDivElement>(null)
  const [more, setMore] = useState(false)
  const measure = () => { const el = box.current; if (el) setMore(el.scrollLeft + el.clientWidth < el.scrollWidth - 2) }
  useLayoutEffect(measure, [csv])
  return (
    <section aria-label="Preview" className={className}>
      <SectionLabel trailing={<span className="num">First {Math.min(csv.preview.length, csv.rows)} of {plural(csv.rows, 'row')}</span>}>
        Preview
      </SectionLabel>
      <Card className="overflow-hidden">
        <div ref={box} onScroll={measure}
             className={`overflow-x-auto overscroll-x-contain ${more ? '[mask-image:linear-gradient(to_right,#000_calc(100%-3rem),transparent)]' : ''}`}>
          <table className="w-full text-left text-caption" data-testid="preview">
            <thead className="bg-sunken text-ink-2">
              <tr>
                {csv.header.map((h) => (
                  <th key={h} scope="col" className={`px-3 py-2 font-semibold whitespace-nowrap ${right(h) ? 'text-right' : ''}`}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {csv.preview.map((r, i) => (
                <tr key={i}>
                  {r.map((cell, j) => (
                    <td key={j} className={`num max-w-56 truncate px-3 py-2 whitespace-nowrap text-ink ${right(csv.header[j] ?? '') ? 'text-right' : ''}`}>
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </section>
  )
}

function Note({ children }: { children: ReactNode }) {
  return <p className="mt-3 px-1 text-footnote text-ink-2">{children}</p>
}

/** An on/off switch drawn over a real checkbox (the label around it toggles it too). */
function Switch({ checked, onChange, label }: { checked: boolean; onChange: (on: boolean) => void; label: string }) {
  return (
    <span className="relative inline-flex shrink-0">
      <input type="checkbox" role="switch" aria-label={label} checked={checked} onChange={(e) => onChange(e.target.checked)}
             className="peer absolute inset-0 z-10 cursor-pointer opacity-0" />
      <span aria-hidden="true"
            className={`h-7 w-12 rounded-full transition-colors duration-150 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent ${checked ? 'bg-accent' : 'bg-line-strong'}`} />
      <span aria-hidden="true"
            className={`absolute top-0.5 left-0.5 size-6 rounded-full bg-white shadow-[0_1px_3px_rgb(0_0_0/0.25)] transition-transform duration-150 ${checked ? 'translate-x-5' : ''}`} />
    </span>
  )
}

/** Months for the custom range: the last five years, newest first. */
function MonthSelect({ label, value, current, onChange }: { label: string; value: string; current: string; onChange: (m: string) => void }) {
  const options = Array.from({ length: 60 }, (_, i) => addMonths(current, -i))
  return (
    <Select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      {options.map((m) => <option key={m} value={m}>{monthShortYear(m)}</option>)}
    </Select>
  )
}

function AccountsChoice({ accounts, loading, error, choice, onChange, budgetCurrency }: {
  accounts: AccountBalance[]; loading: boolean; error: unknown; choice: AccountChoice; onChange: (c: AccountChoice) => void
  budgetCurrency: string
}) {
  const ids = accounts.map((a) => a.account_id)
  const all = useRef<HTMLInputElement>(null)
  const some = choice !== 'all' && choice.length > 0
  useEffect(() => { if (all.current) all.current.indeterminate = some }, [some])
  const row = 'flex min-h-12 cursor-pointer items-center gap-3 px-4 py-2.5 transition-colors hover:bg-sunken'
  const box = 'size-5 shrink-0 cursor-pointer accent-accent'
  return (
    <section aria-label="Accounts">
      <SectionLabel trailing={accounts.length > 0 ? accountsLabel(choice, ids.length) : null}>Accounts</SectionLabel>
      <Card className="overflow-hidden">
        {loading ? (
          <div className="space-y-3 p-4"><Skeleton className="h-4 w-1/2" /><Skeleton className="h-4 w-2/3" /><Skeleton className="h-4 w-2/5" /></div>
        ) : error ? (
          <div className="p-4"><ErrorText error={`Your accounts did not load: ${messageOf(error)}`} /></div>
        ) : (
          <ul className="divide-y divide-line">
            <li>
              <label className={row}>
                <input ref={all} type="checkbox" className={box} checked={choice === 'all'}
                       onChange={() => onChange(choice === 'all' ? [] : 'all')} />
                <span className="min-w-0 flex-1 text-body font-semibold text-ink">All accounts</span>
                <span className="num text-footnote text-ink-2">{ids.length}</span>
              </label>
            </li>
            {accounts.map((a) => (
              <li key={a.account_id}>
                <label className={row}>
                  <input type="checkbox" className={box} checked={isChosen(choice, a.account_id)}
                         onChange={() => onChange(toggleAccount(choice, a.account_id, ids))} />
                  <span className={`min-w-0 flex-1 truncate text-body ${a.closed ? 'text-ink-2' : 'text-ink'}`}>{a.account_name}</span>
                  {a.currency !== budgetCurrency ? <Badge>{a.currency}</Badge> : null}
                  {a.closed || !a.on_budget ? <span className="text-footnote text-ink-2">{a.closed ? 'Closed' : 'Tracking'}</span> : null}
                </label>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {accounts.some((a) => a.currency !== budgetCurrency) ? (
        <Note>A foreign-currency account's rows are in {budgetCurrency} under Outflow and Inflow, with their own amount in a last Currency column.</Note>
      ) : null}
    </section>
  )
}

const ABOUT: Record<ExportKind, string> = {
  transactions: 'Account, date, payee, category, memo, outflow and inflow',
  budget: 'Assigned, activity and available per category and month',
  categories: 'One row per category',
}

function FileCard({ fileName, kind, summary, job, disabled, onMake, onSave, onCopy, className = '' }: {
  fileName: string; kind: ExportKind; summary: { label: string; value: string }[]; job: Job; disabled: boolean
  onMake: () => void; onSave: (csv: Csv) => void; onCopy: (csv: Csv) => void; className?: string
}) {
  const done = job.state === 'done'
  const share = prefersShare()
  return (
    <Card className={`p-5 ${className}`} aria-label="File">
      <div className="flex items-start gap-3.5">
        <span className={`grid size-11 shrink-0 place-items-center rounded-control ${done ? 'bg-positive-soft text-positive' : 'bg-accent-soft text-accent-ink'}`}>
          {done ? <CheckIcon size={21} strokeWidth={2} /> : <FileIcon size={21} />}
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-body leading-snug font-semibold text-ink [overflow-wrap:anywhere]" data-testid="file-name">{fileName}</p>
          <p className="mt-0.5 text-footnote text-ink-2">{ABOUT[kind]}</p>
        </div>
      </div>
      <dl className="mt-4 divide-y divide-line border-y border-line">
        {summary.map((s) => (
          <div key={s.label} className="flex items-baseline justify-between gap-4 py-2.5 text-footnote">
            <dt className="shrink-0 text-ink-2">{s.label}</dt>
            <dd className="num min-w-0 text-right font-medium text-ink">{s.value}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-4" aria-live="polite">
        {job.state === 'working' ? <Working kind={kind} progress={job.progress} />
          : job.state === 'done' ? (
            job.csv.rows === 0 ? (
              <>
                <p className="mb-3 text-footnote text-ink-2">Nothing to export for these choices: the file would have its header only.</p>
                <Button size="lg" className="w-full" icon={<RefreshIcon size={18} />} onClick={onMake}>Make again</Button>
              </>
            ) : (
              <>
                <p className="mb-3 flex items-baseline justify-between gap-3 text-body">
                  <span className="font-semibold text-ink">Ready</span>
                  <span className="num text-footnote text-ink-2" data-testid="file-rows">{plural(job.csv.rows, 'row')} · {job.size}</span>
                </p>
                <div className="space-y-2">
                  <Button variant="primary" size="lg" className="w-full" icon={share ? <ShareIcon size={19} /> : <ImportIcon size={19} />}
                          onClick={() => onSave(job.csv)}>
                    {share ? 'Save or share' : 'Download CSV'}
                  </Button>
                  {job.csv.rows <= COPY_LIMIT ? (
                    <Button className="w-full" icon={<CopyIcon size={18} />} onClick={() => onCopy(job.csv)}>Copy as CSV</Button>
                  ) : null}
                </div>
              </>
            )
          ) : (
            <>
              {job.state === 'error' ? <div className="mb-3"><ErrorText error={job.message} /></div> : null}
              <Button variant="primary" size="lg" className="w-full" disabled={disabled} onClick={onMake}>
                {job.state === 'error' ? 'Try again' : 'Make CSV'}
              </Button>
              {disabled ? <p className="mt-2 text-center text-footnote text-ink-2">Choose at least one account.</p> : null}
            </>
          )}
      </div>
    </Card>
  )
}

function Working({ kind, progress }: { kind: ExportKind; progress: Progress }) {
  const { done, total } = progress
  const what = kind === 'budget' ? 'Reading months' : kind === 'categories' ? 'Reading categories' : 'Reading transactions'
  const figure = kind === 'budget'
    ? `${count(done)} of ${count(total ?? 0)}`
    : total !== null ? `${count(done)} of ${plural(total, 'row')}` : done > 0 ? plural(done, 'row') : ''
  const pct = total ? Math.min(100, Math.round((done / total) * 100)) : null
  return (
    <div>
      <p className="mb-2 flex items-baseline justify-between gap-3 text-footnote">
        <span className="font-medium text-ink">{what}…</span>
        <span className="num text-ink-2" data-testid="progress">{figure}</span>
      </p>
      <div role="progressbar" aria-label={what} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined}
           className="h-1.5 overflow-hidden rounded-full bg-sunken">
        {pct !== null ? (
          <div className="h-full rounded-full bg-accent transition-[width] duration-300" style={{ width: `${Math.max(pct, 4)}%` }} />
        ) : (
          <div className="h-full w-full animate-shimmer rounded-full bg-accent/50" />
        )}
      </div>
      <Button variant="primary" size="lg" className="mt-4 w-full" disabled>Making…</Button>
    </div>
  )
}
