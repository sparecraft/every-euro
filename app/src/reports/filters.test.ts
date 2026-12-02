// The phone's chip rows (presets, Income v expense's columns): where the row scrolls so the chosen
// chip shows whole, with a whole chip, never half of one, at the start edge.
import { describe, expect, test } from 'vitest'
import { chipScroll, type ChipBox } from './filters'

// six chips of 90 px, 8 px apart, in a 375 px row with 16 px gutters (the page's padding)
const chips: ChipBox[] = [16, 114, 212, 310, 408, 506].map((left) => ({ left, width: 90 }))
const view = { scroll: 0, width: 375, pad: 16, max: 506 + 90 + 16 - 375 }

describe('chipScroll', () => {
  test('a chosen chip among the first: the row stays at its start', () => {
    expect(chipScroll(chips, 0, view)).toBe(0)
    expect(chipScroll(chips, 1, view)).toBe(0)
    expect(chipScroll(chips, 2, view)).toBe(0)
  })

  test('further along: the least scroll that shows it whole with a whole chip at the start edge', () => {
    // "6 months": the second chip moves to the gutter, nothing is cut at the left
    expect(chipScroll(chips, 3, view)).toBe(114 - 16)
    expect(chipScroll(chips, 4, view)).toBe(212 - 16)
  })

  test("the last chip: the row's end (the fade covers what runs past the start)", () => {
    expect(chipScroll(chips, 5, view)).toBe(view.max)
  })

  test('a chip already in full view does not move the row', () => {
    expect(chipScroll(chips, 2, { ...view, scroll: 98 })).toBe(98)
    expect(chipScroll(chips, 1, { ...view, scroll: 98 })).toBe(98)
    // scrolled past it (under the start fade): back to the start
    expect(chipScroll(chips, 0, { ...view, scroll: 98 })).toBe(0)
    expect(chipScroll(chips, 1, { ...view, scroll: 150 })).toBe(98)
  })

  test('no chosen chip: unchanged', () => {
    expect(chipScroll(chips, -1, { ...view, scroll: 40 })).toBe(40)
  })
})
