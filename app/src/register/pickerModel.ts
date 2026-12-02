// What a category picker offers, as a pure function of the categories, their groups, what is
// typed and whether hidden categories are shown, so the desktop popover and the phone sheet
// (pickers.tsx) list the same rows in the same order:
//   pinned    at the top, in the order given: "Split…", Uncategorised, "Ready to Assign (income)"
//             (or, in Move money, Ready to Assign); typing filters them too
//   groups    each group's heading, then its categories; categories without a known group under
//             "Other" at the end; the inflow category is never in a group (it is pinned)
//   toggle    "Show hidden (n)" at the bottom while hidden categories match, "Hide hidden" once
//             they are shown; a hidden category (or one in a hidden group) is left out until then,
//             and carries its "(hidden)" mark only in that revealed state
// Typing matches every word of the query somewhere in the category's name or its group's name,
// ignoring case and accents ("cafe" finds "Café"), so "everyday gro" narrows to Groceries in
// Everyday; an emoji in a name stays part of it and can be typed too.
import type { Category, CategoryGroup } from '../api/types'

/** The value of the "Split…" entry; a category id (a uuid) never is. */
export const SPLIT_VALUE = '__split__'
/** The key of the "Show hidden" / "Hide hidden" row. */
export const TOGGLE_KEY = 'toggle:hidden'

/** A row at the top of a picker, above the groups. */
export interface Pinned {
  /** what choosing it gives: a category id, null (Uncategorised, or nothing), SPLIT_VALUE or another token */
  value: string | null
  label: string
  /** more words it is found by ("income", "inflow") */
  keywords?: string
}

/** What a picker needs of a category (a budget line in Move money has the same). */
export type PickerCategory = Pick<Category, 'id' | 'name' | 'group_id' | 'hidden'> & { is_inflow?: boolean }

export type PickerRow =
  | { kind: 'option'; key: string; value: string | null; label: string; group: string | null; hidden: boolean; pinned: boolean }
  | { kind: 'heading'; key: string; label: string }
  | { kind: 'toggle'; key: typeof TOGGLE_KEY; count: number; showing: boolean }

export type PickerChoice = Exclude<PickerRow, { kind: 'heading' }>

export interface PickerInput {
  categories: PickerCategory[]
  groups: CategoryGroup[]
  pinned?: Pinned[]
  query?: string
  showHidden?: boolean
}

/** Lower case without accents (NFD with the combining marks taken out) and with straight apostrophes. */
export function fold(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').replace(/[’‘]/g, "'").toLowerCase()
}

const wordsOf = (query: string) => fold(query).split(/\s+/).filter(Boolean)
const found = (words: string[], ...hay: (string | null | undefined)[]) => {
  const text = fold(hay.filter(Boolean).join(' '))
  return words.every((w) => text.includes(w))
}

/** The key of the option for a value. */
export const optionKey = (pinned: boolean, value: string | null) => (pinned ? `pin:${value ?? ''}` : `cat:${value ?? ''}`)

export function pickerRows({ categories, groups, pinned = [], query = '', showHidden = false }: PickerInput): PickerRow[] {
  const words = wordsOf(query)
  const out: PickerRow[] = []
  for (const p of pinned) {
    if (words.length === 0 || found(words, p.label, p.keywords)) {
      out.push({ kind: 'option', key: optionKey(true, p.value), value: p.value, label: p.label, group: null, hidden: false, pinned: true })
    }
  }
  const known = new Set(groups.map((g) => g.id))
  const hiddenGroups = new Set(groups.filter((g) => g.hidden).map((g) => g.id))
  const isHidden = (c: PickerCategory) => c.hidden || (c.group_id !== null && hiddenGroups.has(c.group_id))
  const plain = categories.filter((c) => !c.is_inflow)
  const blocks = [
    ...groups.map((g) => ({ id: g.id, name: g.name, list: plain.filter((c) => c.group_id === g.id) })),
    { id: 'other', name: 'Other', list: plain.filter((c) => c.group_id === null || !known.has(c.group_id)) },
  ]
  let hiddenMatching = 0
  for (const b of blocks) {
    const matching = words.length === 0 ? b.list : b.list.filter((c) => found(words, c.name, b.name))
    hiddenMatching += matching.filter(isHidden).length
    const shown = showHidden ? matching : matching.filter((c) => !isHidden(c))
    if (shown.length === 0) continue
    out.push({ kind: 'heading', key: `group:${b.id}`, label: b.name })
    for (const c of shown) {
      out.push({ kind: 'option', key: optionKey(false, c.id), value: c.id, label: c.name, group: b.name, hidden: isHidden(c), pinned: false })
    }
  }
  if (hiddenMatching > 0 || showHidden) out.push({ kind: 'toggle', key: TOGGLE_KEY, count: hiddenMatching, showing: showHidden })
  return out
}

/** The rows the keyboard moves through and a tap or Enter chooses: options and the toggle. */
export function choicesOf(rows: PickerRow[]): PickerChoice[] {
  return rows.filter((r): r is PickerChoice => r.kind !== 'heading')
}

/** Whether any category option is listed (an empty search says "No category matches"). */
export const anyOption = (rows: PickerRow[]) => rows.some((r) => r.kind === 'option')

/** The row highlighted when the list opens: the current value's, else the first. */
export function initialKey(rows: PickerRow[], value: string | null | undefined): string | null {
  const choices = choicesOf(rows)
  if (value !== undefined) {
    const current = choices.find((r) => r.kind === 'option' && r.value === value)
    if (current) return current.key
  }
  return choices[0]?.key ?? null
}

/**
 * The row highlighted as she types (Enter chooses it): a category whose name or group has a word
 * starting with what she typed, else the first category listed, else the first row (a pinned one
 * or the toggle), so "in" goes to "Phone & internet" rather than "Ready to Assign (income)".
 */
export function typedKey(rows: PickerRow[], query: string): string | null {
  const first = wordsOf(query)[0]
  const options = rows.filter((r): r is PickerRow & { kind: 'option' } => r.kind === 'option' && !r.pinned)
  const starts = (text: string | null) => first !== undefined && fold(text ?? '').split(/[^\p{L}\p{N}']+/u).some((w) => w.startsWith(first))
  const best = options.find((r) => starts(r.label)) ?? options.find((r) => starts(r.group)) ?? options[0]
  return best?.key ?? choicesOf(rows)[0]?.key ?? null
}

/** The key `step` choices away from `key` (clamped at both ends); from nothing, the first or last. */
export function stepKey(rows: PickerRow[], key: string | null, step: number): string | null {
  const choices = choicesOf(rows)
  if (choices.length === 0) return null
  const i = choices.findIndex((r) => r.key === key)
  const next = i < 0 ? (step > 0 ? 0 : choices.length - 1) : Math.max(0, Math.min(choices.length - 1, i + step))
  return choices[next]!.key
}

/**
 * The category picker's pinned rows: "Split…" first where the row can be split, then
 * Uncategorised (`none` renames it, null leaves it out), then "Ready to Assign (income)" when the
 * budget has its inflow category.
 */
export function categoryPinned(categories: PickerCategory[], { split = false, none = 'Uncategorised' }:
  { split?: boolean; none?: string | null } = {}): Pinned[] {
  const inflow = categories.find((c) => c.is_inflow)
  const out: Pinned[] = []
  if (split) out.push({ value: SPLIT_VALUE, label: 'Split…' })
  if (none !== null) out.push({ value: null, label: none })
  if (inflow) out.push({ value: inflow.id, label: 'Ready to Assign (income)', keywords: `inflow ${inflow.name}` })
  return out
}

/** What a picker's field says for its value: the pinned row's label or the category's name (a hidden one too); null when unknown. */
export function labelOf(value: string | null, categories: PickerCategory[], pinned: Pinned[]): string | null {
  const p = pinned.find((x) => x.value === value)
  if (p) return p.label
  if (value === null) return null
  return categories.find((c) => c.id === value)?.name ?? null
}
