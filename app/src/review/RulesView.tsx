// The budget's payee rules (docs/bank-sync.md §5–§6): what each matches on the bank's payee text,
// the payee and category it gives, whether it approves, its priority and how often it hit. A rule
// is edited (priority, category, auto-approval) or deleted here; a new one comes from "Always
// rename rows like this" or "Add a rule". After a change the rules run again over the rows
// still waiting for approval (apply_rules); approved rows are never changed.
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { budgetKeys, fetchCategories, fetchGroups } from '../api/budget'
import { useDb } from '../api/db'
import { fetchPayees, registerKeys } from '../api/register'
import {
  addRule, applyRules, deleteRule, fetchRules, KIND_LABELS, rulesKeys, updateRule, type MatchKind, type NewRule, type PayeeRule,
  type RulePatch,
} from '../api/rules'
import type { Category, CategoryGroup, Payee } from '../api/types'
import { ChevronRight, PlusIcon, RefreshIcon, RulesIcon } from '../components/icons'
import {
  Button, Card, Check, EmptyState, ErrorText, Field, inputClass, LoadError, Loading, PageHeader, Select, Sheet, useNotice,
} from '../components/ui'
import { CategoryPicker } from '../register/pickers'
import { useBudgetWrite } from '../register/useRegister'

const rowsChanged = (n: number) => (n === 0 ? 'no waiting row changed' : `${n} waiting row${n === 1 ? '' : 's'} changed`)

export function RulesView({ budgetId }: { budgetId: string }) {
  const db = useDb()
  const { notify } = useNotice()
  const rules = useQuery({ queryKey: rulesKeys.list(budgetId), queryFn: () => fetchRules(db, budgetId) })
  const payees = useQuery({ queryKey: registerKeys.payees(budgetId), queryFn: () => fetchPayees(db, budgetId) })
  const categories = useQuery({ queryKey: budgetKeys.categories(budgetId), queryFn: () => fetchCategories(db, budgetId) })
  const groups = useQuery({ queryKey: budgetKeys.groups(budgetId), queryFn: () => fetchGroups(db, budgetId) })
  const [editing, setEditing] = useState<PayeeRule | null>(null)
  const [adding, setAdding] = useState(false)
  const rerun = useBudgetWrite(budgetId, (d, _: null) => applyRules(d, budgetId))

  const all = [rules, payees, categories, groups]
  if (all.some((q) => q.isPending)) return <Loading rows={5} />
  const error = all.find((q) => q.error)?.error
  if (error) return <LoadError error={error} />
  const payeeName = new Map((payees.data ?? []).map((p) => [p.id, p.name]))
  const categoryName = new Map((categories.data ?? []).map((c) => [c.id, c.is_inflow ? 'Ready to Assign (income)' : c.name]))
  const list = rules.data ?? []
  const shared = { budgetId, categories: categories.data ?? [], groups: groups.data ?? [] }

  return (
    <div className="max-w-3xl">
      <PageHeader title="Rules"
                  subtitle="Each rule looks at the bank’s payee text. Exact rules are tried first, then “starts with”, then patterns; a lower priority goes first. The first match names the payee and may set the category and approve the row."
      />
      <div className="mb-4 flex flex-wrap gap-2">
        <Button variant="primary" icon={<PlusIcon size={18} />} onClick={() => setAdding(true)}>Add a rule</Button>
        <Button icon={<RefreshIcon size={18} />} disabled={rerun.isPending} onClick={() => rerun.mutate(null, {
          onSuccess: (n) => notify(`Rules applied: ${rowsChanged(n)}.`, 'success'),
        })}>Apply rules</Button>
      </div>

      {list.length === 0 ? (
        <Card>
          <EmptyState icon={<RulesIcon size={26} />} title="No rules yet">
            Rename a payee on the review list with “Always rename rows like this” to make one, or add one here.
          </EmptyState>
        </Card>
      ) : (
        <ul className="divide-y divide-line overflow-hidden rounded-card bg-surface shadow-card">
          {list.map((r) => (
            <li key={r.id}>
              <button type="button" className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-sunken"
                      aria-label={`Rule ${r.pattern}`} onClick={() => setEditing(r)}>
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="rounded-full bg-sunken px-2 py-0.5 text-caption font-semibold text-ink-2">{KIND_LABELS[r.match_kind]}</span>
                    <code className="rounded-md bg-accent-soft px-1.5 py-0.5 font-mono text-footnote break-all text-accent-ink">{r.pattern}</code>
                    <span aria-hidden="true" className="text-muted">→</span>
                    <span className="text-body font-semibold">{payeeName.get(r.payee_id) ?? 'a payee'}</span>
                  </span>
                  <span className="mt-1 block text-footnote text-ink-2">
                    {r.category_id ? categoryName.get(r.category_id) ?? 'a deleted category' : 'no category'}
                    {r.auto_approve ? ' · approves' : ''} · priority {r.priority} · {r.hits} {r.hits === 1 ? 'hit' : 'hits'}
                  </span>
                </span>
                <ChevronRight size={18} className="shrink-0 text-muted" />
              </button>
            </li>
          ))}
        </ul>
      )}

      {editing ? (
        <EditRuleSheet {...shared} rule={editing} payee={payeeName.get(editing.payee_id) ?? ''} onClose={() => setEditing(null)} />
      ) : null}
      {adding ? <AddRuleSheet {...shared} payees={payees.data ?? []} onClose={() => setAdding(false)} /> : null}
    </div>
  )
}

function EditRuleSheet({ budgetId, rule, payee, categories, groups, onClose }: {
  budgetId: string; rule: PayeeRule; payee: string; categories: Category[]; groups: CategoryGroup[]; onClose: () => void
}) {
  const { notify } = useNotice()
  const [priority, setPriority] = useState(String(rule.priority))
  const [categoryId, setCategoryId] = useState(rule.category_id)
  const [autoApprove, setAutoApprove] = useState(rule.auto_approve)
  // a rule may approve without a category (Claude's add_payee_alias allows it): kept unless changed here
  const [autoTouched, setAutoTouched] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const save = useBudgetWrite(budgetId, async (d, patch: RulePatch) => {
    await updateRule(d, rule.id, patch)
    return applyRules(d, budgetId)
  })
  const remove = useBudgetWrite(budgetId, (d, _: null) => deleteRule(d, rule.id))
  function submit() {
    const p = priority.trim()
    if (!/^-?\d+$/.test(p) || Math.abs(Number(p)) > 1_000_000) return setError('Priority is a whole number; lower runs first.')
    save.mutate({
      priority: Number(p), category_id: categoryId, auto_approve: autoTouched ? autoApprove && categoryId !== null : rule.auto_approve,
    }, {
      onSuccess: (n) => {
        notify(`Rule saved; ${rowsChanged(n)}.`, 'success')
        onClose()
      },
    })
  }
  return (
    <Sheet title="Edit rule" onClose={onClose}>
      <div className="space-y-4">
        <p className="rounded-card bg-sunken px-4 py-3 text-body">
          Bank payee {KIND_LABELS[rule.match_kind]} <code className="font-mono break-all text-accent-ink">{rule.pattern}</code> → <span className="font-semibold">{payee}</span>
        </p>
        <Field label="Priority" hint="Lower runs first among rules of the same kind.">
          <input className={`${inputClass} num`} inputMode="numeric" value={priority} onChange={(e) => setPriority(e.target.value)} aria-label="Priority" />
        </Field>
        <Field label="Category" hint="Only for rows in on-budget accounts.">
          <CategoryPicker categories={categories} groups={groups} value={categoryId} label="Rule category"
                          onChange={(id) => {
                            setCategoryId(id)
                            if (!id && autoApprove) { setAutoApprove(false); setAutoTouched(true) }
                          }} />
        </Field>
        <Check checked={autoApprove} disabled={!categoryId && !autoApprove} label="Approve them automatically"
               onChange={(e) => { setAutoApprove(e.target.checked); setAutoTouched(true) }} />
        <ErrorText error={error} />
        <Button variant="primary" size="lg" className="w-full" disabled={save.isPending || remove.isPending} onClick={submit}>Save</Button>
        <Button variant="ghost" className="w-full text-negative hover:text-negative" disabled={save.isPending || remove.isPending}
                onClick={() => (confirmDelete ? remove.mutate(null, { onSuccess: onClose }) : setConfirmDelete(true))}>
          {confirmDelete ? 'Tap again to delete the rule' : 'Delete rule'}
        </Button>
        <p className="text-caption text-ink-2">Deleting a rule leaves the rows it already renamed as they are.</p>
      </div>
    </Sheet>
  )
}

function AddRuleSheet({ budgetId, payees, categories, groups, onClose }: {
  budgetId: string; payees: Payee[]; categories: Category[]; groups: CategoryGroup[]; onClose: () => void
}) {
  const { notify } = useNotice()
  const [pattern, setPattern] = useState('')
  const [kind, setKind] = useState<MatchKind>('prefix')
  const [payee, setPayee] = useState('')
  const [categoryId, setCategoryId] = useState<string | null>(null)
  const [autoApprove, setAutoApprove] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const save = useBudgetWrite(budgetId, async (d, r: NewRule) => {
    await addRule(d, r)
    return applyRules(d, budgetId)
  })
  function submit() {
    if (!pattern.trim()) return setError('Enter the bank’s payee text the rule looks for.')
    if (!payee.trim()) return setError('Name the payee these rows get.')
    save.mutate({
      budgetId, pattern: pattern.trim(), kind, payee: payee.trim(), categoryId, autoApprove: autoApprove && categoryId !== null,
    }, {
      onSuccess: (n) => {
        notify(`Rule added; ${rowsChanged(n)}.`, 'success')
        onClose()
      },
    })
  }
  return (
    <Sheet title="Add a rule" onClose={onClose}>
      <div className="space-y-4">
        <Field label="When the bank payee">
          <Select value={kind} onChange={(e) => setKind(e.target.value as MatchKind)} aria-label="Match">
            {(['exact', 'prefix', 'regex'] as const).map((k) => <option key={k} value={k}>{KIND_LABELS[k]}</option>)}
          </Select>
        </Field>
        <Field label="Bank payee text" hint="Capitals and spacing do not matter.">
          <input className={`${inputClass} font-mono`} value={pattern} onChange={(e) => setPattern(e.target.value)} aria-label="Bank payee text"
                 autoCapitalize="characters" />
        </Field>
        <Field label="Payee">
          <input className={inputClass} list="rule-payees" value={payee} onChange={(e) => setPayee(e.target.value)} aria-label="Payee" />
          <datalist id="rule-payees">{payees.map((p) => <option key={p.id} value={p.name} />)}</datalist>
        </Field>
        <Field label="Category (optional)" hint="Only for rows in on-budget accounts.">
          <CategoryPicker categories={categories} groups={groups} value={categoryId} label="Rule category"
                          onChange={(id) => { setCategoryId(id); if (!id) setAutoApprove(false) }} />
        </Field>
        <Check checked={autoApprove} disabled={!categoryId} label="Approve them automatically"
               onChange={(e) => setAutoApprove(e.target.checked)} />
        <ErrorText error={error} />
        <Button variant="primary" size="lg" className="w-full" disabled={save.isPending} onClick={submit}>Add rule</Button>
      </div>
    </Sheet>
  )
}
