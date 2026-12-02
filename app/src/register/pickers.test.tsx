// The category picker as she uses it (pickers.tsx):
//   desktop  the field opens a popover whose search has focus; typing narrows the list, ↑ ↓ move
//            the highlight (aria-activedescendant), Enter chooses it, Escape closes without a
//            change, Tab closes and moves on, a click outside closes; focus comes back to the field
//   phone    the field opens a sheet with the search at the top, not focused; typing narrows,
//            a tap chooses; rows at least 44 px tall
// and hidden categories out until "Show hidden (n)", a row in a hidden category still showing it.
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { Category } from '../api/types'
import { categories as base, groups } from '../test/fixtureA'
import { optionNames } from '../test/picker'
import { resetViewport, setViewportWidth } from '../test/viewport'
import { CategoryPicker } from './pickers'

afterEach(() => resetViewport())

const categories: Category[] = [
  ...base,
  { id: 'cafes', group_id: 'g-everyday', name: '☕ Cafés', is_inflow: false, hidden: false, sort_order: 3 },
  { id: 'golf', group_id: 'g-everyday', name: '⛳ Golf club', is_inflow: false, hidden: true, sort_order: 4 },
]

function setup(value: string | null = 'groceries', onSplit?: () => void) {
  const onChange = vi.fn()
  const user = userEvent.setup()
  render(
    <div>
      <CategoryPicker categories={categories} groups={groups} value={value} onChange={onChange} onSplit={onSplit} />
      <button type="button">After</button>
    </div>,
  )
  const field = screen.getByRole('combobox', { name: 'Category' })
  return { onChange, user, field }
}
const search = () => screen.getByRole('combobox', { name: 'Search categories' })
const listbox = () => screen.getByRole('listbox')
const active = () => document.getElementById(search().getAttribute('aria-activedescendant') ?? '')

describe('on a desktop: a popover with a search', () => {
  test('opens with the search focused and the current value highlighted and ticked', async () => {
    setViewportWidth(1280)
    const { user, field } = setup('fun')
    expect(field.getAttribute('aria-expanded')).toBe('false')
    await user.click(field)
    expect(field.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(search())
    expect(search().getAttribute('aria-controls')).toBe(listbox().id)
    expect(active()?.textContent).toBe('Fun')
    expect(active()?.getAttribute('aria-selected')).toBe('true')
    // the groups are named groups of the listbox
    expect(within(listbox()).getByRole('group', { name: 'Everyday' })).toBeTruthy()
    // (an emoji sits in a slot of its own, so the text runs on)
    expect(optionNames(listbox())).toEqual(['Uncategorised', 'Ready to Assign (income)', 'Groceries', 'Eating Out', 'Fun', '☕Cafés', 'Rent'])
  })

  test('typing narrows the list, the arrows move the highlight, Enter chooses it and focus goes back to the field', async () => {
    setViewportWidth(1280)
    const { user, field, onChange } = setup()
    await user.click(field)
    await user.keyboard('ca')
    // "ca" is in "Uncategorised" too, which stays pinned at the top; the highlight goes to the category
    expect(optionNames(listbox())).toEqual(['Uncategorised', '☕Cafés'])
    expect(active()?.textContent).toBe('☕Cafés')
    await user.clear(search())
    await user.keyboard('e')
    const first = active()?.textContent
    await user.keyboard('{ArrowDown}')
    expect(active()?.textContent).not.toBe(first)
    await user.keyboard('{ArrowUp}')
    expect(active()?.textContent).toBe(first)
    await user.clear(search())
    await user.keyboard('eating{Enter}')
    expect(onChange).toHaveBeenCalledWith('eating-out')
    expect(screen.queryByRole('listbox')).toBe(null)
    expect(document.activeElement).toBe(field)
  })

  test('accents and case do not matter', async () => {
    setViewportWidth(1280)
    const { user, field, onChange } = setup()
    await user.click(field)
    await user.keyboard('CAFE{Enter}')
    expect(onChange).toHaveBeenCalledWith('cafes')
  })

  test('Escape closes without a change; Tab closes and moves on; a click outside closes', async () => {
    setViewportWidth(1280)
    const { user, field, onChange } = setup()
    await user.click(field)
    await user.keyboard('fun{Escape}')
    expect(screen.queryByRole('listbox')).toBe(null)
    expect(document.activeElement).toBe(field)
    await user.click(field)
    await user.tab()
    expect(screen.queryByRole('listbox')).toBe(null)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'After' }))
    await user.click(field)
    await user.click(screen.getByRole('button', { name: 'After' }))
    expect(screen.queryByRole('listbox')).toBe(null)
    expect(onChange).not.toHaveBeenCalled()
  })

  test('a click on an option chooses it; "Split…" calls onSplit and leaves the value', async () => {
    setViewportWidth(1280)
    const onSplit = vi.fn()
    const { user, field, onChange } = setup('groceries', onSplit)
    await user.click(field)
    await user.click(within(listbox()).getByRole('option', { name: 'Rent' }))
    expect(onChange).toHaveBeenCalledWith('rent')
    await user.click(field)
    await user.click(within(listbox()).getByRole('option', { name: 'Split…' }))
    expect(onSplit).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledTimes(1)
  })
})

describe('hidden categories', () => {
  test('left out until "Show hidden (n)", then in their group with "(hidden)"; the toggle hides them again', async () => {
    setViewportWidth(1280)
    const { user, field, onChange } = setup()
    await user.click(field)
    expect(optionNames(listbox()).some((n) => n.includes('Golf'))).toBe(false)
    const toggle = within(listbox()).getByRole('option', { name: 'Show hidden (1)' })
    await user.click(toggle)
    expect(within(listbox()).getByRole('option', { name: '⛳Golf club(hidden)' })).toBeTruthy()
    // the popover stays open, the search keeps focus
    expect(document.activeElement).toBe(search())
    await user.click(within(listbox()).getByRole('option', { name: 'Hide hidden categories' }))
    expect(optionNames(listbox()).some((n) => n.includes('Golf'))).toBe(false)
    // from the keyboard: typing finds only the toggle; Enter on it shows the match, Enter again picks it
    await user.keyboard('golf')
    expect(active()?.textContent).toBe('Show hidden (1)')
    await user.keyboard('{Enter}{ArrowUp}{Enter}')
    expect(onChange).toHaveBeenCalledWith('golf')
  })

  test('a row already in a hidden category shows it as its value, without the mark', () => {
    setViewportWidth(1280)
    const { field } = setup('golf')
    expect(field.textContent).toBe('⛳Golf club')
    expect(field.dataset.value).toBe('golf')
  })
})

describe('on the phone: a sheet with the search at the top', () => {
  test('the search is not focused, so the keyboard stays down; typing narrows; a tap chooses and closes', async () => {
    const { user, field, onChange } = setup()
    await user.click(field)
    const sheet = screen.getByRole('dialog', { name: 'Category' })
    expect(within(sheet).getByRole('combobox', { name: 'Search categories' })).toBeTruthy()
    expect(document.activeElement).not.toBe(search())
    // no highlight until she types
    expect(search().getAttribute('aria-activedescendant')).toBe(null)
    // rows of at least 44 px
    for (const o of within(sheet).getAllByRole('option')) expect(o.className).toContain('min-h-11')
    await user.click(search())
    await user.keyboard('rent')
    expect(optionNames(listbox())).toEqual(['Rent'])
    expect(active()?.textContent).toBe('Rent')
    await user.click(within(sheet).getByRole('option', { name: 'Rent' }))
    expect(onChange).toHaveBeenCalledWith('rent')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
  })

  test('hidden categories behind "Show hidden" there too; the clear button empties the search', async () => {
    const { user, field } = setup()
    await user.click(field)
    await user.click(search())
    await user.keyboard('golf')
    expect(optionNames(listbox())).toEqual([])
    expect(screen.getByText('No category matches “golf”.')).toBeTruthy()
    await user.click(within(listbox()).getByRole('option', { name: 'Show hidden (1)' }))
    expect(optionNames(listbox())).toEqual(['⛳Golf club(hidden)'])
    await user.click(screen.getByRole('button', { name: 'Clear the search' }))
    expect((search() as HTMLInputElement).value).toBe('')
    expect(optionNames(listbox())).toContain('⛳Golf club(hidden)')
  })

  test('Escape closes the sheet without a change', async () => {
    const { user, field, onChange } = setup()
    await user.click(field)
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
    expect(onChange).not.toHaveBeenCalled()
  })
})
