// The category picker's rows as a pure function (pickerModel.ts): the pinned rows first, the
// groups in order with their categories, "Other" last; hidden categories (and those of a hidden
// group) out until shown, with "Show hidden (n)" counting the ones the search matches; typing
// matches a category's name or its group's, any case, any accent, emoji included; the highlight
// as she types prefers a category whose word starts with what she typed.
import { describe, expect, test } from 'vitest'
import type { Category, CategoryGroup } from '../api/types'
import {
  categoryPinned, choicesOf, fold, initialKey, labelOf, pickerRows, SPLIT_VALUE, stepKey, TOGGLE_KEY, typedKey, type PickerRow,
} from './pickerModel'

const groups: CategoryGroup[] = [
  { id: 'g-bills', name: 'Bills', sort_order: 0, hidden: false },
  { id: 'g-everyday', name: 'Everyday', sort_order: 1, hidden: false },
  { id: 'g-archive', name: 'Archive', sort_order: 2, hidden: true },
]
const cat = (id: string, group_id: string | null, name: string, hidden = false, is_inflow = false): Category =>
  ({ id, group_id, name, hidden, is_inflow, sort_order: 0 })
const categories: Category[] = [
  cat('inflow', null, 'Inflow: Ready to Assign', false, true),
  cat('rent', 'g-bills', '🏠 Rent'),
  cat('phone', 'g-bills', '📱 Phone & internet'),
  cat('insurance', 'g-bills', 'Car insurance'),
  cat('groceries', 'g-everyday', '🛒 Groceries'),
  cat('cafes', 'g-everyday', '☕ Cafés'),
  cat('golf', 'g-everyday', '⛳ Golf club', true),
  cat('old-car', 'g-archive', 'Old car'),
  cat('loose', null, 'Odds and ends'),
]
const pinned = categoryPinned(categories, { split: true })

/** The rows as short strings: "# Group", option labels (a hidden one marked), "[toggle n]". */
const shape = (rows: PickerRow[]) => rows.map((r) => r.kind === 'heading' ? `# ${r.label}`
  : r.kind === 'toggle' ? `[${r.showing ? 'hide' : `show ${r.count}`}]` : `${r.label}${r.hidden ? ' (hidden)' : ''}`)
const rows = (query = '', showHidden = false) => pickerRows({ categories, groups, pinned, query, showHidden })

describe('the rows', () => {
  test('pinned first (Split…, Uncategorised, Ready to Assign), then each group, "Other" last; hidden ones behind the toggle', () => {
    expect(shape(rows())).toEqual([
      'Split…', 'Uncategorised', 'Ready to Assign (income)',
      '# Bills', '🏠 Rent', '📱 Phone & internet', 'Car insurance',
      '# Everyday', '🛒 Groceries', '☕ Cafés',
      '# Other', 'Odds and ends',
      '[show 2]',
    ])
    expect(pinned.map((p) => p.value)).toEqual([SPLIT_VALUE, null, 'inflow'])
  })

  test('shown, a hidden category sits in its group with its mark, a hidden group with its heading; the toggle hides them again', () => {
    expect(shape(rows('', true))).toEqual([
      'Split…', 'Uncategorised', 'Ready to Assign (income)',
      '# Bills', '🏠 Rent', '📱 Phone & internet', 'Car insurance',
      '# Everyday', '🛒 Groceries', '☕ Cafés', '⛳ Golf club (hidden)',
      '# Archive', 'Old car (hidden)',
      '# Other', 'Odds and ends',
      '[hide]',
    ])
  })

  test('no toggle in a budget without hidden categories; "Split…" and Uncategorised only when asked for', () => {
    const visible = categories.filter((c) => !c.hidden && c.group_id !== 'g-archive')
    const plain = pickerRows({ categories: visible, groups, pinned: categoryPinned(visible) })
    expect(shape(plain)[0]).toBe('Uncategorised')
    expect(plain.some((r) => r.kind === 'toggle')).toBe(false)
    expect(categoryPinned(categories, { none: null }).map((p) => p.label)).toEqual(['Ready to Assign (income)'])
    expect(categoryPinned(categories, { none: 'Nothing to move' })[0]!.label).toBe('Nothing to move')
  })
})

describe('typing', () => {
  test('matches the name in any case and without accents: "CAFE" finds "Cafés"', () => {
    expect(shape(rows('CAFE'))).toEqual(['# Everyday', '☕ Cafés'])
    expect(fold('Cafés Éireann’s')).toBe("cafes eireann's")
  })

  test('a group\'s name finds its categories; every word must match somewhere ("every gro")', () => {
    expect(shape(rows('everyday'))).toEqual(['# Everyday', '🛒 Groceries', '☕ Cafés', '[show 1]'])
    expect(shape(rows('every gro'))).toEqual(['# Everyday', '🛒 Groceries'])
    expect(shape(rows('bills ins'))).toEqual(['# Bills', 'Car insurance'])
  })

  test('an emoji is part of the name', () => {
    expect(shape(rows('🛒'))).toEqual(['# Everyday', '🛒 Groceries'])
  })

  test('the pinned rows are found by their words too', () => {
    expect(shape(rows('split'))).toEqual(['Split…'])
    expect(shape(rows('uncat'))).toEqual(['Uncategorised'])
    expect(shape(rows('income'))).toEqual(['Ready to Assign (income)'])
    expect(shape(rows('inflow'))).toEqual(['Ready to Assign (income)'])
  })

  test('the toggle counts only the hidden categories that match; nothing matching leaves no option', () => {
    expect(shape(rows('golf'))).toEqual(['[show 1]'])
    expect(shape(rows('golf', true))).toEqual(['# Everyday', '⛳ Golf club (hidden)', '[hide]'])
    expect(shape(rows('zzz'))).toEqual([])
    expect(shape(rows('zzz', true))).toEqual(['[hide]'])
  })

  test('the highlight as she types: a category with a word starting so, before a pinned row that also matches', () => {
    // "in" is in "Ready to Assign (income)", "Phone & internet", "Car insurance"
    expect(typedKey(rows('in'), 'in')).toBe('cat:phone')
    expect(typedKey(rows('ins'), 'ins')).toBe('cat:insurance')
    // only a pinned row matches: that one
    expect(typedKey(rows('split'), 'split')).toBe(`pin:${SPLIT_VALUE}`)
    // a group's name: its first category
    expect(typedKey(rows('every'), 'every')).toBe('cat:groceries')
    // a hidden one only: the toggle
    expect(typedKey(rows('golf'), 'golf')).toBe(TOGGLE_KEY)
  })
})

describe('moving through the list', () => {
  test('the current value is highlighted when it opens, else the first row', () => {
    expect(initialKey(rows(), 'cafes')).toBe('cat:cafes')
    expect(initialKey(rows(), null)).toBe('pin:')
    expect(initialKey(rows(), 'golf')).toBe(`pin:${SPLIT_VALUE}`)
  })

  test('the arrows step through options and the toggle, never the headings, and stop at both ends', () => {
    const r = rows()
    expect(choicesOf(r).some((c) => (c as PickerRow).kind === 'heading')).toBe(false)
    expect(stepKey(r, 'pin:inflow', 1)).toBe('cat:rent')
    expect(stepKey(r, 'cat:insurance', 1)).toBe('cat:groceries')
    expect(stepKey(r, `pin:${SPLIT_VALUE}`, -1)).toBe(`pin:${SPLIT_VALUE}`)
    expect(stepKey(r, 'cat:loose', 1)).toBe(TOGGLE_KEY)
    expect(stepKey(r, TOGGLE_KEY, 8)).toBe(TOGGLE_KEY)
    expect(stepKey(r, null, 1)).toBe(`pin:${SPLIT_VALUE}`)
    expect(stepKey(r, null, -1)).toBe(TOGGLE_KEY)
    expect(stepKey([], null, 1)).toBe(null)
  })
})

describe('what the field says', () => {
  test('a pinned row\'s label, a category\'s name (a hidden one too, without its mark), or nothing for an unknown value', () => {
    expect(labelOf(null, categories, pinned)).toBe('Uncategorised')
    expect(labelOf('inflow', categories, pinned)).toBe('Ready to Assign (income)')
    expect(labelOf('golf', categories, pinned)).toBe('⛳ Golf club')
    expect(labelOf('gone', categories, pinned)).toBe(null)
    expect(labelOf(null, categories, [])).toBe(null)
  })
})
