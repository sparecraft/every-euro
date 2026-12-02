// The review list (docs/bank-sync.md §12, v_review): imported rows waiting for approval, rows
// without a category, rows the import flagged, stale pending rows, held bank rows and alerts.
// Each row shows the raw bank payee next to the clean one and the suggested category with the
// reason; approve, categorise, rename (optionally as a rule, with a category and auto-approval)
// and "pick the transfer partner" or "not a transfer" are one tap each; any other row can be
// linked as a transfer by hand, also to an account in another currency (fx_transfer_candidates). Any pending row,
// stale or not, has "Remove" (dismiss_pending, a second tap confirms), a PTSB possible duplicate is settled as the same
// payment or a separate one (resolve_possible_duplicate), a bank row that may be a payment the
// person entered shows both side by side with "Same payment" or "Separate payment"
// (resolve_possible_match; bank-sync.md §4 "Rows the app wrote meet the bank's"), and a bank row held because it is dated
// before its account opened is already in the budget or imported as new (resolve_held_row). M4:
// "Apply rules" re-runs the rules over the waiting rows, a line says how the rules did this month
// (rules_health), and the rules themselves have their own page. Claude's v_review is the same list.
// Splits (rules §6): a plain on-budget row's category picker starts with "Split…" and has a Split
// button beside it, both opening the register's split sheet (SplitEditor) for the row. v_review
// gives a split parent no category and each uncategorised line a card of its own, and does not
// say which rows are splits, so the rows it could be (a parent card without a category whose row
// has no uncategorised item of its own, and the lines' parents) are read from v_transactions. A
// split's card lists its lines with "Edit split"; a line's card keeps its own picker and opens
// the whole split. A split counts as categorised when no line of it waits on the list, so it is
// Ready to approve and in "Approve all" then, as a categorised plain row is.
// A transfer side's card has "Undo transfer" (undo_transfer, bank-sync.md §7): a second tap
// confirms, since its other side goes too unless the bank sent it; the row then waits here for
// a category as any plain row does.
//   phone    the rows grouped by what they need (a look, a category, approval), each a card with
//            its actions
//   desktop  two panes: the grouped list on the left, the selected row with its actions on the
//            right; the arrow keys move through the list and A approves the selected row
// Offline, the list is the one the app last loaded, and a note over it says when (pwa/OfflineNote).
import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { budgetKeys, fetchCategories, fetchGroups } from '../api/budget'
import { useDb } from '../api/db'
import { fetchSplitRows, undoTransfer } from '../api/register'
import {
  approve, clearReviewFlag, dismissAlert, dismissPending, fetchCandidates, fetchFxCandidates, fetchReview, linkTransfer,
  renamePayee, resolveHeldRow, resolvePossibleDuplicate, resolvePossibleMatch, reviewKeys, setCategory, splitAlert, alertKind, CONNECTION_ALERTS,
  type Candidate, type MatchedEntry, type RenameInput, type ReviewItem, type ReviewKind,
} from '../api/review'
import { applyRules, fetchRulesHealth, rulesKeys } from '../api/rules'
import type { Category, CategoryGroup, RegisterRow } from '../api/types'
import { AlertIcon, CheckIcon, ChevronRight, ClockIcon, LinkIcon, RefreshIcon, RulesIcon, SparkIcon, SplitIcon, TransferIcon } from '../components/icons'
import {
  Banner, Button, Card, EmptyState, ErrorText, Field, inputClass, LoadError, Loading, Money, PageHeader, SectionLabel, Sheet, Skeleton, useNotice,
} from '../components/ui'
import { dayLabel, monthLabel, monthOf, todayDublin, type IsoDate } from '../lib/dates'
import { messageOf } from '../lib/errors'
import { useBreakpoint } from '../lib/media'
import { OfflineNote } from '../pwa/OfflineNote'
import { CategoryPicker } from '../register/pickers'
import { SplitEditor, type SplitTarget } from '../register/SplitEditor'
import { useAccounts, useBudgetWrite } from '../register/useRegister'
import { RuleOptions, type RuleChoice } from './RuleOptions'

/** One card per transaction (or split line), with every reason it is on the list. */
interface Entry {
  key: string
  /** what set_category takes: the split line, else the transaction */
  rowId: string
  txnId: string
  item: ReviewItem
  kinds: Set<ReviewKind>
  details: string[]
  /** the transaction's register row when it is a split: a parent's card, or one of its lines' */
  split?: RegisterRow
}

/** At most this many rows are read to learn which cards are splits. */
const SPLIT_READ_LIMIT = 100

/** The transactions that may be splits: the parents of line cards, and parent cards without a
 *  category whose row has no uncategorised item of its own (a plain row without one always has). */
function splitCandidates(entries: Entry[]): string[] {
  const ids = new Set<string>()
  for (const e of entries) {
    if (e.item.line_id) ids.add(e.txnId)
    else if (e.item.category_id === null && e.item.on_budget === true && e.item.transfer_id === null && !e.kinds.has('uncategorised')) {
      ids.add(e.txnId)
    }
  }
  return [...ids].sort().slice(0, SPLIT_READ_LIMIT)
}

function group(items: ReviewItem[]) {
  const entries = new Map<string, Entry>()
  const held: ReviewItem[] = []
  const alerts: ReviewItem[] = []
  for (const it of items) {
    if (it.item === 'held_row') held.push(it)
    else if (it.item === 'alert') alerts.push(it)
    else if (it.transaction_id) {
      const key = it.line_id ?? it.transaction_id
      const e = entries.get(key) ?? { key, rowId: key, txnId: it.transaction_id, item: it, kinds: new Set(), details: [] }
      e.kinds.add(it.item)
      if (it.detail && it.item !== 'unapproved') e.details.push(it.detail)
      entries.set(key, e)
    }
  }
  return { entries: [...entries.values()], held, alerts }
}

const DETAILS: Record<string, string> = {
  transfer_ambiguous: 'Possibly a transfer: more than one account has the other side',
  bank_reverted: 'The bank reverted this pending payment',
  bank_amount_changed: 'The bank changed the amount',
  possible_duplicate: 'The bank sent a payment like this again under a new reference (PTSB): the same payment, or a separate one?',
  possible_match: 'This may be a payment you entered yourself: the same payment, or a separate one?',
}
/** A reason line: the known flags in words; a stale pending row's "not seen since <date>" (v_review) with the day. */
function detailText(d: string): string {
  const stale = /^not seen since (\d{4}-\d{2}-\d{2})$/.exec(d)
  return stale ? `Not seen by the bank since ${dayLabel(stale[1]!)}` : DETAILS[d] ?? d
}
const HELD: Record<string, string> = {
  future_date: 'dated after today',
  before_opening: 'before the account was opened',
  unmapped: 'waiting to be imported from a bank account',
  possible_duplicate: 'may repeat a payment already in the register (see above)',
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

type SectionKey = 'look' | 'stale' | 'uncategorised' | 'approve'
const SECTIONS: { key: SectionKey; title: string; hint: string }[] = [
  { key: 'look', title: 'Needs a look', hint: 'The import flagged these: a possible transfer, a changed or repeated payment, one you may have entered.' },
  { key: 'stale', title: 'Pending too long', hint: 'The bank stopped sending these pending payments.' },
  { key: 'uncategorised', title: 'Needs a category', hint: 'Choose a category, then approve.' },
  { key: 'approve', title: 'Ready to approve', hint: 'Categorised by a rule or what the payee had before.' },
]

/** A card's row has its categories: its own, or (a split's card) every line's. */
function categorised(e: Entry, linesWaiting: Set<string>): boolean {
  if (e.item.category_id) return true
  return e.split !== undefined && !e.item.line_id && !linesWaiting.has(e.txnId)
}

/** Each row in exactly one section: the most pressing reason it is on the list. */
function sectionOf(e: Entry, linesWaiting: Set<string>): SectionKey {
  if (e.kinds.has('needs_review')) return 'look'
  if (e.kinds.has('pending_stale')) return 'stale'
  if (!categorised(e, linesWaiting) && e.item.on_budget === true && e.item.transfer_id === null) return 'uncategorised'
  return 'approve'
}

export function ReviewView({ budgetId, onRules, onConnections }: {
  budgetId: string
  /** opens the budget's payee rules */
  onRules?: () => void
  /** opens Bank connections, where a connection's alert is fixed */
  onConnections?: () => void
}) {
  const db = useDb()
  const { notify } = useNotice()
  const review = useQuery({ queryKey: reviewKeys.list(budgetId), queryFn: () => fetchReview(db, budgetId) })
  const categories = useQuery({ queryKey: budgetKeys.categories(budgetId), queryFn: () => fetchCategories(db, budgetId) })
  const groups = useQuery({ queryKey: budgetKeys.groups(budgetId), queryFn: () => fetchGroups(db, budgetId) })
  const [renaming, setRenaming] = useState<Entry | null>(null)
  const [pairing, setPairing] = useState<Entry | null>(null)
  // today is taken when the sheet opens, so one opened after midnight has the new date
  const [splitting, setSplitting] = useState<{ target: SplitTarget; today: IsoDate } | null>(null)
  const grouped = group(review.data ?? [])
  const candidates = splitCandidates(grouped.entries)
  const splitRows = useQuery({
    queryKey: reviewKeys.splits(budgetId, candidates), queryFn: () => fetchSplitRows(db, budgetId, candidates),
    enabled: candidates.length > 0,
    // a changed list keeps the splits it knew while the new read runs, so no card jumps section
    placeholderData: (previous) => previous,
  })
  const approveRows = useBudgetWrite(budgetId, (d, ids: string[]) => approve(d, ids))
  const categorise = useBudgetWrite(budgetId, (d, a: { rowId: string; categoryId: string | null }) =>
    setCategory(d, a.rowId, a.categoryId))
  const remove = useBudgetWrite(budgetId, (d, e: Entry) => dismissPending(d, e.txnId, e.item.version ?? 0))
  const settle = useBudgetWrite(budgetId, (d, a: { txnId: string; same: boolean }) => resolvePossibleDuplicate(d, a.txnId, a.same))
  const answerMatch = useBudgetWrite(budgetId, (d, a: { e: Entry; same: boolean }) =>
    resolvePossibleMatch(d, a.e.txnId, a.same, a.e.item.version ?? 0))
  const settleHeld = useBudgetWrite(budgetId, (d, a: { rowId: string; importIt: boolean }) => resolveHeldRow(d, a.rowId, a.importIt))
  const dismiss = useBudgetWrite(budgetId, (d, id: string) => dismissAlert(d, id))
  const notTransfer = useBudgetWrite(budgetId, (d, txnId: string) => clearReviewFlag(d, txnId, 'transfer_ambiguous'))
  const undo = useBudgetWrite(budgetId, (d, e: Entry) => undoTransfer(d, e.txnId, e.item.version ?? 0))
  const rerun = useBudgetWrite(budgetId, (d, _: null) => applyRules(d, budgetId))
  const layout = useBreakpoint()

  const all = [review, categories, groups, ...(candidates.length > 0 ? [splitRows] : [])]
  if (all.some((q) => q.isPending)) return <Loading rows={6} />
  const error = all.find((q) => q.error)?.error
  if (error) return <LoadError error={error} />
  const { held, alerts } = grouped
  const splits = new Map((splitRows.data ?? []).map((r) => [r.id, r]))
  const entries = grouped.entries.map((e): Entry => ({ ...e, split: splits.get(e.txnId) }))
  // the splits with a line still to categorise
  const linesWaiting = new Set(entries.filter((e) => e.item.line_id).map((e) => e.txnId))
  // flagged rows (a reverted payment, a possible transfer) are approved one at a time, after a look
  const ready = entries.filter((e) => e.kinds.has('unapproved') && !e.kinds.has('needs_review') && categorised(e, linesWaiting)
    && !e.item.line_id).map((e) => e.txnId)
  const busy = approveRows.isPending || categorise.isPending || remove.isPending || settle.isPending || notTransfer.isPending
    || rerun.isPending || settleHeld.isPending || undo.isPending || answerMatch.isPending
  const onHeld = (rowId: string, importIt: boolean) => settleHeld.mutate({ rowId, importIt }, {
    onSuccess: (r) => notify(r.dismissed ? 'Kept out of the register: already in the budget.'
      : r.matched > 0 ? 'It matched a row already in the register.' : 'Imported as a new row; approve it above.', 'success'),
  })
  const sections = SECTIONS.map((sec) => ({ ...sec, entries: entries.filter((e) => sectionOf(e, linesWaiting) === sec.key) }))
    .filter((sec) => sec.entries.length > 0)
  const ordered = sections.flatMap((sec) => sec.entries)
  const rowProps = (e: Entry) => ({
    entry: e, categories: categories.data ?? [], groups: groups.data ?? [], busy,
    onApprove: () => approveRows.mutate([e.txnId]),
    onCategory: (categoryId: string | null) => categorise.mutate({ rowId: e.rowId, categoryId }),
    onRename: () => setRenaming(e), onPair: () => setPairing(e),
    onRemove: () => remove.mutate(e, { onSuccess: () => notify('Removed. If the bank books it later, it comes back as a new row.', 'success') }),
    onSettle: (same: boolean) => settle.mutate({ txnId: e.txnId, same }),
    onMatch: (same: boolean) => answerMatch.mutate({ e, same }, {
      onSuccess: () => notify(same ? 'Joined with your entry; it keeps your category and memo.' : 'Kept as a separate payment.', 'success'),
    }),
    onNotTransfer: () => notTransfer.mutate(e.txnId),
    onUndoTransfer: () => undo.mutate(e, {
      onSuccess: (r) => notify(r.partner_deleted ? 'Transfer undone; its other side was removed.'
        : 'Transfer undone; its other side stays as a row of its own.', 'success'),
    }),
    onSplit: splitTargetOf(e) ? () => setSplitting({ target: splitTargetOf(e)!, today: todayDublin() }) : undefined,
  })
  const approveAll = ready.length > 1 ? (
    <Button variant="tinted" size="sm" icon={<CheckIcon size={16} />} disabled={busy} onClick={() => approveRows.mutate(ready)}
            title={`Approve the ${ready.length} categorised rows`}>
      Approve all ({ready.length})
    </Button>
  ) : null
  const nothing = entries.length === 0 && held.length === 0 && alerts.length === 0

  return (
    <div>
      <PageHeader title="Review"
                  subtitle={entries.length === 0 ? 'Nothing waits for you.' : `${plural(entries.length, 'row waits', 'rows wait')} for you.`}
                  actions={<>
                    {onRules ? <Button variant="ghost" icon={<RulesIcon size={18} />} onClick={onRules}>Rules</Button> : null}
                    <Button icon={<RefreshIcon size={18} />} disabled={busy} onClick={() => rerun.mutate(null, {
                      onSuccess: (n) => notify(n === 0 ? 'The rules changed no row.' : `The rules changed ${plural(n, 'row')}.`, 'success'),
                    })}>{rerun.isPending ? 'Applying rules…' : 'Apply rules'}</Button>
                  </>} />

      <div className="space-y-4">
        <OfflineNote prefix={reviewKeys.list(budgetId)} />
        <RulesHealthLine budgetId={budgetId} />
        {alerts.map((a) => {
          const { title, body } = splitAlert(a.detail)
          const kind = alertKind(a.detail)
          return (
            <Banner key={a.ref_id} tone="caution" action={<Button variant="ghost" size="sm" onClick={() => dismiss.mutate(a.ref_id!)}>Dismiss</Button>}>
              {title ? <p className="font-semibold">{title}</p> : null}
              <p className={title ? 'mt-0.5 text-footnote text-ink-2' : ''}>{body}</p>
              {onConnections && kind && CONNECTION_ALERTS.has(kind) ? (
                <button type="button" onClick={onConnections}
                        className="-mb-2.5 -ml-1 inline-flex min-h-11 items-center gap-0.5 rounded-control px-1 text-footnote font-semibold text-accent-ink hover:underline">
                  Open Bank connections<ChevronRight size={16} />
                </button>
              ) : null}
            </Banner>
          )
        })}
        {nothing ? (
          <Card><EmptyState icon={<CheckIcon size={26} />} title="All caught up">Nothing to review. New rows from the bank or a
            statement land here.</EmptyState></Card>
        ) : null}
        {layout === 'desktop' && ordered.length > 0 ? (
          <TwoPane sections={sections} ordered={ordered} rowProps={rowProps} approveAll={approveAll} busy={busy}
                   onApprove={(e) => approveRows.mutate([e.txnId])} />
        ) : sections.map((sec) => (
          <section key={sec.key} aria-label={sec.title}>
            <SectionLabel trailing={sec.key === 'approve' ? approveAll : <span>{sec.entries.length}</span>}>
              <span className="flex min-w-0 items-center gap-1.5">{SECTION_ICONS[sec.key]}<span className="truncate">{sec.title}</span></span>
            </SectionLabel>
            <ul className="divide-y divide-line overflow-hidden rounded-card bg-surface shadow-card">
              {sec.entries.map((e) => <ReviewRow key={e.key} {...rowProps(e)} />)}
            </ul>
          </section>
        ))}
        {held.length > 0 ? (
          <section aria-label="Held bank rows">
            <SectionLabel trailing={<span>{held.length}</span>}>
              <span className="inline-flex items-center gap-1.5"><ClockIcon size={15} />Held bank rows</span>
            </SectionLabel>
            <Card className="px-4 py-3">
              <p className="mb-1 text-footnote text-ink-2">Not in the register. A row dated after today imports from a later statement;
                for a row from before the account was opened, say whether the budget already has it.</p>
              <ul className="divide-y divide-line">
                {held.map((h) => (
                  <li key={h.ref_id} className="py-2" aria-label={`Held: ${h.bank_payee_raw ?? 'bank row'}`}>
                    <p className="flex justify-between gap-2 text-body"><span className="truncate">{h.bank_payee_raw ?? '—'}</span>
                      {h.amount !== null ? <Money cents={h.amount} kind="flow" /> : null}</p>
                    <p className="text-footnote text-ink-2">{h.date ? dayLabel(h.date) : ''} · {h.account_name ?? ''} · {HELD[h.detail ?? ''] ?? h.detail}</p>
                    {h.detail === 'before_opening' && h.ref_id ? (
                      <div className="mt-2 flex flex-wrap gap-2">
                        <Button size="sm" disabled={busy} onClick={() => onHeld(h.ref_id!, false)}>Already in the budget</Button>
                        <Button variant="ghost" size="sm" disabled={busy} onClick={() => onHeld(h.ref_id!, true)}>Import as new</Button>
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            </Card>
          </section>
        ) : null}
      </div>

      {renaming ? (
        <RenameSheet budgetId={budgetId} entry={renaming} categories={categories.data ?? []} groups={groups.data ?? []}
                     onClose={() => setRenaming(null)} />
      ) : null}
      {splitting ? <ReviewSplitSheet budgetId={budgetId} target={splitting.target} today={splitting.today} categories={categories.data ?? []}
                                     groups={groups.data ?? []} onClose={() => setSplitting(null)} /> : null}
      {pairing ? (
        <PartnerSheet budgetId={budgetId} entry={pairing} busy={busy} onClose={() => setPairing(null)}
                      onNotTransfer={() => notTransfer.mutate(pairing.txnId, { onSuccess: () => setPairing(null) })} />
      ) : null}
    </div>
  )
}

/** The row the split sheet opens for a card: a split's own row (its card's or a line's), else a
 *  plain on-budget row from its review item; none for transfers, off-budget rows and a line whose
 *  split was not read. */
function splitTargetOf(e: Entry): SplitTarget | null {
  if (e.split) return e.split
  const it = e.item
  if (it.line_id || it.on_budget !== true || it.transfer_id !== null || !it.date || it.amount === null || !it.account_id) return null
  return { id: e.txnId, date: it.date, amount: it.amount, account_id: it.account_id, category_id: it.category_id, is_split: false }
}

/** The register's split sheet over the review list, with the budget's accounts for transfer lines. */
function ReviewSplitSheet({ budgetId, target, today, categories, groups, onClose }: {
  budgetId: string; target: SplitTarget; today: IsoDate; categories: Category[]; groups: CategoryGroup[]; onClose: () => void
}) {
  const accounts = useAccounts(budgetId)
  if (!accounts.data) {
    return <Sheet title="Split" onClose={onClose}>{accounts.error ? <ErrorText error={messageOf(accounts.error)} /> : <Loading rows={4} />}</Sheet>
  }
  const currency = target.account_currency ?? accounts.data.find((a) => a.account_id === target.account_id)?.currency
  return (
    <SplitEditor budgetId={budgetId} row={{ ...target, account_currency: currency }} accounts={accounts.data} categories={categories}
                 groups={groups} today={today} onClose={onClose} />
  )
}

const SECTION_ICONS: Record<SectionKey, ReactNode> = {
  look: <AlertIcon size={15} />, stale: <ClockIcon size={15} />, uncategorised: <SparkIcon size={15} />, approve: <CheckIcon size={15} />,
}

type RowProps = Parameters<typeof ReviewRow>[0]

/** Desktop: the list on the left, the selected row and its actions on the right. */
function TwoPane({ sections, ordered, rowProps, approveAll, busy, onApprove }: {
  sections: (typeof SECTIONS[number] & { entries: Entry[] })[]
  ordered: Entry[]
  rowProps: (e: Entry) => RowProps
  approveAll: ReactNode
  busy: boolean
  onApprove: (e: Entry) => void
}) {
  const [selected, setSelected] = useState<string | null>(null)
  const last = useRef(0)
  const focusNext = useRef(false)
  const list = useRef<HTMLDivElement>(null)
  // after an action the row leaves the list: the one now in its place is selected
  let index = ordered.findIndex((e) => e.key === selected)
  if (index < 0) index = Math.min(last.current, ordered.length - 1)
  last.current = index
  const current = ordered[index]!
  useEffect(() => {
    if (!focusNext.current) return
    focusNext.current = false
    list.current?.querySelector<HTMLButtonElement>(`[data-entry="${current.key}"]`)?.focus()
  }, [current.key])
  const go = (i: number) => {
    const e = ordered[Math.max(0, Math.min(ordered.length - 1, i))]
    if (!e) return
    focusNext.current = true
    setSelected(e.key)
  }
  const approvable = (e: Entry) => e.kinds.has('unapproved') && !e.details.includes('possible_duplicate')
    && !e.details.includes('possible_match')
  const onKey = (ev: KeyboardEvent<HTMLButtonElement>) => {
    switch (ev.key) {
      case 'ArrowDown': case 'j': ev.preventDefault(); go(index + 1); break
      case 'ArrowUp': case 'k': ev.preventDefault(); go(index - 1); break
      case 'a': case 'A':
        if (!busy && approvable(current)) { ev.preventDefault(); onApprove(current) }
        break
    }
  }
  const it = current.item
  return (
    <div className="grid grid-cols-[minmax(0,5fr)_minmax(0,7fr)] items-start gap-6">
      <div ref={list} className="space-y-4" aria-label="Rows to review" role="group" aria-describedby="review-keys">
        {sections.map((sec) => (
          <section key={sec.key} aria-label={sec.title}>
            <SectionLabel trailing={sec.key === 'approve' ? approveAll : <span>{sec.entries.length}</span>}>
              <span className="flex min-w-0 items-center gap-1.5">{SECTION_ICONS[sec.key]}<span className="truncate">{sec.title}</span></span>
            </SectionLabel>
            <div className="divide-y divide-line overflow-hidden rounded-card bg-surface shadow-card">
              {sec.entries.map((e) => {
                const on = e.key === current.key
                const name = e.item.payee_name ?? e.item.bank_payee_raw ?? '—'
                return (
                  <button key={e.key} type="button" data-entry={e.key} aria-pressed={on} tabIndex={on ? 0 : -1}
                          onClick={() => setSelected(e.key)} onKeyDown={onKey}
                          className={`flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors ${on ? 'bg-accent-soft' : 'hover:bg-sunken'}`}>
                    <span className="min-w-0 flex-1">
                      <span className={`block truncate text-body font-medium ${on ? 'text-accent-ink' : ''}`}>{name}</span>
                      <span className="block truncate text-footnote text-ink-2">
                        {e.item.date ? dayLabel(e.item.date) : ''} · {e.item.account_name}{e.split && !e.item.line_id
                          ? ` · Split (${e.split.lines?.length ?? 0})` : e.item.category_name ? ` · ${e.item.category_name}` : ''}
                      </span>
                    </span>
                    {e.item.amount_budget !== null ? <Money cents={e.item.amount_budget} kind="flow" className="shrink-0 text-body" /> : null}
                  </button>
                )
              })}
            </div>
          </section>
        ))}
        <p id="review-keys" className="px-1 text-caption text-ink-2">↑ ↓ move through the list; A approves the selected row.</p>
      </div>
      <aside aria-label="Selected row" className="sticky top-8">
        <div className="rounded-card bg-surface shadow-card">
          <div className="border-b border-line px-5 pt-5 pb-4">
            <p className="text-footnote font-medium text-ink-2">{it.date ? dayLabel(it.date) : ''} · {it.account_name}</p>
            <div className="mt-0.5 flex items-baseline justify-between gap-3">
              <h2 className="truncate font-display text-title font-bold tracking-tight">{it.payee_name ?? it.bank_payee_raw ?? '—'}</h2>
              {it.amount_budget !== null ? <Money cents={it.amount_budget} kind="flow" className="font-display text-title font-bold" /> : null}
            </div>
          </div>
          <ul><ReviewRow key={current.key} {...rowProps(current)} wide /></ul>
        </div>
      </aside>
    </div>
  )
}

/** How the rules did this month, what waits for a person, and the payees no rule or default categorises. */
function RulesHealthLine({ budgetId }: { budgetId: string }) {
  const db = useDb()
  const health = useQuery({ queryKey: rulesKeys.health(budgetId), queryFn: () => fetchRulesHealth(db, budgetId) })
  const h = health.data
  if (health.isPending) return <Skeleton className="h-12 w-full rounded-card" />
  if (!h) return null
  const payees = h.payees_without_default
  return (
    <Card className="flex items-start gap-3 px-4 py-3">
      <span className="grid size-9 shrink-0 place-items-center rounded-full bg-accent-soft text-accent-ink"><SparkIcon size={18} /></span>
      <div className="min-w-0 space-y-0.5 self-center text-body">
      <h2 className="sr-only">Rules this month</h2>
      <p>
        <span className="font-semibold">{monthLabel(monthOf(h.month))}:</span>{' '}
        {plural(h.auto_approved, 'row')} approved by rules, {h.imported} imported · {h.needs_human === 0
          ? 'nothing needs you'
          : `${plural(h.needs_human, 'row needs', 'rows need')} you`}
      </p>
      {payees.length > 0 ? (
        <p className="text-footnote text-ink-2">
          No category learned yet: {payees.map((p) => `${p.name} (${p.rows})`).join(', ')}. Approving their rows teaches one;
          a rule can set it.
        </p>
      ) : null}
      </div>
    </Card>
  )
}

function ReviewRow({ entry, categories, groups, busy, onApprove, onCategory, onRename, onPair, onRemove, onSettle, onMatch,
  onNotTransfer, onUndoTransfer, onSplit, wide = false }: {
  entry: Entry
  categories: Category[]
  groups: CategoryGroup[]
  busy: boolean
  onApprove: () => void
  onCategory: (id: string | null) => void
  onRename: () => void
  onPair: () => void
  onRemove: () => void
  onSettle: (same: boolean) => void
  /** answers "Same payment?" for a bank row that may be one the person entered */
  onMatch: (same: boolean) => void
  onNotTransfer: () => void
  /** ends a transfer side's transfer (undo_transfer) */
  onUndoTransfer: () => void
  /** opens the split sheet for the row (a split's own, from its card or a line's) */
  onSplit?: () => void
  /** the desktop's detail pane: the name and amount are in its heading */
  wide?: boolean
}) {
  const it = entry.item
  const name = it.payee_name ?? it.bank_payee_raw ?? '—'
  // a split's card: its categories are on its lines
  const splitCard = entry.split !== undefined && !it.line_id
  const possibleMatch = entry.details.includes('possible_match')
  // "Same payment?" comes first: the person's row keeps its own category, so the card asks only that
  const canCategorise = it.on_budget === true && it.transfer_id === null && !splitCard && !possibleMatch
  const ambiguous = entry.details.includes('transfer_ambiguous')
  const flagged = entry.kinds.has('needs_review')
  const duplicate = entry.details.includes('possible_duplicate')
  const transferSide = it.transfer_id !== null && !it.line_id
  // a pending row (before migration 20261026120000, a stale one) can be removed; not a split or a transfer side
  const removable = (it.pending ?? entry.kinds.has('pending_stale')) && !it.line_id && !splitCard && it.transfer_id === null
  // "Undo transfer" and "Remove" ask for a second tap
  const [confirmUndo, setConfirmUndo] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState(false)
  return (
    <li className={`space-y-3 ${wide ? 'px-5 py-4' : 'px-4 py-3.5'}`} aria-label={`${name} on ${it.date}`}>
      <div>
        {!wide ? (
          <p className="flex items-baseline justify-between gap-3">
            <span className="truncate text-body font-semibold">{name}</span>
            {it.amount_budget !== null ? <Money cents={it.amount_budget} kind="flow" className="shrink-0 text-body font-semibold" /> : null}
          </p>
        ) : null}
        {wide ? (
          it.bank_payee_raw && it.bank_payee_raw !== it.payee_name
            ? <p className="truncate text-footnote text-ink-2">The bank says: <span className="font-medium text-ink">{it.bank_payee_raw}</span></p> : null
        ) : (
          <p className="truncate text-footnote text-ink-2">
            {it.date ? dayLabel(it.date) : ''} · {it.account_name}
            {it.bank_payee_raw && it.bank_payee_raw !== it.payee_name ? ` · bank: ${it.bank_payee_raw}` : ''}
          </p>
        )}
        {transferSide ? (
          <p className="mt-0.5 flex items-center gap-1.5 text-footnote text-ink-2">
            <TransferIcon size={14} className="shrink-0" />A transfer between your accounts
          </p>
        ) : null}
        {it.pending && !entry.kinds.has('pending_stale') ? (
          <p className="mt-0.5 flex items-center gap-1.5 text-footnote text-ink-2">
            <ClockIcon size={14} className="shrink-0" />Pending at the bank
          </p>
        ) : null}
        {it.line_id ? (
          <p className="mt-0.5 flex items-center gap-1.5 text-footnote text-ink-2">
            <SplitIcon size={14} className="shrink-0" />
            {entry.split ? <>One line of a split of <Money cents={Math.abs(entry.split.amount)} currency={entry.split.account_currency} /></> : 'One line of a split'}
          </p>
        ) : null}
        {entry.details.length > 0 ? (
          <div className="mt-2 space-y-1">
            {entry.details.map((d) => (
              <p key={d} className="flex items-start gap-1.5 text-footnote text-caution">
                <AlertIcon size={15} className="mt-px shrink-0" /><span>{detailText(d)}</span>
              </p>
            ))}
          </div>
        ) : null}
      </div>
      {splitCard ? (
        <div className="rounded-control bg-sunken px-3 py-2.5 text-footnote" data-testid={`split-${entry.txnId}`}>
          <div className="flex items-center justify-between gap-3">
            <span className="flex items-center gap-1.5 font-semibold"><SplitIcon size={16} className="shrink-0 text-ink-2" />
              Split into {entry.split!.lines?.length ?? 0} lines</span>
            {onSplit ? <Button size="sm" variant="tinted" onClick={onSplit}>Edit split</Button> : null}
          </div>
          <ul className="mt-1.5 space-y-0.5">
            {(entry.split!.lines ?? []).map((l) => (
              <li key={l.id} className="flex justify-between gap-3">
                <span className={`min-w-0 truncate ${l.category_id || l.transfer_id ? '' : 'text-caution'}`}>
                  {l.category_name ?? (l.transfer_id ? `${l.amount < 0 ? 'To' : 'From'} ${l.transfer_account_name ?? 'another account'}` : 'Uncategorised')}
                </span>
                <Money cents={l.amount} currency={entry.split!.account_currency} kind="flow" className="shrink-0" />
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {possibleMatch ? <MatchCompare entry={entry} match={it.match ?? null} /> : null}
      {canCategorise ? (
        <div>
          <div className="flex items-center gap-2">
            <CategoryPicker categories={categories} groups={groups} value={it.category_id} onChange={onCategory}
                            label={`Category for ${name}`} className="min-w-0 flex-1"
                            onSplit={onSplit && !it.line_id ? onSplit : undefined} />
            {onSplit ? (
              <Button size="md" className="shrink-0" icon={<SplitIcon size={17} />} onClick={onSplit}
                      aria-label={it.line_id ? `Edit the split of ${name}` : `Split ${name}`}>
                {it.line_id ? 'Edit split' : 'Split'}
              </Button>
            ) : null}
          </div>
          {it.rule && it.category_id ? (
            <p className="mt-1.5 flex items-center gap-1.5 text-caption text-ink-2"><SparkIcon size={13} className="text-accent-ink" />Suggested: {it.rule}</p>
          ) : null}
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {!possibleMatch && (entry.kinds.has('unapproved') || (flagged && !duplicate)) ? (
          <Button variant="primary" size="sm" icon={<CheckIcon size={16} />} disabled={busy} onClick={onApprove}>Approve</Button>
        ) : null}
        {duplicate ? (
          <>
            <Button size="sm" disabled={busy} onClick={() => onSettle(true)}>Same payment</Button>
            <Button size="sm" disabled={busy} onClick={() => onSettle(false)}>Separate payment</Button>
          </>
        ) : null}
        {possibleMatch ? (
          <>
            <Button variant="primary" size="sm" icon={<LinkIcon size={16} />} disabled={busy || !it.match} onClick={() => onMatch(true)}>
              Same payment
            </Button>
            <Button size="sm" disabled={busy} onClick={() => onMatch(false)}>Separate payment</Button>
          </>
        ) : null}
        {!it.line_id && !possibleMatch ? <Button size="sm" onClick={onRename}>Rename</Button> : null}
        {ambiguous ? (
          <>
            <Button size="sm" variant="tinted" icon={<TransferIcon size={16} />} onClick={onPair}>Pick the transfer partner</Button>
            <Button size="sm" disabled={busy} onClick={onNotTransfer}>Not a transfer</Button>
          </>
        ) : !it.line_id && !splitCard && !possibleMatch && it.transfer_id === null && (entry.kinds.has('unapproved') || entry.kinds.has('uncategorised')) ? (
          <Button variant="ghost" size="sm" icon={<TransferIcon size={16} />} onClick={onPair}>Link a transfer</Button>
        ) : null}
        {transferSide ? (
          <Button size="sm" icon={<TransferIcon size={16} />} disabled={busy}
                  onClick={() => (confirmUndo ? onUndoTransfer() : setConfirmUndo(true))}>
            {confirmUndo ? 'Tap again to undo' : 'Undo transfer'}
          </Button>
        ) : null}
        {removable ? (
          <Button variant="danger" size="sm" disabled={busy} onClick={() => (confirmRemove ? onRemove() : setConfirmRemove(true))}>
            {confirmRemove ? 'Tap again to remove' : 'Remove'}
          </Button>
        ) : null}
      </div>
      {removable && confirmRemove ? (
        <p className="-mt-1 text-caption text-ink-2">It leaves the register. If the bank books it later, it comes back as a new row.</p>
      ) : null}
      {transferSide && confirmUndo ? (
        <p className="-mt-1 text-caption text-ink-2">
          {it.on_budget ? 'The row stays and needs a category. ' : 'The row stays. '}Its other side goes too, unless the bank sent it.
        </p>
      ) : null}
    </li>
  )
}

/** "Same payment?": the row the person entered beside the bank's, with the difference, so the two
 *  can be compared at a glance (the bank's own text is in the card's heading). */
function MatchCompare({ entry, match }: { entry: Entry; match: MatchedEntry | null }) {
  const it = entry.item
  if (!match) {
    return <p className="rounded-control bg-sunken px-3 py-2.5 text-footnote text-ink-2">The row you entered is gone, reconciled or already met another payment: keep this one as a separate payment.</p>
  }
  const diff = it.amount === null ? 0 : Math.abs(it.amount) - Math.abs(match.amount)
  const label = 'text-caption font-medium uppercase tracking-wide text-ink-2'
  return (
    <div className="rounded-control bg-sunken px-3 py-2.5" data-testid={`match-${entry.txnId}`}>
      <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-start gap-x-3">
        <div className="min-w-0">
          <p className={label}>You entered</p>
          <Money cents={match.amount} kind="flow" className="block text-body font-semibold" />
          <p className="text-footnote text-ink-2">{dayLabel(match.date)}</p>
        </div>
        <LinkIcon size={16} className="mt-5 text-ink-2" aria-hidden />
        <div className="min-w-0">
          <p className={label}>The bank sent</p>
          {it.amount !== null ? <Money cents={it.amount} kind="flow" className="block text-body font-semibold" /> : null}
          <p className="text-footnote text-ink-2">{it.date ? dayLabel(it.date) : ''}</p>
        </div>
      </div>
      <p className="mt-1.5 border-t border-line pt-1.5 text-footnote text-ink-2">
        {[match.payee_name, match.category_name, match.memo].filter(Boolean).join(' · ')}
        {diff !== 0 ? <> · the bank&rsquo;s is <Money cents={Math.abs(diff)} /> {diff > 0 ? 'more' : 'less'}</> : null}
      </p>
    </div>
  )
}

function RenameSheet({ budgetId, entry, categories, groups, onClose }: {
  budgetId: string; entry: Entry; categories: Category[]; groups: CategoryGroup[]; onClose: () => void
}) {
  const it = entry.item
  const raw = it.bank_payee_raw
  const canCategorise = it.on_budget === true && it.transfer_id === null
  const [name, setName] = useState(it.payee_name ?? '')
  const [rule, setRule] = useState<RuleChoice>({
    always: raw !== null, categoryId: canCategorise ? it.category_id : null, autoApprove: false,
  })
  const [error, setError] = useState<string | null>(null)
  const { notify } = useNotice()
  const save = useBudgetWrite(budgetId, (d, r: RenameInput) => renamePayee(d, r))
  function submit() {
    if (!name.trim()) return setError('Give the payee a name.')
    const always = rule.always && raw !== null
    save.mutate({
      budgetId, txnId: entry.txnId, name: name.trim(), alwaysFor: always ? raw : null,
      categoryId: always && canCategorise ? rule.categoryId : null, autoApprove: always && canCategorise && rule.autoApprove,
    }, {
      onSuccess: (changed) => {
        if (changed !== null) {
          notify(changed === 0 ? 'Rule saved; it applies to later imports.' : `Rule saved; it changed ${plural(changed, 'waiting row')}.`, 'success')
        }
        onClose()
      },
    })
  }
  return (
    <Sheet title="Rename payee" onClose={onClose}>
      <div className="space-y-4">
        {raw ? <p className="rounded-control bg-sunken px-3 py-2 text-footnote text-ink-2">The bank says: <span className="font-medium text-ink">{raw}</span></p> : null}
        <Field label="Payee"><input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} aria-label="Payee name" /></Field>
        {raw ? (
          <RuleOptions raw={raw} value={rule} onChange={setRule} categories={categories} groups={groups}
                       canCategorise={canCategorise} />
        ) : null}
        <ErrorText error={error} />
        <Button variant="primary" size="lg" className="w-full" disabled={save.isPending} onClick={submit}>Save</Button>
      </div>
    </Sheet>
  )
}

function PartnerSheet({ budgetId, entry, busy, onClose, onNotTransfer }: {
  budgetId: string; entry: Entry; busy: boolean; onClose: () => void; onNotTransfer: () => void
}) {
  const db = useDb()
  const it = entry.item
  const ambiguous = entry.details.includes('transfer_ambiguous')
  const same = useQuery({
    queryKey: reviewKeys.candidates(budgetId, entry.txnId), queryFn: () => fetchCandidates(db, entry.txnId),
  })
  const other = useQuery({
    queryKey: reviewKeys.fxCandidates(budgetId, entry.txnId), queryFn: () => fetchFxCandidates(db, entry.txnId),
  })
  const link = useBudgetWrite(budgetId, (d, partner: string) => linkTransfer(d, entry.txnId, partner))
  const error = same.error ?? other.error
  const pick = (c: Candidate) => link.mutate(c.id, { onSuccess: onClose })
  return (
    <Sheet title="Pick the transfer partner" onClose={onClose}>
      <p className="mb-4 rounded-card bg-sunken px-4 py-3 text-body">
        {it.amount_budget !== null ? <Money cents={it.amount_budget} tone className="font-semibold" /> : null} in {it.account_name}
        {it.date ? ` on ${dayLabel(it.date)}` : ''} · {it.payee_name ?? it.bank_payee_raw ?? '—'}
      </p>
      {same.isPending || other.isPending ? <Loading rows={2} /> : error ? <ErrorText error={messageOf(error)} /> : (
        (same.data ?? []).length + (other.data ?? []).length === 0 ? <p className="text-body text-ink-2">No other row matches any more.</p> : (
          <div className="space-y-4">
            {(same.data ?? []).length > 0 ? (
              <div>
                <p className="mb-2 text-footnote text-ink-2">The other side, in another account: same amount, the opposite way, within three days.</p>
                <ul className="space-y-2">
                  {same.data!.map((c) => (
                    <li key={c.id}><CandidateButton c={c} disabled={link.isPending || busy} onPick={() => pick(c)} /></li>
                  ))}
                </ul>
              </div>
            ) : null}
            {(other.data ?? []).length > 0 ? (
              <div>
                <h3 className="text-body font-semibold">In another currency</h3>
                <p className="mb-2 text-footnote text-ink-2">The opposite way within three days, closest in euro first. Linked, both sides
                  take their euro value from the EUR side.</p>
                <ul className="space-y-2">
                  {other.data!.map((c) => (
                    <li key={c.id}>
                      <CandidateButton c={c} disabled={link.isPending || busy} onPick={() => pick(c)}
                                       amount={<Money cents={c.amount} currency={c.currency} tone className="shrink-0" />} />
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        )
      )}
      {ambiguous ? (
        <>
          <Button className="mt-4 w-full" disabled={busy || link.isPending} onClick={onNotTransfer}>Not a transfer</Button>
          <p className="mt-1 text-caption text-ink-2">It stays on the list to categorise and approve.</p>
        </>
      ) : null}
    </Sheet>
  )
}

/** One possible other side on two lines: its account and amount, then its date, payee and the
 *  bank's text (one wrapping span, since the button itself lays its children out in a row). */
function CandidateButton({ c, disabled, onPick, amount }: {
  c: Candidate; disabled: boolean; onPick: () => void; amount?: ReactNode
}) {
  const payee = c.payee_name ?? c.bank_payee_raw ?? '—'
  return (
    <Button className="w-full py-2.5 text-left hover:border-accent" disabled={disabled} onClick={onPick}>
      <span className="block w-full min-w-0">
        <span className="flex items-center justify-between gap-2">
          <span className="truncate font-medium">{c.account_name}</span>
          {amount ?? <Money cents={c.amount_budget} tone className="shrink-0" />}
        </span>
        <span className="block truncate text-caption font-normal text-ink-2">
          {dayLabel(c.bank_date ?? c.date)} · {payee}
          {c.bank_payee_raw && c.bank_payee_raw !== payee ? ` · bank: ${c.bank_payee_raw}` : ''}
        </span>
      </span>
    </Button>
  )
}
