// The budget screen for one month, all from the engine (budget_months, category_months): the
// month and its navigation with an overflow menu (edit categories, show hidden, month notes),
// then the status strips (StatusStrips: over-assigned, overspent, ready to assign, targets, a
// later month over-assigned; rules §2 and §13) or, with nothing to act on, the header's "All
// money assigned" chip, then every category group.
//   phone    a card per group (CategoryList); a category opens its detail as a sheet
//   tablet   one table (BudgetTable) with the keyboard; the detail as a side sheet
//   desktop  the table and, from 1280 px where both fit, beside it the detail of the selected
//            category (or the month at a glance; narrower, the detail is a side sheet as on the
//            tablet); "+ Transaction" in the header row (the shell floats it on smaller screens)
// Each category shows what it spent this month, as a bar and in words, against its target or what
// it had, and its target's state (rules §13 "On the budget screen"; a snoozed one as a muted
// "Snoozed"); "Edit categories" manages groups and categories (CategoryManager). "Quick assign" in the
// month menu sets the whole month from each category's last three months, and a category's
// detail offers the same amounts as chips (QuickAssign; budget-rules.md §17), once the database
// has quick assign: a chip whose increase Ready to Assign cannot pay opens "Cover €X from…"
// (CoverSheet), as the Underfunded list's "+" does. Every assign and move (an assigned amount
// typed in, a chip, the Move money sheet, a quick assign) leaves a notice with an Undo.
import { useMemo, useState } from 'react'
import { ChevronLeft, ChevronRight, EditIcon, EyeIcon, FileIcon, MoreIcon } from '../components/icons'
import { Button, IconButton, LoadError, Loading, Money, OverflowMenu, Sheet } from '../components/ui'
import { addMonths, inMonth, monthLabel, type Month } from '../lib/dates'
import { PANE_QUERY, useBreakpoint, useMatches } from '../lib/media'
import { recall, remember } from '../lib/storage'
import { AddTransactionButton } from '../register/AddTransactionButton'
import { CategoryDetail, MonthGlance } from './CategoryDetail'
import { CategoryManager, type ManageFocus } from './CategoryManager'
import { BudgetTable, CategoryList, HIDDEN_KEY } from './CategoryRows'
import { CoverSheet } from './CoverSheet'
import {
  allAssigned, assignsDirectly, buildBudgetView, laterOverAssigned, overspentOf, READY, statusStrips, type CategoryLine, type Strip,
} from './model'
import { MoveMoneySheet } from './MoveMoney'
import { BoltIcon, QuickAssignSheet, QuickChips } from './QuickAssign'
import { AllAssignedChip, StatusStrips } from './StatusStrips'
import { TargetSheet } from './TargetSheet'
import { useAssign, useBudgetMonth, useMonthSummary } from './useBudget'
import { useQuickAssignPreview } from './useQuickAssign'

/** The engine computes months up to 12 past the current one (engine migration). */
export const MONTHS_AHEAD = 12

type Panel =
  | { kind: 'detail'; id: string }
  | { kind: 'target'; id: string }
  | { kind: 'move'; from?: string; to?: string; amount?: number }
  | { kind: 'manage'; focus: ManageFocus }
  | { kind: 'quick' }
  /** a chip's amount, more than Ready to Assign can pay (rules §17) */
  | { kind: 'cover'; id: string; upTo: number }

/** Folded groups, per budget, on this device. */
function useCollapsed(budgetId: string) {
  const key = `collapsed:${budgetId}`
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set((recall(key) ?? '').split(',').filter(Boolean)))
  const toggle = (id: string) => setCollapsed((c) => {
    const next = new Set(c)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    remember(key, [...next].join(','))
    return next
  })
  return { collapsed, toggle }
}

/** Whether hidden categories show at the end of the month, per budget, on this device (off at first, as in YNAB). */
function useShowHidden(budgetId: string) {
  const key = `show-hidden:${budgetId}`
  const [shown, setShown] = useState(() => recall(key) === '1')
  return { shown, toggle: () => setShown((v) => { remember(key, v ? '0' : '1'); return !v }) }
}

const scrollToCategory = (id: string) =>
  document.querySelector(`[data-category="${id}"]`)?.scrollIntoView?.({ block: 'center', behavior: 'smooth' })

export function BudgetMonth({ budgetId, month, currentMonth, onMonthChange, onUnderfunded }: {
  budgetId: string
  month: Month
  currentMonth: Month
  onMonthChange: (month: Month) => void
  /** opens the month's Underfunded list */
  onUnderfunded?: () => void
}) {
  const data = useBudgetMonth(budgetId, month)
  const assign = useAssign(budgetId)
  const layout = useBreakpoint()
  // the detail beside the table, where the window has room for both
  const roomy = useMatches(PANE_QUERY)
  const pane = layout === 'desktop' && roomy
  const [panel, setPanel] = useState<Panel | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const { collapsed, toggle } = useCollapsed(budgetId)
  const hidden = useShowHidden(budgetId)
  const view = useMemo(
    () => buildBudgetView(data.groups, data.categories, data.categoryMonths, data.assignments, data.targets),
    [data.groups, data.categories, data.categoryMonths, data.assignments, data.targets],
  )
  const rta = data.summary?.rta ?? null
  const laterMonth = laterOverAssigned(data.summary)
  const later = useMonthSummary(budgetId, laterMonth)
  // null: the database has no quick assign yet; undefined: still loading
  const quick = useQuickAssignPreview(budgetId, month).data
  const overspent = overspentOf(view)
  const strips = statusStrips({
    rta, overspent, underfunded: onUnderfunded ? view.underfundedTotal : 0,
    later: laterMonth ? { month: laterMonth, rta: later.data?.rta ?? null } : null,
  })
  const save = (line: CategoryLine, amount: number) =>
    assign.mutate({ categoryId: line.id, month, amount, version: line.version, name: line.name, before: line.assigned })
  const lineOf = (id: string | null | undefined) => view.all.find((l) => l.id === id)
  const targetOf = (id: string) => data.targets.find((t) => t.category_id === id) ?? null
  const close = () => setPanel(null)
  const moveFor = (line: CategoryLine) => setPanel(line.available < 0 ? { kind: 'move', to: line.id } : { kind: 'move', from: line.id })
  // a chip: straight through assign() when the amount goes down or Ready to Assign pays the increase
  const pickQuick = (line: CategoryLine, amount: number) => {
    const increase = amount - line.assigned
    if (increase === 0) return
    if (increase < 0 || assignsDirectly(rta, increase)) save(line, amount)
    else setPanel({ kind: 'cover', id: line.id, upTo: amount })
  }
  const quickFor = (line: CategoryLine) => {
    const amounts = quick?.categories.find((c) => c.category_id === line.id)
    return amounts ? (
      <QuickChips name={line.name} amounts={amounts} assigned={line.assigned} available={line.available}
                  disabled={assign.isPending || data.fetching}
                  onPick={(amount) => pickQuick(line, amount)} />
    ) : null
  }
  const act = (strip: Strip) => {
    switch (strip.kind) {
      case 'over_assigned': return setPanel({ kind: 'move', to: READY, amount: strip.amount ?? undefined })
      case 'overspent':
        scrollToCategory(overspent.first?.id ?? 'uncategorised')
        return overspent.first ? setPanel({ kind: 'move', to: overspent.first.id }) : undefined
      case 'ready': return view.underfundedTotal > 0 && onUnderfunded ? onUnderfunded() : setPanel({ kind: 'move', from: READY })
      case 'underfunded': return onUnderfunded?.()
      case 'later_over_assigned': return strip.month ? onMonthChange(strip.month) : undefined
    }
  }
  // "All money assigned": in the header row; on the phone, where that row is full, at the head of the columns
  // not on a budget with no categories yet, where there is nothing to assign to
  const chip = !data.loading && !data.error && view.all.length > 0 && allAssigned(rta, strips) ? <AllAssignedChip /> : null
  const chipInList = layout === 'phone' && view.groups.length > 0
  const showHidden = () => {
    if (!hidden.shown && collapsed.has(HIDDEN_KEY)) toggle(HIDDEN_KEY)
    hidden.toggle()
  }

  const rowProps = {
    view, editing, onEdit: setEditing, onSave: save, busy: assign.isPending, collapsed, onToggle: toggle,
    showHidden: hidden.shown, onMove: moveFor, when: inMonth(month, currentMonth),
    onDetails: (line: CategoryLine) => (pane ? setSelected(line.id) : setPanel({ kind: 'detail', id: line.id })),
  }
  const detailOf = (line: CategoryLine, inSheet: boolean) => (
    <CategoryDetail budgetId={budgetId} month={month} currentMonth={currentMonth} line={line} target={targetOf(line.id)} showTitle={!inSheet}
                    onMove={() => moveFor(line)}
                    onTarget={() => setPanel({ kind: 'target', id: line.id })}
                    onEdit={() => setPanel({ kind: 'manage', focus: { kind: 'category', id: line.id } })}
                    quickAssign={quickFor(line)} />
  )
  const selectedLine = lineOf(selected)
  const detailLine = panel?.kind === 'detail' ? lineOf(panel.id) : undefined
  const targetLine = panel?.kind === 'target' ? lineOf(panel.id) : undefined
  const coverLine = panel?.kind === 'cover' ? lineOf(panel.id) : undefined
  const nameOf = (id: string) => lineOf(id)?.name ?? 'a category'

  return (
    <div>
      <header className="mb-3 flex items-start gap-1 animate-rise md:mb-5">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
          <nav aria-label="Month" className="-ml-3 flex items-center">
            <IconButton label="Previous month" icon={<ChevronLeft size={22} />} onClick={() => onMonthChange(addMonths(month, -1))} />
            <h1 className="font-display text-title font-bold tracking-tight whitespace-nowrap md:text-large">{monthLabel(month)}</h1>
            <IconButton label="Next month" icon={<ChevronRight size={22} />} disabled={addMonths(currentMonth, MONTHS_AHEAD) <= month}
                        onClick={() => onMonthChange(addMonths(month, 1))} />
          </nav>
          {month !== currentMonth ? (
            <button type="button" title="Back to this month" onClick={() => onMonthChange(currentMonth)}
                    className="h-7 shrink-0 rounded-full bg-accent-soft px-2.5 text-caption font-semibold text-accent-ink hover:brightness-[0.97]">
              Today
            </button>
          ) : null}
          {!data.loading && data.summary === null ? (
            <span className="text-footnote text-ink-2">Nothing is budgeted before this month.</span>
          ) : null}
          {chip && !chipInList ? chip : null}
        </div>
        {layout === 'desktop' ? <div className="mr-1 shrink-0"><AddTransactionButton budgetId={budgetId} /></div> : null}
        <OverflowMenu label="Budget options" icon={<MoreIcon size={22} />} className="-mr-2 shrink-0" items={[
          ...(quick && view.all.length > 0
            ? [{ label: 'Quick assign', icon: <BoltIcon size={19} />, onSelect: () => setPanel({ kind: 'quick' }) }]
            : []),
          { label: 'Edit categories', icon: <EditIcon size={19} />, onSelect: () => setPanel({ kind: 'manage', focus: null }) },
          { label: `Show hidden${view.hidden.length > 0 ? ` (${view.hidden.length})` : ''}`, icon: <EyeIcon size={19} />,
            checked: hidden.shown, onSelect: showHidden },
          { label: 'Month notes', icon: <FileIcon size={19} />, disabled: true, note: 'Soon' },
        ]} />
      </header>

      {data.error ? <LoadError error={data.error} title={`${monthLabel(month)} did not load`} /> : data.loading ? <Loading rows={6} /> : (
        <div className={pane ? 'flex items-start gap-6' : ''}>
          <div className="min-w-0 flex-1 space-y-4">
            <StatusStrips strips={strips} month={month} onAct={act} />
            {view.uncategorised ? (
              <div data-category="uncategorised" className="flex items-center justify-between gap-3 rounded-card bg-surface px-4 py-2.5 shadow-card">
                <span className="min-w-0">
                  <span className="block text-body font-medium">Uncategorised</span>
                  <span className="block text-caption text-ink-2">Give these rows a category on the review list.</span>
                </span>
                <Money cents={view.uncategorised.available} kind="signed" className="font-semibold" />
              </div>
            ) : null}
            {view.groups.length === 0 && view.hidden.length === 0 ? (
              <div className="rounded-card bg-surface px-6 py-10 text-center shadow-card">
                <p className="text-headline font-semibold">No categories yet</p>
                <p className="mt-1 text-body text-ink-2">Add a group, then the categories you spend from.</p>
                <Button variant="primary" className="mt-5" onClick={() => setPanel({ kind: 'manage', focus: null })}>Add categories</Button>
              </div>
            ) : layout === 'phone' ? (
              <CategoryList {...rowProps} lead={chipInList ? chip : null} />
            ) : (
              <BudgetTable {...rowProps} selected={selected}
                           onSelect={(line) => setSelected(line.id)} />
            )}
          </div>
          {pane ? (
            <aside aria-label="Details" className="sticky top-8 w-[340px] shrink-0 rounded-card bg-surface p-5 shadow-card">
              {selectedLine ? detailOf(selectedLine, false) : (
                <MonthGlance month={month} summary={data.summary} underfunded={view.underfundedTotal} onUnderfunded={onUnderfunded} />
              )}
            </aside>
          ) : null}
        </div>
      )}

      {detailLine ? <Sheet title={detailLine.name} onClose={close}>{detailOf(detailLine, true)}</Sheet> : null}
      {panel?.kind === 'move' ? (
        <MoveMoneySheet budgetId={budgetId} month={month} lines={view.all} groups={data.groups} rta={rta} initialFrom={panel.from} initialTo={panel.to}
                        initialAmount={panel.amount} onClose={close} />
      ) : null}
      {panel?.kind === 'quick' && quick ? (
        <QuickAssignSheet budgetId={budgetId} month={month} preview={quick} names={nameOf} onClose={close} />
      ) : null}
      {coverLine && panel?.kind === 'cover' ? (
        <CoverSheet budgetId={budgetId} month={month} line={coverLine} lines={view.all} rta={rta} reloading={data.fetching}
                    upTo={panel.upTo} onClose={close} />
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
