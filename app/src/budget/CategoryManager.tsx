// "Edit categories": every group and category of the budget, hidden ones included, in one sheet.
// Reorder with the arrows, add a group or a category, and open one to rename it, move it to
// another group, hide or show it, or delete it. Deleting follows budget-rules.md §10: a category
// with history first gives every row, split line and assignment to a category chosen here
// (delete_category); a group with categories first gives them to another group
// (delete_category_group). Every change goes through the writers of migration 20261022110000 and
// reloads the budget.
import { useState } from 'react'
import { addCategory, addGroup, deleteCategory, deleteGroup, moved, updateCategory, updateGroup } from '../api/budget'
import { useDb } from '../api/db'
import type { Category, CategoryGroup } from '../api/types'
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, EyeOffIcon, PlusIcon, TrashIcon } from '../components/icons'
import { Badge, Button, Check, ErrorText, Field, IconButton, inputClass, Select, Sheet, useNotice } from '../components/ui'
import { messageOf } from '../lib/errors'
import { CategoryPicker } from '../register/pickers'
import { useInvalidateBudget } from './useBudget'

export type ManageFocus = { kind: 'group' | 'category'; id: string } | null

export function CategoryManager({ budgetId, groups, categories, focus = null, onClose }: {
  budgetId: string
  groups: CategoryGroup[]
  /** every live category of the budget (Inflow: Ready to Assign is left out here) */
  categories: Category[]
  focus?: ManageFocus
  onClose: () => void
}) {
  const [view, setView] = useState<ManageFocus>(focus)
  const spending = categories.filter((c) => !c.is_inflow)
  const group = view?.kind === 'group' ? groups.find((g) => g.id === view.id) : undefined
  const category = view?.kind === 'category' ? spending.find((c) => c.id === view.id) : undefined
  const title = group ? 'Edit group' : category ? 'Edit category' : 'Edit categories'
  return (
    <Sheet title={title} onClose={onClose}>
      {group ? (
        <GroupEditor key={group.id} budgetId={budgetId} group={group} groups={groups}
                     count={spending.filter((c) => c.group_id === group.id).length} onBack={() => setView(null)} />
      ) : category ? (
        <CategoryEditor key={category.id} budgetId={budgetId} category={category} groups={groups} categories={spending}
                        onBack={() => setView(null)} />
      ) : (
        <Overview budgetId={budgetId} groups={groups} categories={spending} onOpen={setView} />
      )}
    </Sheet>
  )
}

/** Runs a change, reloads the budget, and turns a refusal into a sentence. */
function useChange(budgetId: string) {
  const db = useDb()
  const invalidate = useInvalidateBudget(budgetId)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = async (fn: (d: typeof db) => Promise<unknown>): Promise<boolean> => {
    setBusy(true)
    setError(null)
    try {
      await fn(db)
      return true
    } catch (e) {
      setError(messageOf(e))
      return false
    } finally {
      setBusy(false)
      void invalidate()
    }
  }
  return { busy, error, run }
}

/** Writes the sort order 0, 1, 2 … of a list, only where it changed. */
async function reorder<T extends { id: string; sort_order: number }>(list: T[], write: (id: string, sortOrder: number) => Promise<void>) {
  for (const [i, item] of list.entries()) {
    if (item.sort_order !== i) await write(item.id, i)
  }
}

function Overview({ budgetId, groups, categories, onOpen }: {
  budgetId: string; groups: CategoryGroup[]; categories: Category[]; onOpen: (f: ManageFocus) => void
}) {
  const change = useChange(budgetId)
  const ungrouped = categories.filter((c) => c.group_id === null || !groups.some((g) => g.id === c.group_id))
  const moveGroup = (i: number, by: -1 | 1) => void change.run((db) =>
    reorder(moved(groups, i, by), (id, sortOrder) => updateGroup(db, id, { sortOrder })))
  const moveCategory = (list: Category[], i: number, by: -1 | 1) => void change.run((db) =>
    reorder(moved(list, i, by), (id, sortOrder) => updateCategory(db, id, { sortOrder })))

  return (
    <div className="space-y-5">
      <p className="text-footnote text-ink-2">Arrows reorder. Open a group or category to rename, hide or delete it.</p>
      <ErrorText error={change.error} />
      {groups.map((g, gi) => {
        const list = categories.filter((c) => c.group_id === g.id)
        return (
          <section key={g.id} aria-label={`Group ${g.name}`}>
            <div className="flex items-center gap-1">
              <button type="button" onClick={() => onOpen({ kind: 'group', id: g.id })} aria-label={`Edit group ${g.name}`}
                      className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-control px-1 text-left hover:bg-sunken">
                <span className="truncate text-footnote font-semibold tracking-wide text-ink-2 uppercase">{g.name}</span>
                {g.hidden ? <Badge><EyeOffIcon size={12} />Hidden</Badge> : null}
                <ChevronRight size={16} className="text-muted" />
              </button>
              <IconButton label={`Move ${g.name} up`} icon={<ArrowUp size={18} />} disabled={change.busy || gi === 0}
                          onClick={() => moveGroup(gi, -1)} />
              <IconButton label={`Move ${g.name} down`} icon={<ArrowDown size={18} />} disabled={change.busy || gi === groups.length - 1}
                          onClick={() => moveGroup(gi, 1)} />
            </div>
            <ul className="mt-1 divide-y divide-line overflow-hidden rounded-card bg-sunken">
              {list.map((c, ci) => (
                <CategoryItem key={c.id} category={c} first={ci === 0} last={ci === list.length - 1} busy={change.busy}
                              onOpen={() => onOpen({ kind: 'category', id: c.id })} onMove={(by) => moveCategory(list, ci, by)} />
              ))}
              <li><AddCategory budgetId={budgetId} group={g} sortOrder={list.length} /></li>
            </ul>
          </section>
        )
      })}
      {ungrouped.length > 0 ? (
        <section aria-label="Other">
          <p className="min-h-11 px-1 pt-3 text-footnote font-semibold tracking-wide text-ink-2 uppercase">Other</p>
          <ul className="divide-y divide-line overflow-hidden rounded-card bg-sunken">
            {ungrouped.map((c, ci) => (
              <CategoryItem key={c.id} category={c} first={ci === 0} last={ci === ungrouped.length - 1} busy={change.busy}
                            onOpen={() => onOpen({ kind: 'category', id: c.id })} onMove={(by) => moveCategory(ungrouped, ci, by)} />
            ))}
          </ul>
        </section>
      ) : null}
      <AddGroup budgetId={budgetId} sortOrder={groups.length} />
    </div>
  )
}

function CategoryItem({ category: c, first, last, busy, onOpen, onMove }: {
  category: Category; first: boolean; last: boolean; busy: boolean; onOpen: () => void; onMove: (by: -1 | 1) => void
}) {
  return (
    <li className="flex items-center gap-1 pr-1">
      <button type="button" onClick={onOpen} aria-label={`Edit category ${c.name}`}
              className="flex min-h-12 min-w-0 flex-1 items-center gap-2 px-4 text-left hover:bg-sunken">
        <span className={`truncate text-body ${c.hidden ? 'text-ink-2' : 'text-ink'}`}>{c.name}</span>
        {c.hidden ? <Badge><EyeOffIcon size={12} />Hidden</Badge> : null}
      </button>
      <IconButton label={`Move ${c.name} up`} icon={<ArrowUp size={17} />} disabled={busy || first} onClick={() => onMove(-1)} />
      <IconButton label={`Move ${c.name} down`} icon={<ArrowDown size={17} />} disabled={busy || last} onClick={() => onMove(1)} />
    </li>
  )
}

function AddCategory({ budgetId, group, sortOrder }: { budgetId: string; group: CategoryGroup; sortOrder: number }) {
  const [name, setName] = useState('')
  const change = useChange(budgetId)
  return (
    <form className="flex items-center gap-2 px-2 py-2"
          onSubmit={(e) => {
            e.preventDefault()
            const n = name.trim()
            if (n) void change.run((db) => addCategory(db, budgetId, group.id, n, sortOrder)).then((ok) => ok && setName(''))
          }}>
      <input className={`${inputClass} min-h-10 bg-surface`} placeholder="New category" value={name} aria-label={`New category in ${group.name}`}
             onChange={(e) => setName(e.target.value)} />
      <Button type="submit" variant="tinted" size="sm" icon={<PlusIcon size={16} />} disabled={change.busy || !name.trim()}>Add</Button>
      {change.error ? <span className="sr-only" role="alert">{change.error}</span> : null}
    </form>
  )
}

function AddGroup({ budgetId, sortOrder }: { budgetId: string; sortOrder: number }) {
  const [name, setName] = useState('')
  const change = useChange(budgetId)
  return (
    <form className="space-y-2 border-t border-line pt-4"
          onSubmit={(e) => {
            e.preventDefault()
            const n = name.trim()
            if (n) void change.run((db) => addGroup(db, budgetId, n, sortOrder)).then((ok) => ok && setName(''))
          }}>
      <Field label="Add a group">
        <span className="flex gap-2">
          <input className={inputClass} placeholder="New group" value={name} aria-label="New group name" onChange={(e) => setName(e.target.value)} />
          <Button type="submit" variant="tinted" icon={<PlusIcon size={18} />} disabled={change.busy || !name.trim()}>Add group</Button>
        </span>
      </Field>
      <ErrorText error={change.error} />
    </form>
  )
}

function BackButton({ onBack }: { onBack: () => void }) {
  return (
    <button type="button" onClick={onBack}
            className="hit -ml-2 mb-3 inline-flex min-h-9 items-center gap-0.5 rounded-control pr-2 text-body font-medium text-accent-ink hover:bg-accent-soft">
      <ChevronLeft size={20} />All categories
    </button>
  )
}

function GroupEditor({ budgetId, group, groups, count, onBack }: {
  budgetId: string; group: CategoryGroup; groups: CategoryGroup[]; count: number; onBack: () => void
}) {
  const { notify } = useNotice()
  const change = useChange(budgetId)
  const [name, setName] = useState(group.name)
  const [hidden, setHidden] = useState(group.hidden)
  const others = groups.filter((g) => g.id !== group.id)
  const [moveTo, setMoveTo] = useState(others[0]?.id ?? '')
  const [confirm, setConfirm] = useState(false)
  const changed = name.trim() !== group.name || hidden !== group.hidden

  const save = () => {
    if (!name.trim()) return
    void change.run((db) => updateGroup(db, group.id, { name: name.trim(), hidden })).then((ok) => {
      if (ok) { notify('Group saved.', 'success'); onBack() }
    })
  }
  const remove = () => {
    if (!confirm) return setConfirm(true)
    void change.run((db) => deleteGroup(db, group.id, count > 0 ? moveTo || null : null)).then((ok) => {
      if (ok) { notify(`${group.name} deleted.`, 'success'); onBack() }
    })
  }
  return (
    <div className="space-y-4">
      <BackButton onBack={onBack} />
      <Field label="Name">
        <input className={inputClass} value={name} maxLength={100} aria-label="Group name" onChange={(e) => setName(e.target.value)} />
      </Field>
      <Check label="Hide this group" hint="Its categories leave the budget screen and keep their money; show it again any time."
             checked={hidden} onChange={(e) => setHidden(e.target.checked)} />
      <Button variant="primary" className="w-full" disabled={change.busy || !changed || !name.trim()} onClick={save}>Save</Button>
      <section className="space-y-3 rounded-card border border-line p-4">
        <h3 className="text-body font-semibold">Delete group</h3>
        {count > 0 ? (
          others.length > 0 ? (
            <Field label={`Move its ${count} ${count === 1 ? 'category' : 'categories'} to`}>
              <Select value={moveTo} aria-label="Move its categories to" onChange={(e) => setMoveTo(e.target.value)}>
                {others.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
              </Select>
            </Field>
          ) : <p className="text-footnote text-ink-2">Add another group first: its categories need a group to move to.</p>
        ) : <p className="text-footnote text-ink-2">The group is empty.</p>}
        <Button variant="danger" className="w-full" icon={<TrashIcon size={18} />} disabled={change.busy || (count > 0 && !moveTo)}
                onClick={remove}>
          {confirm ? 'Tap again to delete the group' : 'Delete group'}
        </Button>
      </section>
      <ErrorText error={change.error} />
    </div>
  )
}

function CategoryEditor({ budgetId, category, groups, categories, onBack }: {
  budgetId: string; category: Category; groups: CategoryGroup[]; categories: Category[]; onBack: () => void
}) {
  const { notify } = useNotice()
  const change = useChange(budgetId)
  const [name, setName] = useState(category.name)
  const [groupId, setGroupId] = useState(category.group_id ?? '')
  const [hidden, setHidden] = useState(category.hidden)
  const [moveTo, setMoveTo] = useState('')
  const [confirm, setConfirm] = useState(false)
  const others = categories.filter((c) => c.id !== category.id)
  const changed = name.trim() !== category.name || (groupId || null) !== category.group_id || hidden !== category.hidden

  const save = () => {
    if (!name.trim()) return
    const target = groups.find((g) => g.id === groupId)
    const sortOrder = groupId && groupId !== category.group_id
      ? categories.filter((c) => c.group_id === groupId).length : undefined
    void change.run((db) => updateCategory(db, category.id, {
      name: name.trim(), hidden, ...(target && groupId !== category.group_id ? { groupId, sortOrder } : {}),
    })).then((ok) => {
      if (ok) { notify('Category saved.', 'success'); onBack() }
    })
  }
  const remove = () => {
    if (!confirm) return setConfirm(true)
    void change.run((db) => deleteCategory(db, category.id, moveTo || null)).then((ok) => {
      if (!ok) return setConfirm(false)
      const into = others.find((c) => c.id === moveTo)
      notify(into ? `${category.name} deleted; its money and rows are in ${into.name}.` : `${category.name} deleted.`, 'success')
      onBack()
    })
  }
  return (
    <div className="space-y-4">
      <BackButton onBack={onBack} />
      <Field label="Name">
        <input className={inputClass} value={name} maxLength={100} aria-label="Category name" onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="Group">
        <Select value={groupId} aria-label="Group" onChange={(e) => setGroupId(e.target.value)}>
          {category.group_id === null ? <option value="">Other</option> : null}
          {groups.map((g) => <option key={g.id} value={g.id}>{g.name}{g.hidden ? ' (hidden)' : ''}</option>)}
        </Select>
      </Field>
      <Check label="Hide this category" hint="It leaves the budget screen and keeps its money and rows; it still counts everywhere."
             checked={hidden} onChange={(e) => setHidden(e.target.checked)} />
      <Button variant="primary" className="w-full" disabled={change.busy || !changed || !name.trim()} onClick={save}>Save</Button>
      <section className="space-y-3 rounded-card border border-line p-4">
        <h3 className="text-body font-semibold">Delete category</h3>
        <Field label="Move its transactions and assignments to"
               hint="Every row, split line and month's assignment goes to the category you choose; then it is deleted.">
          <CategoryPicker categories={others} groups={groups} value={moveTo || null} label="Move its transactions and assignments to"
                          none="Nothing to move (it is empty)" onChange={(id) => { setMoveTo(id ?? ''); setConfirm(false) }} />
        </Field>
        <Button variant="danger" className="w-full" icon={<TrashIcon size={18} />} disabled={change.busy} onClick={remove}>
          {confirm ? 'Tap again to delete the category' : 'Delete category'}
        </Button>
      </section>
      <ErrorText error={change.error} />
    </div>
  )
}
