// The categories of a month, two ways over the same engine numbers (budget/model.ts):
//   CategoryList   the phone, as dense as YNAB's: a card per group whose header carries the
//                  group's Assigned and Available, then a row of about 56 px per category with
//                  the assigned amount (tap to change) and the available pill (tap to move
//                  money); under the name its target's state, or what it spent (of the target,
//                  or of what it had), and a thin bar across the row (TargetLine's SpendingBar);
//   BudgetTable    tablet and desktop: one table with group rows and Assigned, Activity and
//                  Available columns, the words beside the name and the bar under it, as YNAB
//                  draws them; a row is selected for the detail panel, and the keyboard moves
//                  between the assigned cells like a spreadsheet (AssignCell).
// Groups fold away (remembered on this device). Hidden categories keep computing (rules §10); with
// "Show hidden" on they sit at the end. A name that starts with an emoji (names migrate from YNAB
// with them) keeps the emoji in a slot of its own, so the names line up.
import { useRef, type ReactNode, type RefObject } from 'react'
import { CategoryName } from '../components/CategoryName'
import { AlertIcon, ChevronDown, ChevronRight, EyeOffIcon } from '../components/icons'
import { Money } from '../components/ui'
import { formatCents } from '../lib/money'
import { AssignCell, type Step } from './AssignCell'
import { type BudgetView, type CategoryLine, type GroupBlock } from './model'
import { RowWords, SpendingBar } from './TargetLine'

export const HIDDEN_KEY = 'hidden'

export interface RowsProps {
  view: BudgetView
  editing: string | null
  onEdit: (id: string | null) => void
  onSave: (line: CategoryLine, amount: number) => void
  busy: boolean
  onDetails: (line: CategoryLine) => void
  onMove: (line: CategoryLine) => void
  collapsed: Set<string>
  onToggle: (key: string) => void
  /** hidden categories show at the end */
  showHidden: boolean
  /** the month shown, in a sentence, for the table's target lines: "this month" or "in January" (inMonth) */
  when?: string
}

/** The categories the keyboard walks through, in screen order (folded groups left out). */
export function visibleLines(view: BudgetView, collapsed: Set<string>, showHidden = true): CategoryLine[] {
  const shown = view.groups.filter((g) => !collapsed.has(g.id ?? 'other')).flatMap((g) => g.categories)
  return !showHidden || collapsed.has(HIDDEN_KEY) ? shown : [...shown, ...view.hidden]
}


export { CategoryName }

/** The available amount as a pill: red and marked when overspent, amber when a target wants more. */
export function AvailablePill({ line, onClick, compact = false }: { line: CategoryLine; onClick: () => void; compact?: boolean }) {
  const a = line.available
  const underfunded = (line.target?.underfunded ?? 0) > 0
  const tone = a < 0 ? 'bg-negative-soft text-negative'
    : underfunded ? 'bg-caution-soft text-caution'
    : a > 0 ? 'bg-positive-soft text-positive' : 'bg-sunken text-muted'
  const state = a < 0 ? ', overspent' : underfunded ? ', underfunded' : ''
  return (
    <button type="button" onClick={(e) => { e.stopPropagation(); onClick() }}
            aria-label={`Available in ${line.name}: ${formatCents(a)}${state}. Move money`}
            className="group flex min-h-11 items-center justify-end pl-1">
      <span className={`num inline-flex items-center gap-1 rounded-full ${compact ? 'px-2' : 'px-2.5'} py-1 text-body font-semibold whitespace-nowrap transition-transform group-active:scale-95 ${tone}`}>
        {a < 0 ? <AlertIcon size={13} strokeWidth={2.2} /> : null}
        {formatCents(a)}
      </span>
    </button>
  )
}

function useStep(view: BudgetView, collapsed: Set<string>, showHidden: boolean, onEdit: (id: string | null) => void) {
  const container = useRef<HTMLElement>(null)
  const order = visibleLines(view, collapsed, showHidden)
  const neighbour = (id: string, by: -1 | 1) => {
    const i = order.findIndex((l) => l.id === id)
    return i < 0 ? undefined : order[i + by]
  }
  return {
    container,
    done: (id: string, step: Step) => {
      if (step === -1 || step === 1) onEdit(neighbour(id, step)?.id ?? null)
      else onEdit(null)
    },
    arrow: (id: string, by: -1 | 1) => {
      const next = neighbour(id, by)
      if (next) container.current?.querySelector<HTMLButtonElement>(`[data-assign="${next.id}"]`)?.focus()
    },
  }
}

// The phone ---------------------------------------------------------------------------------------

// the two money columns, with the same gap and inner padding in the column heads, the group headers
// and the rows, so the figures line up
const ASSIGNED_W = 'w-[5.25rem]'
const AVAILABLE_W = 'w-[6.25rem]'

export function CategoryList(p: RowsProps & { lead?: ReactNode }) {
  const { view, collapsed, onToggle } = p
  const step = useStep(view, collapsed, p.showHidden, p.onEdit)
  return (
    <div ref={step.container as RefObject<HTMLDivElement>} className="space-y-3">
      <div className="mb-1.5 flex items-end gap-1 pr-2">
        <span className="min-w-0 flex-1">{p.lead}</span>
        <span aria-hidden="true" className="flex gap-1 text-caption font-semibold tracking-wide text-muted uppercase">
          <span className={`${ASSIGNED_W} px-1.5 text-right`}>Assigned</span>
          <span className={`${AVAILABLE_W} px-2 text-right`}>Available</span>
        </span>
      </div>
      {view.groups.map((g) => (
        <GroupCard key={g.id ?? 'other'} title={g.name} group={g} open={!collapsed.has(g.id ?? 'other')}
                   onToggle={() => onToggle(g.id ?? 'other')}>
          {g.categories.map((l) => <Row key={l.id} line={l} {...p} done={step.done} />)}
        </GroupCard>
      ))}
      {p.showHidden && view.hidden.length > 0 ? (
        <GroupCard title={`Hidden (${view.hidden.length})`} icon={<EyeOffIcon size={14} />} open={!collapsed.has(HIDDEN_KEY)}
                   onToggle={() => onToggle(HIDDEN_KEY)}>
          {view.hidden.map((l) => <Row key={l.id} line={l} {...p} done={step.done} />)}
        </GroupCard>
      ) : null}
    </div>
  )
}

/** A group: its header row (name, Assigned and Available on one line) and its categories, in one card. */
function GroupCard({ title, group, icon, open, onToggle, children }: {
  title: string; group?: GroupBlock; icon?: ReactNode; open: boolean; onToggle: () => void; children: ReactNode
}) {
  return (
    <section aria-label={title} className="overflow-hidden rounded-card bg-surface shadow-card">
      <button type="button" onClick={onToggle} aria-expanded={open}
              className={`flex min-h-11 w-full items-center gap-1.5 bg-sunken/80 pr-2 pl-3 text-left text-footnote font-semibold text-ink-2 ${open ? 'border-b border-line' : ''}`}>
        <ChevronDown size={15} strokeWidth={2.2} className={`text-muted transition-transform duration-200 ${open ? '' : '-rotate-90'}`} />
        {icon ? <span className="text-muted">{icon}</span> : null}
        <span className="flex min-w-0 flex-1 tracking-wide uppercase"><CategoryName name={title} /></span>
        {group ? (
          <span className="flex shrink-0 gap-1">
            <Money cents={group.assigned} className={`${ASSIGNED_W} px-1.5 text-right`} />
            <Money cents={group.available} kind="balance" className={`${AVAILABLE_W} px-2 text-right`} />
          </span>
        ) : null}
      </button>
      {open ? <ul className="divide-y divide-line">{children}</ul> : null}
    </section>
  )
}

function Row({ line, editing, onEdit, onSave, busy, onDetails, onMove, done }: RowsProps & {
  line: CategoryLine; done: (id: string, step: Step) => void
}) {
  return (
    <li className="relative py-1.5 pr-2 pl-4" data-testid={`category-${line.name}`} data-category={line.id}>
      <div className="flex min-h-11 items-center gap-1">
        <button type="button" onClick={() => onDetails(line)} aria-label={`${line.name}: details`}
                className="flex min-w-0 flex-1 flex-col justify-center self-stretch text-left text-body font-medium text-ink after:absolute after:inset-0 after:content-['']">
          <CategoryName name={line.name} wrap />
          <RowWords line={line} name={line.name} short />
        </button>
        <div className={`relative ${ASSIGNED_W} shrink-0`}>
          <AssignCell id={line.id} name={line.name} assigned={line.assigned} disabled={busy} editing={editing === line.id} compact
                      onEdit={() => onEdit(line.id)} onDone={(s) => done(line.id, s)} onSave={(amount) => onSave(line, amount)}
                      className="text-footnote" />
        </div>
        <div className={`relative flex ${AVAILABLE_W} shrink-0 justify-end`}>
          <AvailablePill line={line} onClick={() => onMove(line)} compact />
        </div>
      </div>
      <div className="pt-0.5 pr-2.5 pb-0.5">
        <SpendingBar line={line} thin />
      </div>
    </li>
  )
}

// Tablet and desktop ------------------------------------------------------------------------------
// Each money column's figures share one right edge: the column head, the group's total and the
// rows' figures (the assigned cell's text sits 18 px in, its padding and the cell's; the pill's
// 24 px, the same as the group total's pr-6). A table narrower than 36rem (a tablet in portrait)
// leaves out Activity, which the category's detail shows, so the names keep their room.

const ACTIVITY = 'hidden @xl:table-cell'

export function BudgetTable(p: RowsProps & { selected: string | null; onSelect: (line: CategoryLine) => void }) {
  const { view, collapsed, onToggle } = p
  const step = useStep(view, collapsed, p.showHidden, p.onEdit)
  return (
    <div className="@container overflow-clip rounded-card bg-surface shadow-card">
      <table ref={step.container as RefObject<HTMLTableElement>} className="w-full border-collapse text-body">
        <thead className="sticky top-0 z-10 bg-surface/95 backdrop-blur">
          <tr className="text-caption font-semibold tracking-wide text-muted uppercase">
            <th scope="col" className="py-3 pl-5 text-left">Category</th>
            <th scope="col" className="w-32 py-3 pr-[1.125rem] pl-2 text-right">Assigned</th>
            <th scope="col" className={`w-28 px-2 py-3 text-right ${ACTIVITY}`}>Activity</th>
            <th scope="col" className="w-32 py-3 pr-6 text-right">Available</th>
          </tr>
        </thead>
        {view.groups.map((g) => (
          <TableGroup key={g.id ?? 'other'} group={g} open={!collapsed.has(g.id ?? 'other')} onToggle={() => onToggle(g.id ?? 'other')}>
            {g.categories.map((l) => <TableRow key={l.id} line={l} {...p} step={step} />)}
          </TableGroup>
        ))}
        {p.showHidden && view.hidden.length > 0 ? (
          <TableGroup group={{ id: null, name: `Hidden (${view.hidden.length})`, categories: view.hidden, assigned: 0, activity: 0, available: 0 }}
                      totals={false} open={!collapsed.has(HIDDEN_KEY)} onToggle={() => onToggle(HIDDEN_KEY)}>
            {view.hidden.map((l) => <TableRow key={l.id} line={l} {...p} step={step} />)}
          </TableGroup>
        ) : null}
      </table>
    </div>
  )
}

function TableGroup({ group, open, onToggle, totals = true, children }: {
  group: GroupBlock; open: boolean; onToggle: () => void; totals?: boolean; children: ReactNode
}) {
  return (
    <tbody>
      <tr className="border-t border-line bg-sunken/80">
        <th scope="rowgroup" className="py-0 pl-3 text-left">
          <button type="button" onClick={onToggle} aria-expanded={open}
                  className="flex min-h-10 items-center gap-1.5 rounded-control pr-2 text-footnote font-semibold tracking-wide text-ink-2 uppercase hover:text-ink">
            {open ? <ChevronDown size={15} strokeWidth={2.2} /> : <ChevronRight size={15} strokeWidth={2.2} />}
            <CategoryName name={group.name} />
          </button>
        </th>
        <td className="pr-[1.125rem] pl-2 text-right text-footnote font-semibold text-ink-2">{totals ? <Money cents={group.assigned} /> : null}</td>
        <td className={`px-2 text-right text-footnote font-semibold text-ink-2 ${ACTIVITY}`}>{totals ? <Money cents={group.activity} /> : null}</td>
        <td className="pr-6 text-right text-footnote font-semibold text-ink-2">{totals ? <Money cents={group.available} kind="balance" /> : null}</td>
      </tr>
      {open ? children : null}
    </tbody>
  )
}

function TableRow({ line, editing, onEdit, onSave, busy, onDetails, onMove, selected, onSelect, step, when }: RowsProps & {
  line: CategoryLine; selected: string | null; onSelect: (line: CategoryLine) => void; step: ReturnType<typeof useStep>
}) {
  const on = selected === line.id
  return (
    <tr data-testid={`category-${line.name}`} data-category={line.id} aria-selected={on} onClick={() => onSelect(line)}
        className={`border-t border-line transition-colors ${on ? 'bg-accent-soft/70' : 'hover:bg-sunken/60'}`}>
      <td className="py-2 pr-3 pl-5">
        <div className="flex min-w-0 items-baseline gap-3">
          <button type="button" onClick={(e) => { e.stopPropagation(); onDetails(line) }} aria-label={`${line.name}: details`}
                  className={`flex max-w-full min-w-0 shrink-0 text-left font-medium ${on ? 'text-accent-ink' : 'text-ink'} hover:underline`}>
            <CategoryName name={line.name} />
          </button>
          <RowWords line={line} name={line.name} when={when} className="ml-auto min-w-0 text-right" />
        </div>
        <div className="mt-1.5"><SpendingBar line={line} thin /></div>
      </td>
      <td className="px-2 py-1">
        <AssignCell id={line.id} name={line.name} assigned={line.assigned} disabled={busy} editing={editing === line.id} keyboard
                    onEdit={() => { onSelect(line); onEdit(line.id) }} onDone={(s) => step.done(line.id, s)}
                    onArrow={(by) => step.arrow(line.id, by)} onSave={(amount) => onSave(line, amount)} />
      </td>
      <td className={`px-2 py-1 text-right ${ACTIVITY}`}><Money cents={line.activity} kind="flow" /></td>
      <td className="py-1 pr-3.5"><div className="flex justify-end"><AvailablePill line={line} onClick={() => onMove(line)} /></div></td>
    </tr>
  )
}
