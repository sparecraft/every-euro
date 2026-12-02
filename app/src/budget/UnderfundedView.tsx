// Underfunded: the month's categories whose target asks for more than is assigned (budget-rules.md
// §13, from category_months(); a snoozed target asks for nothing and is listed apart, to unsnooze).
//   a row       tap it for the category's detail (a sheet; from 1280 px the right-hand panel, as
//               on the budget screen) with Move money, Edit target and
//               Snooze; "Snooze" on the row snoozes it for the month without opening it
//   "+ €X"      assigns the missing amount when Ready to Assign holds it (assign() with the
//               version read, so a change on the other phone is refused with EE409 and the month
//               reloads); when it holds less it never over-assigns silently: it opens "Cover €X
//               from…" (CoverSheet), where the person picks Ready to Assign, a category with money,
//               or, on purpose, an over-assignment
//   Assign all  with enough Ready to Assign, each in turn, stopping at the first refusal (the
//               notice then says how many were assigned, with an Undo for those); otherwise it
//               is off and the banner says why
// Every assign and move leaves a notice with an Undo (useBudget).
import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import { assign } from '../api/budget'
import { useDb, type Db } from '../api/db'
import { CheckIcon, PlusIcon, SnoozeIcon } from '../components/icons'
import { Button, Card, EmptyState, LoadError, Loading, Money, PageHeader, Sheet, useNotice } from '../components/ui'
import { inMonth, monthLabel, monthOf, todayDublin, type Month } from '../lib/dates'
import { isConflict, isNetworkError, messageOf } from '../lib/errors'
import { PANE_QUERY, useBreakpoint, useMatches } from '../lib/media'
import { formatCents } from '../lib/money'
import { CategoryDetail } from './CategoryDetail'
import { CategoryManager, type ManageFocus } from './CategoryManager'
import { CategoryName } from './CategoryRows'
import { CoverSheet } from './CoverSheet'
import { assignsDirectly, buildBudgetView, plainName, type CategoryLine } from './model'
import { MoveMoneySheet } from './MoveMoney'
import { TargetLine } from './TargetLine'
import { TargetSheet } from './TargetSheet'
import {
  useAssign, useBudgetMonth, useInvalidateBudget, useOfferUndo, useSnooze, useSnoozeSupport,
} from './useBudget'

/** One category Assign all gave its missing amount: what it asked, and the version assign() returned. */
interface Funded {
  line: CategoryLine
  amount: number
  version: number
}

/** Assign all stopped by a refusal after it had assigned some of the categories. */
class StoppedError extends Error {
  readonly done: Funded[]
  readonly of: number
  readonly refused: unknown
  constructor(done: Funded[], of: number, refused: unknown) {
    super('Assign all stopped partway.')
    this.done = done
    this.of = of
    this.refused = refused
  }
}

/** "€240.00 to 2 categories", or to the one category by name. */
function fundedWhat(done: Funded[]): string {
  const total = done.reduce((s, d) => s + (d.line.target?.underfunded ?? 0), 0)
  return `${formatCents(total)} to ${done.length === 1 ? plainName(done[0]!.line.name) : `${done.length} categories`}`
}

/**
 * Puts back what Assign all gave, newest first: all or nothing, as a move is. If the other phone
 * changed one of them since, the ones already put back get what Assign all gave them again, so
 * the notice's "not undone" holds.
 */
function unfund(done: Funded[], month: Month) {
  return async (d: Db) => {
    const undone: { x: Funded; version: number }[] = []
    try {
      for (const x of [...done].reverse()) {
        undone.push({ x, version: await assign(d, { categoryId: x.line.id, month, amount: x.line.assigned, version: x.version }) })
      }
    } catch (e) {
      for (const u of undone.reverse()) {
        await assign(d, { categoryId: u.x.line.id, month, amount: u.x.amount, version: u.version }).catch(() => undefined)
      }
      throw e
    }
  }
}

/** What the notice says when Assign all stopped partway: how many it assigned, and why it stopped. */
function stoppedWords(done: { amount: number }[], of: number, total: number, refused: unknown): string {
  const assigned = `Assigned ${formatCents(total)} to ${done.length} of ${of} categories`
  if (isConflict(refused)) return `${assigned}, then one changed on the other phone; the rest were not assigned. The month is reloaded.`
  if (isNetworkError(refused)) return `${assigned}, then the connection dropped; the rest were not assigned.`
  return `${assigned}; the rest were not assigned. ${messageOf(refused)}`
}

type Panel =
  | { kind: 'detail'; id: string }
  | { kind: 'cover'; id: string }
  | { kind: 'target'; id: string }
  | { kind: 'move'; to: string; amount?: number }
  | { kind: 'manage'; focus: ManageFocus }

export function UnderfundedView({ budgetId, month, currentMonth = monthOf(todayDublin()), onBack }: {
  budgetId: string
  month: Month
  /** snoozing is offered for this month and later ones */
  currentMonth?: Month
  onBack?: () => void
}) {
  const db = useDb()
  const data = useBudgetMonth(budgetId, month)
  const one = useAssign(budgetId)
  const invalidate = useInvalidateBudget(budgetId)
  const offerUndo = useOfferUndo(budgetId)
  const snoozeSupported = useSnoozeSupport(budgetId)
  const snooze = useSnooze(budgetId)
  const { notify } = useNotice()
  const layout = useBreakpoint()
  // the detail beside the list where both fit (as on the budget screen); narrower, a side sheet
  const roomy = useMatches(PANE_QUERY)
  const pane = layout === 'desktop' && roomy
  const [panel, setPanel] = useState<Panel | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const view = buildBudgetView(data.groups, data.categories, data.categoryMonths, data.assignments, data.targets)
  const lines = view.underfunded
  const rta = data.summary?.rta ?? null
  const enough = assignsDirectly(rta, view.underfundedTotal)
  const canSnooze = snoozeSupported && month >= currentMonth
  // "this month" or "in January": a future month's refill targets ask for their whole amount (rules §13)
  const when = inMonth(month, currentMonth)

  const all = useMutation({
    mutationFn: async (list: CategoryLine[]) => {
      const done: Funded[] = []
      for (const line of list) {
        const amount = line.assigned + (line.target?.underfunded ?? 0)
        let version: number
        try {
          version = await assign(db, { categoryId: line.id, month, amount, version: line.version })
        } catch (e) {
          throw done.length > 0 ? new StoppedError(done, list.length, e) : e
        }
        done.push({ line, amount, version })
      }
      return done
    },
    onSettled: () => invalidate(),
    onSuccess: (done) => {
      const what = fundedWhat(done)
      offerUndo({ text: `Assigned ${what}.`, undo: what }, unfund(done, month))
    },
    onError: (e) => {
      if (e instanceof StoppedError) {
        // the ones already assigned stay assigned; their Undo puts them back, all or nothing
        const total = e.done.reduce((s, d) => s + (d.line.target?.underfunded ?? 0), 0)
        offerUndo({ text: stoppedWords(e.done, e.of, total, e.refused), undo: fundedWhat(e.done) }, unfund(e.done, month), 'error')
        return
      }
      notify(isConflict(e)
        ? 'A category changed on the other phone a moment ago. The month is reloaded; nothing was assigned.'
        : messageOf(e), 'error')
    },
  })
  const busy = one.isPending || all.isPending || data.fetching

  const fund = (l: CategoryLine) => {
    const missing = l.target?.underfunded ?? 0
    if (assignsDirectly(rta, missing)) {
      one.mutate({ categoryId: l.id, month, amount: l.assigned + missing, version: l.version, name: l.name, before: l.assigned })
    } else {
      setPanel({ kind: 'cover', id: l.id })
    }
  }
  const open = (l: CategoryLine) => (pane ? setSelected(l.id) : setPanel({ kind: 'detail', id: l.id }))
  const lineOf = (id: string | null | undefined) => view.all.find((l) => l.id === id)
  const targetOf = (id: string) => data.targets.find((t) => t.category_id === id) ?? null
  const close = () => setPanel(null)
  const detailOf = (line: CategoryLine, inSheet: boolean) => (
    <CategoryDetail budgetId={budgetId} month={month} currentMonth={currentMonth} line={line} target={targetOf(line.id)}
                    showTitle={!inSheet}
                    onMove={() => setPanel({ kind: 'move', to: line.id, amount: line.target?.underfunded || undefined })}
                    onTarget={() => setPanel({ kind: 'target', id: line.id })}
                    onEdit={() => setPanel({ kind: 'manage', focus: { kind: 'category', id: line.id } })} />
  )
  const selectedLine = lineOf(selected)
  const detailLine = panel?.kind === 'detail' ? lineOf(panel.id) : undefined
  const coverLine = panel?.kind === 'cover' ? lineOf(panel.id) : undefined
  const targetLine = panel?.kind === 'target' ? lineOf(panel.id) : undefined

  const list = (
    <div className="min-w-0 flex-1 space-y-4">
      {lines.length === 0 ? (
        <Card>
          <EmptyState icon={<CheckIcon size={26} />} title={`Every target is funded ${when}.`}
                      action={onBack ? <Button variant="tinted" onClick={onBack}>Back to the budget</Button> : undefined} />
        </Card>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-card bg-caution-soft px-4 py-3" data-testid="underfunded-banner">
            <div className="min-w-0 flex-1 text-body text-ink">
              <p>
                <span className="font-semibold">{lines.length === 1 ? 'One category wants' : `${lines.length} categories want`}</span>{' '}
                <Money cents={view.underfundedTotal} className="font-semibold" /> more {when}.
              </p>
              {enough ? null : (
                <p className="mt-0.5 text-footnote text-ink-2">
                  Ready to Assign holds only <Money cents={rta ?? 0} className="font-semibold text-ink" />, so there is no Assign all.
                  Tap <span className="font-semibold text-ink">+</span> on a row to choose where its money comes from.
                </p>
              )}
            </div>
            {enough ? (
              <Button variant="primary" disabled={busy} onClick={() => all.mutate(lines)}>
                Assign all: {formatCents(view.underfundedTotal)}
              </Button>
            ) : null}
          </div>
          <ul className="divide-y divide-line overflow-hidden rounded-card bg-surface shadow-card">
            {lines.map((l) => {
              const missing = l.target?.underfunded ?? 0
              const direct = assignsDirectly(rta, missing)
              const on = pane && selected === l.id
              return (
                // the whole row opens the category; its name is the button a keyboard or screen reader uses
                <li key={l.id} data-testid={`underfunded-${l.name}`} data-selected={on || undefined} onClick={() => open(l)}
                    className={`flex cursor-pointer items-center gap-3 px-4 py-3 transition-colors ${on ? 'bg-accent-soft/70' : 'hover:bg-sunken/60 active:bg-sunken'}`}>
                  <div className="min-w-0 flex-1">
                    <button type="button" onClick={(e) => { e.stopPropagation(); open(l) }} aria-label={`${l.name}: details`}
                            className={`flex max-w-full min-w-0 text-left text-body font-semibold ${on ? 'text-accent-ink' : 'text-ink'}`}>
                      <CategoryName name={l.name} wrap />
                    </button>
                    <p className="text-footnote text-ink-2">
                      {l.groupName ? `${l.groupName} · ` : ''}Assigned <Money cents={l.assigned} />
                    </p>
                    {l.target ? <TargetLine line={l} name={l.name} when={when} /> : null}
                  </div>
                  {/* 6 px apart: Snooze's 44 px target reaches 6 px above it and ends where "+ €X" does */}
                  <div className="flex min-w-[7.25rem] shrink-0 flex-col items-end gap-1.5" onClick={(e) => e.stopPropagation()}>
                    <Button variant="tinted" className="w-full" disabled={busy} onClick={() => fund(l)}
                            aria-label={direct ? `Assign ${formatCents(missing)} to ${l.name}` : `Cover ${formatCents(missing)} for ${l.name}`}>
                      <PlusIcon size={16} />{formatCents(missing)}
                    </Button>
                    {canSnooze ? (
                      <button type="button" disabled={snooze.isPending}
                              onClick={() => snooze.mutate({ categoryId: l.id, name: l.name, month, snoozed: true })}
                              aria-label={`Snooze the target of ${l.name} for ${monthLabel(month)}`}
                              className="hit -mr-1.5 inline-flex min-h-8 items-center gap-1 rounded-control px-1.5 text-caption font-semibold text-ink-2 hover:bg-sunken hover:text-ink disabled:opacity-45">
                        <SnoozeIcon size={14} />Snooze
                      </button>
                    ) : null}
                  </div>
                </li>
              )
            })}
          </ul>
        </>
      )}
      {snoozeSupported && view.snoozed.length > 0 ? (
        <section aria-label={`Snoozed for ${monthLabel(month)}`}>
          <h2 className="mb-2 px-1 text-footnote font-semibold tracking-wide text-ink-2 uppercase">Snoozed for {monthLabel(month)}</h2>
          <ul className="divide-y divide-line overflow-hidden rounded-card bg-surface shadow-card">
            {view.snoozed.map((l) => (
              <li key={l.id} data-testid={`snoozed-${l.name}`} onClick={() => open(l)}
                  className="flex min-h-12 cursor-pointer items-center gap-3 px-4 py-2 transition-colors hover:bg-sunken/60">
                <button type="button" onClick={(e) => { e.stopPropagation(); open(l) }} aria-label={`${l.name}: details`}
                        className="flex min-w-0 flex-1 text-left text-body font-medium text-ink-2">
                  <CategoryName name={l.name} wrap />
                </button>
                <span className="flex shrink-0 items-center gap-1 text-caption text-muted" onClick={(e) => e.stopPropagation()}>
                  <SnoozeIcon size={14} />Snoozed ·
                  <button type="button" disabled={snooze.isPending}
                          onClick={() => snooze.mutate({ categoryId: l.id, name: l.name, month, snoozed: false })}
                          aria-label={`Unsnooze the target of ${l.name}`}
                          className="hit -mr-1.5 min-h-8 rounded-control px-1.5 font-semibold text-accent-ink hover:bg-accent-soft disabled:opacity-45">
                    Unsnooze
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  )

  return (
    <div className={pane ? 'max-w-[1120px]' : 'max-w-3xl'}>
      <PageHeader title="Underfunded" back={onBack ? { label: monthLabel(month), onClick: onBack } : undefined}
                  subtitle={<>{monthLabel(month)}{rta !== null ? (
                    <> · <span>Ready to Assign:</span> <Money cents={rta} kind="signed" className="font-semibold" /></>
                  ) : null}</>} />
      {data.error ? <LoadError error={data.error} /> : data.loading ? <Loading rows={4} /> : pane ? (
        <div className="flex items-start gap-6">
          {list}
          <aside aria-label="Details" className="sticky top-8 w-[340px] shrink-0 rounded-card bg-surface p-5 shadow-card">
            {selectedLine ? detailOf(selectedLine, false) : (
              <div className="space-y-2">
                <p className="text-footnote font-medium text-ink-2">Underfunded</p>
                <h2 className="font-display text-title font-bold tracking-tight">{monthLabel(month)}</h2>
                <p className="pt-1 text-body text-ink-2">Choose a category to see its target and its rows, move money into it, or snooze
                  its target for the month.</p>
              </div>
            )}
          </aside>
        </div>
      ) : list}

      {detailLine ? <Sheet title={detailLine.name} onClose={close}>{detailOf(detailLine, true)}</Sheet> : null}
      {coverLine ? (
        <CoverSheet budgetId={budgetId} month={month} line={coverLine} lines={view.all} rta={rta} reloading={data.fetching}
                    onClose={close} />
      ) : null}
      {panel?.kind === 'move' ? (
        <MoveMoneySheet budgetId={budgetId} month={month} lines={view.all} groups={data.groups} rta={rta} initialTo={panel.to}
                        initialAmount={panel.amount} onClose={close} />
      ) : null}
      {targetLine ? (
        <TargetSheet budgetId={budgetId} categoryId={targetLine.id} name={targetLine.name} currentMonth={currentMonth}
                     target={targetOf(targetLine.id)} onClose={close} />
      ) : null}
      {panel?.kind === 'manage' ? (
        <CategoryManager budgetId={budgetId} groups={data.groups} categories={data.categories} focus={panel.focus}
                         onClose={() => { close(); if (selected && !lineOf(selected)) setSelected(null) }} />
      ) : null}
    </div>
  )
}
