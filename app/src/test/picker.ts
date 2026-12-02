// Driving a category picker (register/pickers.tsx) in a test: open it from its field (or cell, or
// the selection bar's Categorise) and choose an option by its value, as user.selectOptions did for
// the native select it replaced. Options carry data-value: a category id, '' for the null row
// (Uncategorised), "__split__" for "Split…". A hidden category is behind "Show hidden", which is
// tapped first when the value is not listed.
import { waitFor } from '@testing-library/react'
import type { UserEvent } from '@testing-library/user-event'

/** Opens the picker and returns its listbox. */
export async function openPicker(user: UserEvent, trigger: HTMLElement): Promise<HTMLElement> {
  if (trigger.getAttribute('aria-expanded') !== 'true') await user.click(trigger)
  const id = trigger.getAttribute('aria-controls')
  if (!id) throw new Error('the trigger names no listbox (aria-controls)')
  return waitFor(() => {
    const el = document.getElementById(id)
    if (!el) throw new Error(`no listbox #${id}`)
    return el
  })
}

/** The options' visible names, in order (the "Show hidden" row left out). */
export function optionNames(list: HTMLElement): string[] {
  return [...list.querySelectorAll<HTMLElement>('[role="option"]:not([data-toggle])')].map((o) => o.textContent ?? '')
}

export async function pick(user: UserEvent, trigger: HTMLElement, value: string | null) {
  const list = await openPicker(user, trigger)
  const find = () => list.querySelector<HTMLElement>(`[role="option"][data-value="${value ?? ''}"]`)
  let option = find()
  const toggle = list.querySelector<HTMLElement>('[data-toggle]')
  if (!option && toggle) {
    await user.click(toggle)
    option = find()
  }
  if (!option) throw new Error(`the picker has no option "${value}"`)
  await user.click(option)
}
