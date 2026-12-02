// The Categories filter's model: the list offered (the budget's order, hidden ones with the hidden
// toggle), the search (accents and case ignored, a group's name brings its categories), the group
// boxes (all, some, none), the words on the button, and the address: the shorter of the ids
// counted and the ids left out, a category that no longer exists dropped without a word. Every
// name and id is invented.
import { afterEach, describe, expect, test } from 'vitest'
import type { TrendRow } from '../api/reports'
import type { Category, CategoryGroup } from '../api/types'
import {
  categoriesNote, countOf, decodeSelection, encodeSelection, filterGroups, filterLabel, fold, groupState, idsOf, listable, narrows,
  searchGroups, setMany, type Selection,
} from './categorySelection'
import { catsSearch, recallCats, rememberCats, reportSearch } from './search'

const group = (id: string, name: string, sort_order: number, hidden = false): CategoryGroup => ({ id, name, sort_order, hidden })
const cat = (id: string, group_id: string | null, name: string, sort_order: number, hidden = false, is_inflow = false): Category =>
  ({ id, group_id, name, sort_order, hidden, is_inflow })

const groups = [group('g-fun', 'Fun', 3), group('g-bills', 'Bills', 1), group('g-day', 'Everyday', 2), group('g-old', 'Old hobbies', 4, true)]
const categories = [
  cat('inflow', null, 'Inflow: Ready to Assign', -1, false, true),
  cat('power', 'g-bills', '⚡ Electricity', 2),
  cat('rent', 'g-bills', '🏠 Rent', 1),
  cat('food', 'g-day', '🛒 Groceries', 1),
  cat('cafe', 'g-day', '☕ Café', 2),
  cat('golf', 'g-fun', '⛳ Golf club (old)', 1, true),
  cat('gifts', 'g-fun', '🎁 Gifts', 2),
  cat('pony', 'g-old', 'Pony club', 1),
  cat('loose', null, 'Odds and ends', 1),
]
const all = filterGroups(categories, groups)
const universe = idsOf(all)

describe('the list offered', () => {
  test('groups and categories in the budget order, Inflow left out, No group last; a hidden group hides its categories', () => {
    expect(all.map((g) => [g.name, g.categories.map((c) => c.id)])).toEqual([
      ['Bills', ['rent', 'power']], ['Everyday', ['food', 'cafe']], ['Fun', ['golf', 'gifts']], ['Old hobbies', ['pony']],
      ['No group', ['loose']],
    ])
    expect(all.find((g) => g.name === 'Old hobbies')!.categories[0]!.hidden).toBe(true)
    expect(universe).toHaveLength(9 - 1)
  })

  test('hidden categories (and groups left empty) only with the hidden toggle on', () => {
    expect(idsOf(listable(all, false))).toEqual(['rent', 'power', 'food', 'cafe', 'gifts', 'loose'])
    expect(listable(all, false).map((g) => g.name)).not.toContain('Old hobbies')
    expect(idsOf(listable(all, true))).toEqual(universe)
  })

  test('a category the reports read but the list has not got yet joins its group by name', () => {
    const row: TrendRow = { category_id: 'new', category_name: 'New thing', group_name: 'Fun', hidden: false, month: '2026-10-01', activity: -100 }
    const stray: TrendRow = { ...row, category_id: 'stray', category_name: 'Stray', group_name: 'Elsewhere' }
    const list = filterGroups(categories, groups, [row, stray, { ...row, category_id: 'rent' }])
    expect(list.find((g) => g.name === 'Fun')!.categories.map((c) => c.id)).toEqual(['golf', 'gifts', 'new'])
    expect(list.find((g) => g.name === 'Elsewhere')!.categories.map((c) => c.id)).toEqual(['stray'])
    expect(list.at(-1)!.name).toBe('No group')
  })
})

describe('the search', () => {
  test('no accents and no case: "cafe" finds "Café", "CAFÉ" finds it too', () => {
    expect(fold('☕ CAFÉ')).toBe('☕ cafe')
    expect(idsOf(searchGroups(all, 'cafe'))).toEqual(['cafe'])
    expect(idsOf(searchGroups(all, 'CAFÉ'))).toEqual(['cafe'])
    expect(idsOf(searchGroups(all, '  ren '))).toEqual(['rent'])
  })

  test("a group's name brings all its categories; else only the categories that match", () => {
    expect(searchGroups(all, 'every').map((g) => [g.name, g.categories.length])).toEqual([['Everyday', 2]])
    expect(searchGroups(all, 'club').map((g) => [g.name, g.categories.map((c) => c.id)])).toEqual([['Fun', ['golf']], ['Old hobbies', ['pony']]])
    expect(searchGroups(all, 'zzz')).toEqual([])
    expect(searchGroups(all, '')).toBe(all)
  })
})

describe('choosing', () => {
  test("a group's box: all, some or none of the categories shown under it", () => {
    const bills = all[0]!.categories
    expect(groupState(bills, null)).toBe('all')
    expect(groupState(bills, new Set(['rent']))).toBe('some')
    expect(groupState(bills, new Set(['food']))).toBe('none')
    // while a search shows only Rent, the box speaks for Rent
    expect(groupState(searchGroups(all, 'rent')[0]!.categories, new Set(['rent']))).toBe('all')
  })

  test('taking categories out and putting them back; every one back is every category again', () => {
    let s: Selection = setMany(null, ['rent', 'power'], false, universe)
    expect([...s!].sort()).toEqual(universe.filter((id) => id !== 'rent' && id !== 'power').sort())
    s = setMany(s, ['rent'], true, universe)
    expect(s!.has('rent')).toBe(true)
    expect(setMany(s, ['power'], true, universe)).toBe(null)
    expect(setMany(new Set(), ['food'], true, universe)).toEqual(new Set(['food']))
  })

  test('the words: All categories, 12 of 48, No categories; hidden ones count only when offered', () => {
    const shown = idsOf(listable(all, false))
    expect(filterLabel(null, shown)).toBe('All categories')
    expect(filterLabel(new Set(['food', 'cafe']), shown)).toBe('2 of 6')
    expect(filterLabel(new Set(), shown)).toBe('No categories')
    // every category but a hidden one: nothing is left out of what is counted while hidden ones are not
    const noGolf = setMany(null, ['golf'], false, universe)
    expect(filterLabel(noGolf, shown)).toBe('All categories')
    expect(narrows(noGolf, shown)).toBe(false)
    expect(narrows(noGolf, universe)).toBe(true)
    expect(countOf(noGolf, universe)).toEqual({ on: 7, of: 8 })
    expect([categoriesNote(12), categoriesNote(1), categoriesNote(0)]).toEqual(['12 categories', '1 category', 'no categories'])
  })
})

describe('the address', () => {
  test('every category writes nothing; none writes none', () => {
    expect(encodeSelection(null, universe)).toBe(undefined)
    expect(encodeSelection(new Set(universe), universe)).toBe(undefined)
    expect(encodeSelection(new Set(), universe)).toBe('none')
    expect(decodeSelection(undefined, universe)).toBe(null)
    expect(decodeSelection('all', universe)).toBe(null)
    expect(decodeSelection('none', universe)).toEqual(new Set())
  })

  test('the shorter of the ids counted (a.b) and the ids left out (-a.b), in the budget order', () => {
    expect(encodeSelection(new Set(['food', 'rent']), universe)).toBe('rent.food')
    expect(encodeSelection(setMany(null, ['gifts', 'power'], false, universe), universe)).toBe('-power.gifts')
    for (const s of [new Set(['food', 'rent']), setMany(null, ['gifts', 'power'], false, universe)!, new Set(['cafe'])]) {
      expect(decodeSelection(encodeSelection(s, universe), universe)).toEqual(s)
    }
    // commas read as well as dots
    expect(decodeSelection('rent,food', universe)).toEqual(new Set(['rent', 'food']))
  })

  test('a category that no longer exists is dropped without a word; a list of none that exist counts every category', () => {
    expect(decodeSelection('rent.gone', universe)).toEqual(new Set(['rent']))
    expect(decodeSelection('gone.lost', universe)).toBe(null)
    expect(decodeSelection('-gone', universe)).toBe(null)
    expect(decodeSelection('-rent.gone', universe)).toEqual(new Set(universe.filter((id) => id !== 'rent')))
    // a category made since counts when the address left some out, not when it named some
    const more = [...universe, 'brand-new']
    expect(decodeSelection('-rent', more)!.has('brand-new')).toBe(true)
    expect(decodeSelection('food', more)!.has('brand-new')).toBe(false)
  })

  test("the router's check: the forms above pass, anything else is dropped; the range is kept beside it", () => {
    const uuid = '3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b'
    for (const ok of ['all', 'none', 'rent', 'rent.food', 'rent,food', '-rent.food', uuid, `-${uuid}.${uuid}`]) expect(catsSearch(ok)).toBe(ok)
    for (const bad of ['', '-', 'rent..food', 'rent.', '.rent', 'rent food', '--rent', 'rent;drop', ['rent'], { a: 1 }, true, null]) {
      expect(catsSearch(bad)).toBe(undefined)
    }
    expect(catsSearch(12345)).toBe('12345')
    expect(reportSearch({ range: 'last-3', cats: 'rent.food', other: 'x' })).toEqual({ range: 'last-3', cats: 'rent.food' })
    expect(reportSearch({ range: 'nope', cats: '' })).toEqual({})
  })
})

describe("the tab's memory", () => {
  afterEach(() => sessionStorage.clear())

  test('per budget, for the session; every category forgets it', () => {
    expect(recallCats('bW')).toBe(undefined)
    rememberCats('bW', 'rent.food')
    expect(recallCats('bW')).toBe('rent.food')
    expect(recallCats('bH')).toBe(undefined)
    rememberCats('bW', 'all')
    expect(recallCats('bW')).toBe(undefined)
    rememberCats('bW', 'none')
    rememberCats('bW', undefined)
    expect(recallCats('bW')).toBe(undefined)
  })

  test('something unreadable in it is ignored', () => {
    sessionStorage.setItem('every-euro:report-cats:bW', 'rent;drop table')
    expect(recallCats('bW')).toBe(undefined)
  })
})
