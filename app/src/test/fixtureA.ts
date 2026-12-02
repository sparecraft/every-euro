// February 2027 of budget-rules.md Fixture A (Example 4) as the server would send it: the
// numbers are the engine's, copied from the rules, not computed here.
import type { Assignment, Category, CategoryGroup, CategoryMonth, MonthSummary } from '../api/types'

export const BUDGET = 'budget-a'
export const groups: CategoryGroup[] = [
  { id: 'g-everyday', name: 'Everyday', sort_order: 0, hidden: false },
  { id: 'g-housing', name: 'Housing', sort_order: 1, hidden: false },
]
export const categories: Category[] = [
  { id: 'inflow', group_id: null, name: 'Inflow: Ready to Assign', is_inflow: true, hidden: false, sort_order: -1 },
  { id: 'groceries', group_id: 'g-everyday', name: 'Groceries', is_inflow: false, hidden: false, sort_order: 0 },
  { id: 'eating-out', group_id: 'g-everyday', name: 'Eating Out', is_inflow: false, hidden: false, sort_order: 1 },
  { id: 'fun', group_id: 'g-everyday', name: 'Fun', is_inflow: false, hidden: false, sort_order: 2 },
  { id: 'rent', group_id: 'g-housing', name: 'Rent', is_inflow: false, hidden: false, sort_order: 3 },
]
const cm = (category_id: string | null, assigned: number, activity: number, available: number): CategoryMonth => ({
  category_id, month: '2027-02-01', carry_in: available - assigned - activity, assigned, activity, available,
  needed: null, underfunded: null, progress: null, state: null,
})
export const categoryMonths: CategoryMonth[] = [
  cm(null, 0, 0, 0), cm('groceries', 30000, 0, 55450), cm('eating-out', 0, 0, 0), cm('fun', 10000, 0, 10000),
  cm('rent', 90000, 0, 90000),
]
export const assignments: Assignment[] = [
  { category_id: 'groceries', amount: 30000, version: 3 },
  { category_id: 'fun', amount: 10000, version: 1 },
  { category_id: 'rent', amount: 90000, version: 1 },
]
export const february: MonthSummary = {
  month: '2027-02-01', income: 210000, assigned_total: 130000, activity_total: 0, overspent: 0, l: 152000, a: 0, f: 0,
  rta: 152000, over_assigned_months: [],
}
