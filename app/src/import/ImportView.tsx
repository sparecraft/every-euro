// Import a bank statement into one account (docs/bank-sync.md §4): pick a CSV, the adapter is
// chosen by its header, a dry run shows what would happen (new, already here, held, and the
// held rows), then the person commits. The file is read on the device and never uploaded; only
// its normalised rows reach import_rows().
//   phone    one column: the file, the counts, the details, the buttons
//   desktop  what the import will do row by row (held rows, notes, the file's rows with held,
//            already here and pending marked, skipped lines): from 1280 px in a pane right of
//            the file, the counts and the buttons; narrower, under them
// ImportStart is the Import screen (from More, or the sidebar): choose the account the statement
// belongs to.
import { useState, type DragEvent } from 'react'
import { useDb } from '../api/db'
import { importRows, newBatchId, type ImportInput, type ImportResult } from '../api/imports'
import type { AccountBalance } from '../api/types'
import { useInvalidateBudget } from '../budget/useBudget'
import { AccountsIcon, BankIcon, CheckIcon, ChevronRight, FileIcon, ImportIcon, InfoIcon } from '../components/icons'
import {
  Badge, Banner, Button, Card, EmptyState, ErrorText, LoadError, Loading, Money, PageHeader, SectionLabel, Skeleton, useNotice,
} from '../components/ui'
import { dayLabel, type IsoDate } from '../lib/dates'
import { messageOf } from '../lib/errors'
import { PANE_QUERY, useBreakpoint, useMatches } from '../lib/media'
import { useAccounts } from '../register/useRegister'
import { readStatement, type ParseResult } from './index'

type State =
  | { step: 'pick'; error: string | null }
  | { step: 'checking'; parsed: ParseResult; input: ImportInput }
  | { step: 'preview' | 'importing' | 'done'; parsed: ParseResult; input: ImportInput; result: ImportResult; error: string | null }

const REASONS: Record<string, string> = {
  future_date: 'dated after today; it imports from a later statement',
  before_opening: 'before the account was opened; not imported',
}

const BANKS = 'Revolut, AIB, Bank of Ireland or PTSB'
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** The file's currency must be the account's (Revolut exports one file per currency). */
function currencyProblem(parsed: ParseResult, account: AccountBalance): string | null {
  const other = parsed.currencies.find((c) => c !== account.currency)
  return other ? `This file is in ${other}; ${account.account_name} is in ${account.currency}. Choose the account that holds ${other}.` : null
}

// The Import tab ---------------------------------------------------------------------------------

export function ImportStart({ budgetId, onPick, onAccounts }: {
  budgetId: string; onPick: (accountId: string) => void; onAccounts?: () => void
}) {
  const accounts = useAccounts(budgetId)
  const open = (accounts.data ?? []).filter((a) => !a.closed)
  const groups = [
    { label: 'Cash accounts', rows: open.filter((a) => a.on_budget) },
    { label: 'Tracking accounts', rows: open.filter((a) => !a.on_budget) },
  ].filter((g) => g.rows.length > 0)
  return (
    <div>
      <PageHeader title="Import" subtitle="Bring in a CSV statement. Choose the account it belongs to." />
      {accounts.isPending ? <Loading rows={3} /> : accounts.error ? <ErrorText error={messageOf(accounts.error)} /> : open.length === 0 ? (
        <Card>
          <EmptyState icon={<AccountsIcon size={26} />} title="No accounts yet"
                      action={onAccounts ? <Button variant="primary" onClick={onAccounts}>Add an account</Button> : undefined}>
            A statement goes into an account; add the account first.
          </EmptyState>
        </Card>
      ) : (
        <div className="lg:grid lg:grid-cols-[minmax(0,1fr)_320px] lg:items-start lg:gap-6">
          <div className="space-y-5">
            {groups.map((g) => (
              <section key={g.label}>
                <SectionLabel>{g.label}</SectionLabel>
                <ul className="divide-y divide-line overflow-hidden rounded-card bg-surface shadow-card">
                  {g.rows.map((a) => (
                    <li key={a.account_id}>
                      <button type="button" onClick={() => onPick(a.account_id)}
                              className="flex min-h-14 w-full items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-sunken active:bg-sunken">
                        <span className="grid size-9 shrink-0 place-items-center rounded-full bg-accent-soft text-accent-ink"><BankIcon size={18} /></span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-body font-medium">{a.account_name}</span>
                          <span className="block text-footnote text-ink-2">{a.currency}</span>
                        </span>
                        <Money cents={a.balance_native} currency={a.currency} kind="balance" className="text-body" />
                        <ChevronRight size={18} className="text-muted" />
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
          <HowItWorks className="mt-5 lg:mt-7" />
        </div>
      )}
    </div>
  )
}

function HowItWorks({ className = '' }: { className?: string }) {
  const steps = [
    `Download a CSV statement from ${BANKS}.`,
    'Pick it here. It is read on this device; the file itself is never uploaded.',
    'Check what would happen: new rows, rows already here and rows held back.',
    'Import, then categorise the new rows on the review list.',
  ]
  return (
    <aside aria-label="How importing works" className={`rounded-card bg-surface p-5 shadow-card ${className}`}>
      <h2 className="flex items-center gap-2 text-body font-semibold"><InfoIcon size={18} className="text-accent-ink" />How importing works</h2>
      <ol className="mt-3 space-y-2.5">
        {steps.map((s, i) => (
          <li key={s} className="flex gap-3 text-footnote text-ink-2">
            <span className="num grid size-6 shrink-0 place-items-center rounded-full bg-sunken text-caption font-semibold text-ink">{i + 1}</span>
            <span className="pt-0.5">{s}</span>
          </li>
        ))}
      </ol>
      <p className="mt-4 text-footnote text-ink-2">Importing the same file twice changes nothing: rows already here are recognised.</p>
    </aside>
  )
}

// One account ------------------------------------------------------------------------------------

export function ImportView({ budgetId, accountId, today, onDone, onReview }: {
  budgetId: string; accountId: string; today: IsoDate; onDone: () => void; onReview: () => void
}) {
  const db = useDb()
  const accounts = useAccounts(budgetId)
  const invalidate = useInvalidateBudget(budgetId)
  const layout = useBreakpoint()
  const roomy = useMatches(PANE_QUERY)
  const { notify } = useNotice()
  const [state, setState] = useState<State>({ step: 'pick', error: null })

  if (accounts.isPending) return <Loading rows={3} />
  if (accounts.error) return <LoadError error={accounts.error} />
  const account = accounts.data.find((a) => a.account_id === accountId)
  if (!account) return <EmptyState icon={<AccountsIcon size={26} />} title="Not in this budget">This account is not in this budget.</EmptyState>
  if (account.closed) {
    return <EmptyState icon={<AccountsIcon size={26} />} title="Closed account">{account.account_name} is closed; nothing can be imported into it.</EmptyState>
  }

  async function pick(file: File) {
    try {
      const parsed = await readStatement(file)
      const problem = currencyProblem(parsed, account!)
      if (problem) return setState({ step: 'pick', error: problem })
      const input: ImportInput = { batchId: newBatchId(), accountId, fileName: file.name, today, rows: parsed.rows }
      setState({ step: 'checking', parsed, input })
      const result = await importRows(db, input, false)
      setState({ step: 'preview', parsed, input, result, error: null })
    } catch (e) {
      setState({ step: 'pick', error: messageOf(e) })
    }
  }

  async function commit() {
    if (state.step !== 'preview') return
    setState({ ...state, step: 'importing' })
    try {
      const result = await importRows(db, state.input, true)
      setState({ ...state, step: 'done', result, error: null })
      notify(`Imported ${plural(result.new, 'new row')} into ${account!.account_name}.`, 'success')
    } catch (e) {
      setState({ ...state, step: 'preview', error: messageOf(e) })
    } finally {
      void invalidate()
    }
  }

  const wide = layout === 'desktop'
  // side by side from 1280 px; narrower, the details (with the rows) go under the file
  const twoPane = wide && roomy
  const picking = state.step === 'pick' || state.step === 'checking'
  const result = 'result' in state ? state.result : null

  const left = (
    <div className="space-y-4">
      {picking ? (
        <Card className="p-4">
          <DropZone disabled={state.step === 'checking'} onFile={(f) => void pick(f)} />
          {state.step === 'checking' ? (
            <p role="status" className="mt-3 flex items-center gap-2 text-footnote text-ink-2">
              <span className="size-2 animate-pulse rounded-full bg-accent" aria-hidden="true" />Checking the file against the register…
            </p>
          ) : null}
          {state.step === 'pick' ? <ErrorText error={state.error} /> : null}
        </Card>
      ) : null}
      {result && 'parsed' in state ? (
        <>
          <FileChip parsed={state.parsed} fileName={state.input.fileName} rows={result.rows} done={state.step === 'done'} />
          <Counts result={result} />
        </>
      ) : null}
      {state.step === 'preview' || state.step === 'importing' ? (
        <div className="space-y-2">
          <ErrorText error={state.error} />
          <Button variant="primary" size="lg" className="w-full" disabled={state.step === 'importing' || !hasWork(state.result)}
                  onClick={() => void commit()}>
            {!hasWork(state.result) ? 'Nothing new to import'
              : state.result.new > 0 ? `Import ${plural(state.result.new, 'new row')}` : 'Import'}
          </Button>
          <Button className="w-full" disabled={state.step === 'importing'} onClick={() => setState({ step: 'pick', error: null })}>
            Choose another file
          </Button>
        </div>
      ) : null}
      {state.step === 'done' ? (
        <div className="grid grid-cols-2 gap-2">
          <Button onClick={onDone}>Back to {account.account_name}</Button>
          <Button variant="primary" onClick={onReview}>Review new rows</Button>
        </div>
      ) : null}
    </div>
  )

  const details = result && 'parsed' in state
    ? <Details parsed={state.parsed} result={result} currency={account.currency} done={state.step === 'done'} showRows={wide} />
    : state.step === 'checking' && wide ? <DetailsSkeleton /> : <HowItWorks />

  return (
    <div>
      <PageHeader title={`Import into ${account.account_name}`}
                  subtitle={`A CSV statement from ${BANKS}, up to 2 MB. The file stays on this device; only its rows are sent.`} />
      <section aria-label={result ? 'Import preview' : undefined}
               className={twoPane ? 'grid grid-cols-[minmax(0,380px)_minmax(0,1fr)] items-start gap-6' : 'space-y-4'}>
        {left}{details}
      </section>
    </div>
  )
}

const hasWork = (r: ImportResult) => r.new + r.matched + r.reverted + r.held > 0

function DropZone({ disabled, onFile }: { disabled: boolean; onFile: (file: File) => void }) {
  const [over, setOver] = useState(false)
  const drop = (e: DragEvent) => {
    e.preventDefault()
    setOver(false)
    const f = e.dataTransfer.files?.[0]
    if (f && !disabled) onFile(f)
  }
  return (
    <label onDragOver={(e) => { e.preventDefault(); setOver(true) }} onDragLeave={() => setOver(false)} onDrop={drop}
           className={`flex cursor-pointer flex-col items-center rounded-card border-2 border-dashed px-4 py-8 text-center transition-colors focus-within:border-accent focus-within:ring-3 focus-within:ring-accent/20 ${over
             ? 'border-accent bg-accent-soft' : 'border-line-strong hover:border-accent hover:bg-sunken'} ${disabled ? 'pointer-events-none opacity-60' : ''}`}>
      <span className="grid size-12 place-items-center rounded-full bg-accent-soft text-accent-ink"><ImportIcon size={24} /></span>
      <span className="mt-3 text-body font-semibold text-ink">Choose a statement</span>
      <span className="mt-0.5 text-footnote text-ink-2">or drop the CSV file here</span>
      <input type="file" accept=".csv,text/csv" aria-label="Statement file" className="sr-only" disabled={disabled}
             onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) onFile(f) }} />
    </label>
  )
}

function FileChip({ parsed, fileName, rows, done }: { parsed: ParseResult; fileName: string; rows: number; done: boolean }) {
  return (
    <div className="flex items-center gap-3 rounded-card bg-surface px-4 py-3 shadow-card">
      <span className={`grid size-10 shrink-0 place-items-center rounded-control ${done ? 'bg-positive-soft text-positive' : 'bg-accent-soft text-accent-ink'}`}>
        {done ? <CheckIcon size={20} /> : <FileIcon size={20} />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-body font-semibold">{fileName}</span>
        <span className="block text-footnote text-ink-2">{parsed.bankName} statement · {plural(rows, 'row')}</span>
      </span>
      {done ? <Badge tone="positive">Imported</Badge> : <Badge tone="accent">Preview</Badge>}
    </div>
  )
}

function Counts({ result }: { result: ImportResult }) {
  const tile = 'rounded-card bg-surface px-3 py-3 text-center shadow-card'
  return (
    <dl className="grid grid-cols-3 gap-2">
      <div className={tile}><dt className="text-caption font-semibold text-ink-2">New</dt>
        <dd className="num font-display text-title font-bold text-accent-ink" data-testid="count-new">{result.new}</dd></div>
      <div className={tile}><dt className="text-caption font-semibold text-ink-2">Already here</dt>
        <dd className="num font-display text-title font-bold" data-testid="count-duplicate">{result.duplicate + result.matched}</dd></div>
      <div className={tile}><dt className="text-caption font-semibold text-ink-2">Held</dt>
        <dd className={`num font-display text-title font-bold ${result.held > 0 ? 'text-caution' : 'text-muted'}`} data-testid="count-held">{result.held}</dd></div>
    </dl>
  )
}

function DetailsSkeleton() {
  return (
    <div className="space-y-3 rounded-card bg-surface p-5 shadow-card" aria-hidden="true">
      {[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-8 w-full" />)}
    </div>
  )
}

function Details({ parsed, result, currency, done, showRows }: {
  parsed: ParseResult; result: ImportResult; currency: string; done: boolean; showRows: boolean
}) {
  const lines: string[] = []
  if (result.pending > 0) lines.push(`${plural(result.pending, 'pending row')} among the new ones`)
  if (result.matched > 0) lines.push(`${plural(result.matched, 'row')} you entered by hand or saw pending ${result.matched === 1 ? 'is' : 'are'} matched`)
  if (result.reverted > 0) lines.push(`${plural(result.reverted, 'pending row')} the bank reverted ${done ? 'removed' : 'to remove'}`)
  if (result.transfers > 0) lines.push(`${plural(result.transfers, 'transfer')} between your accounts ${done ? 'linked' : 'to link'}`)
  if (result.ambiguous > 0) lines.push(`${plural(result.ambiguous, 'possible transfer')} to check on the review list`)
  if ((result.possible_match ?? 0) > 0) {
    lines.push(`${plural(result.possible_match!, 'row')} close to one you entered by hand: the review list asks if ${result.possible_match === 1 ? 'it is' : 'they are'} the same payment`)
  }
  if (result.auto_approved > 0) lines.push(`${plural(result.auto_approved, 'row')} approved by your rules`)
  const held = new Set(result.held_rows.map((h) => h.line))
  const here = new Set(result.duplicate_lines ?? [])
  return (
    <div className="space-y-4">
      {parsed.warnings.map((w) => <Banner key={w} tone="caution" role="alert">{w}</Banner>)}
      {lines.length > 0 ? (
        <Card className="p-4">
          <h2 className="text-footnote font-semibold tracking-wide text-ink-2 uppercase">{done ? 'What happened' : 'What will happen'}</h2>
          <ul className="mt-2 space-y-1.5">
            {lines.map((l) => (
              <li key={l} className="flex items-start gap-2 text-body"><CheckIcon size={16} className="mt-1 shrink-0 text-accent-ink" />{l}</li>
            ))}
          </ul>
        </Card>
      ) : null}
      {result.held_rows.length > 0 ? (
        <Card className="p-4">
          <h2 className="text-footnote font-semibold tracking-wide text-caution uppercase">Held rows</h2>
          <ul className="mt-1 divide-y divide-line">
            {result.held_rows.map((h) => (
              <li key={`${h.line}-${h.amount}`} className="py-2">
                <p className="flex justify-between gap-2 text-body"><span className="truncate">{h.payee_raw ?? '—'}</span>
                  <Money cents={h.amount} currency={currency} kind="flow" /></p>
                <p className="text-footnote text-ink-2">{dayLabel(h.date)} · line {h.line} · {REASONS[h.reason] ?? h.reason}</p>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
      {showRows && parsed.rows.length > 0 ? (
        <Card className="overflow-hidden">
          <h2 className="px-4 pt-4 pb-2 text-footnote font-semibold tracking-wide text-ink-2 uppercase">Rows in the file</h2>
          <div className="max-h-[28rem] overflow-y-auto">
            <table className="w-full text-footnote">
              <thead className="sticky top-0 bg-surface text-caption font-semibold tracking-wide text-muted uppercase">
                <tr><th scope="col" className="py-2 pl-4 text-left">Date</th><th scope="col" className="px-2 py-2 text-left">Payee</th>
                  <th scope="col" className="px-2 py-2 text-left">Status</th><th scope="col" className="py-2 pr-4 text-right">Amount</th></tr>
              </thead>
              <tbody>
                {parsed.rows.slice(0, 300).map((r) => (
                  <tr key={`${r.line}-${r.amount}-${r.fee ? 'fee' : ''}`} className="border-t border-line">
                    <td className="num py-2 pl-4 whitespace-nowrap text-ink-2">{dayLabel(r.date)}</td>
                    <td className="max-w-0 truncate px-2 py-2">{r.payee_raw}</td>
                    <td className="px-2 py-2">
                      {held.has(r.line) ? <Badge tone="caution">held</Badge>
                        : here.has(r.line) ? <Badge>already here</Badge>
                          : r.status !== 'booked' ? <Badge>{r.status}</Badge> : null}
                    </td>
                    <td className="py-2 pr-4 text-right"><Money cents={r.amount} currency={currency} kind="flow" /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      ) : null}
      {parsed.skipped.length > 0 ? (
        <details className="rounded-card bg-surface px-4 py-3 shadow-card">
          <summary className="cursor-pointer text-footnote font-medium text-ink-2">{plural(parsed.skipped.length, 'line')} of the file not imported</summary>
          <ul className="mt-2 space-y-1 text-footnote text-ink-2">
            {parsed.skipped.map((s) => <li key={s.line}>Line {s.line}: {s.reason}</li>)}
          </ul>
        </details>
      ) : null}
    </div>
  )
}
