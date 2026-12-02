// The Categories filter of the spending reports (after YNAB's Reflect): which categories Spending
// breakdown, Spending trends and Income v expense's expenses count. The choice is a set of category
// ids, or every category (null), and lives in the address (search.ts, ?cats=…) so it survives a
// reload and is shared by the three reports. The list offered is the budget's own: groups and
// categories in their sort order, hidden ones only while the report counts hidden categories.
// Pure: the screens (CategoryFilter.tsx) and the tests use the same functions.
import type { TrendRow } from '../api/reports'
import type { Category, CategoryGroup } from '../api/types'
import { NO_GROUP } from './model'

/** null: every category; else the ids counted. */
export type Selection = ReadonlySet<string> | null

export interface FilterCategory {
  id: string
  name: string
  /** hidden itself or in a hidden group, as the budget screen counts it */
  hidden: boolean
}

export interface FilterGroup {
  key: string
  name: string
  hidden: boolean
  categories: FilterCategory[]
}

/**
 * The categories a report can count, grouped as on the budget screen. Inflow is not spending and
 * is left out. A category the reports read but the budget's list does not have (only while one of
 * the two is still loading) joins its group by name, so it can be chosen like any other.
 */
export function filterGroups(categories: Category[], groups: CategoryGroup[], rows: TrendRow[] = []): FilterGroup[] {
  const out = new Map<string, FilterGroup>()
  for (const g of [...groups].sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name))) {
    out.set(g.id, { key: g.id, name: g.name, hidden: g.hidden, categories: [] })
  }
  const loose = (name: string): FilterGroup => {
    const named = [...out.values()].find((g) => g.name === name)
    if (named) return named
    const g: FilterGroup = { key: `name:${name}`, name, hidden: false, categories: [] }
    out.set(g.key, g)
    return g
  }
  const seen = new Set<string>()
  for (const c of [...categories].sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name))) {
    if (c.is_inflow) continue
    const g = (c.group_id !== null ? out.get(c.group_id) : undefined) ?? loose(NO_GROUP)
    g.categories.push({ id: c.id, name: c.name, hidden: c.hidden || g.hidden })
    seen.add(c.id)
  }
  for (const r of rows) {
    if (seen.has(r.category_id)) continue
    seen.add(r.category_id)
    const g = loose(r.group_name ?? NO_GROUP)
    g.categories.push({ id: r.category_id, name: r.category_name, hidden: r.hidden || g.hidden })
  }
  // No group last, as the reports' own lists put a missing group after the named ones
  const list = [...out.values()].filter((g) => g.categories.length > 0)
  return [...list.filter((g) => g.name !== NO_GROUP), ...list.filter((g) => g.name === NO_GROUP)]
}

export function idsOf(groups: FilterGroup[]): string[] {
  return groups.flatMap((g) => g.categories.map((c) => c.id))
}

/** The groups as offered: without the hidden categories (and groups left empty) unless they count. */
export function listable(groups: FilterGroup[], hidden: boolean): FilterGroup[] {
  if (hidden) return groups
  return groups.map((g) => ({ ...g, categories: g.categories.filter((c) => !c.hidden) })).filter((g) => g.categories.length > 0)
}

/** For matching: no accents, no case ("Café" finds "cafe", "CAFÉ" and "café"). */
export function fold(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
}

/**
 * The groups that match a search: a group whose name matches with all its categories, else only
 * its categories whose names match. An empty search matches everything.
 */
export function searchGroups(groups: FilterGroup[], query: string): FilterGroup[] {
  const q = fold(query.trim())
  if (!q) return groups
  return groups.flatMap((g) => {
    if (fold(g.name).includes(q)) return [g]
    const categories = g.categories.filter((c) => fold(c.name).includes(q))
    return categories.length > 0 ? [{ ...g, categories }] : []
  })
}

export const isOn = (selection: Selection, id: string) => selection === null || selection.has(id)

/** A group's box: every one of the categories shown under it chosen, some, or none. */
export function groupState(categories: FilterCategory[], selection: Selection): 'all' | 'some' | 'none' {
  const on = categories.filter((c) => isOn(selection, c.id)).length
  return on === 0 ? 'none' : on === categories.length ? 'all' : 'some'
}

/** The choice with these categories in or out; back to every category once all of `universe` are in. */
export function setMany(selection: Selection, ids: string[], on: boolean, universe: string[]): Selection {
  const next = new Set(selection ?? universe)
  for (const id of ids) {
    if (on) next.add(id)
    else next.delete(id)
  }
  return universe.every((id) => next.has(id)) ? null : next
}

/** How many of the categories offered are chosen. */
export function countOf(selection: Selection, offered: string[]): { on: number; of: number } {
  return { on: offered.filter((id) => isOn(selection, id)).length, of: offered.length }
}

/** The categories counted are fewer than those offered: the reports say so. */
export function narrows(selection: Selection, offered: string[]): boolean {
  const { on, of } = countOf(selection, offered)
  return on < of
}

/** "All categories", "12 of 48", "No categories": the filter button's words. */
export function filterLabel(selection: Selection, offered: string[]): string {
  const { on, of } = countOf(selection, offered)
  if (on === of) return 'All categories'
  if (on === 0) return 'No categories'
  return `${on} of ${of}`
}

/** "12 categories", "1 category", "no categories": under a figure that counts only some. */
export function categoriesNote(count: number): string {
  return count === 0 ? 'no categories' : `${count} ${count === 1 ? 'category' : 'categories'}`
}

// The address ------------------------------------------------------------------------------------

/**
 * The choice an address names, among the categories there are. A category that no longer exists is
 * dropped without a word; a list of which none exists any more counts every category.
 */
export function decodeSelection(param: string | undefined, universe: string[]): Selection {
  if (param === undefined || param === 'all') return null
  if (param === 'none') return new Set()
  const except = param.startsWith('-')
  const ids = new Set((except ? param.slice(1) : param).split(/[.,]/))
  const known = universe.filter((id) => ids.has(id))
  if (except) return known.length === 0 ? null : new Set(universe.filter((id) => !ids.has(id)))
  return known.length === 0 ? null : new Set(known)
}

/**
 * The address's words for a choice: nothing for every category, `none`, or the shorter of the ids
 * counted (`a.b`) and the ids left out (`-c.d`), in the budget's order.
 */
export function encodeSelection(selection: Selection, universe: string[]): string | undefined {
  if (selection === null || universe.every((id) => selection.has(id))) return undefined
  const on = universe.filter((id) => selection.has(id))
  if (on.length === 0) return 'none'
  const off = universe.filter((id) => !selection.has(id))
  const only = on.join('.')
  const except = `-${off.join('.')}`
  return except.length < only.length ? except : only
}
