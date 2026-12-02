// The sheet's keyboard: focus moves in when it opens, Tab and Shift+Tab go round inside it
// (the screen under it is covered), Escape closes it and focus goes back to what opened it.
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, test } from 'vitest'
import { Sheet } from './ui'

function Page() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Open</button>
      <button type="button">Behind</button>
      {open ? (
        <Sheet title="Edit" onClose={() => setOpen(false)}>
          <input aria-label="Name" />
          <button type="button">Save</button>
        </Sheet>
      ) : null}
    </>
  )
}

describe('a sheet and the keyboard', () => {
  test('Tab goes round inside it, Escape closes it and focus returns', async () => {
    render(<Page />)
    const user = userEvent.setup()
    const opener = screen.getByRole('button', { name: 'Open' })
    await user.click(opener)
    const sheet = screen.getByRole('dialog', { name: 'Edit' })
    expect(sheet.contains(document.activeElement)).toBe(true)
    await user.tab()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }))
    await user.tab()
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Name' }))
    await user.tab()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Save' }))
    await user.tab()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }))
    await user.tab({ shift: true })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Save' }))
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBe(null)
    expect(document.activeElement).toBe(opener)
  })
})
