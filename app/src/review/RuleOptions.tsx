// "Always rename rows like this" (docs/bank-sync.md §5 step 4): an exact rule on the raw bank
// payee, with an optional category and auto-approval (§6). Shared by the review list's Rename
// and the register's edit form.
import type { Category, CategoryGroup } from '../api/types'
import { Check, Field } from '../components/ui'
import { CategoryPicker } from '../register/pickers'

export interface RuleChoice {
  always: boolean
  categoryId: string | null
  autoApprove: boolean
}

export function RuleOptions({ raw, value, onChange, categories, groups, canCategorise }: {
  /** the raw bank payee the rule matches */
  raw: string
  value: RuleChoice
  onChange: (next: RuleChoice) => void
  categories: Category[]
  groups: CategoryGroup[]
  /** an on-budget row: the rule may set a category */
  canCategorise: boolean
}) {
  return (
    <div className="space-y-3">
      <Check checked={value.always} label="Always rename rows like this"
             onChange={(e) => onChange({ ...value, always: e.target.checked })} />
      {value.always ? (
        <div className="space-y-3 rounded-card bg-sunken px-4 py-3">
          <p className="text-footnote text-ink-2">A rule for every row whose bank payee is exactly “{raw}”, now and in later imports.</p>
          {canCategorise ? (
            <>
              <Field label="Category for them (optional)">
                <CategoryPicker categories={categories} groups={groups} value={value.categoryId} label="Rule category"
                                onChange={(categoryId) => onChange({ ...value, categoryId, autoApprove: categoryId ? value.autoApprove : false })} />
              </Field>
              <Check checked={value.autoApprove} disabled={!value.categoryId} label="Approve them automatically"
                     onChange={(e) => onChange({ ...value, autoApprove: e.target.checked })} />
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
