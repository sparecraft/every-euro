// The assigned amount of one category: tap (or Enter) to type a new one; Enter or leaving the
// field saves it with assign(), Escape puts it back. The screen decides which cell is open, so
// on a wide screen the keyboard moves on like a spreadsheet: Enter or Tab saves and opens the
// next category, Shift+Enter or Shift+Tab the previous one, and on a closed cell the arrow keys
// move between categories.
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { centsToInput, formatCents, parseAmount } from '../lib/money'

/** Where to go after a cell closes: the previous or next category, or stay (0), or nowhere (null, cancelled). */
export type Step = -1 | 0 | 1 | null

export function AssignCell({ id, name, assigned, onSave, disabled, editing, onEdit, onDone, keyboard = false, onArrow, compact = false, className = '' }: {
  id: string
  name: string
  assigned: number
  onSave: (amount: number) => void
  disabled?: boolean
  editing: boolean
  onEdit: () => void
  onDone: (step: Step) => void
  /** spreadsheet keys (wide screens) */
  keyboard?: boolean
  /** an arrow key on the closed cell: focus the previous or next category's cell */
  onArrow?: (by: -1 | 1) => void
  /** the phone's narrower column */
  compact?: boolean
  className?: string
}) {
  const button = useRef<HTMLButtonElement>(null)
  const refocus = useRef(false)
  useEffect(() => {
    if (!editing && refocus.current) {
      refocus.current = false
      button.current?.focus()
    }
  }, [editing])

  if (editing) {
    return (
      <AssignInput name={name} initial={assigned === 0 ? '' : centsToInput(assigned)} keyboard={keyboard}
                   className={`${compact ? 'px-1.5' : 'px-2.5'} ${className}`}
                   onCommit={(cents, step) => {
                     onDone(step)
                     if (cents !== assigned) onSave(cents)
                   }}
                   onCancel={() => {
                     refocus.current = true
                     onDone(null)
                   }} />
    )
  }
  const onKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (!onArrow) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      onArrow(e.key === 'ArrowDown' ? 1 : -1)
    }
  }
  return (
    <button ref={button} type="button" disabled={disabled} data-assign={id} onKeyDown={onKey}
            aria-label={`Assigned to ${name}: ${formatCents(assigned)}. Change`}
            onClick={(e) => { e.stopPropagation(); onEdit() }}
            className={`num min-h-11 w-full rounded-control ${compact ? 'px-1.5' : 'px-2.5'} text-right transition-colors hover:bg-sunken focus-visible:bg-accent-soft disabled:opacity-50 ${assigned === 0 ? 'text-muted' : 'text-ink'} ${className}`}>
      {formatCents(assigned)}
    </button>
  )
}

function AssignInput({ name, initial, keyboard, onCommit, onCancel, className }: {
  name: string
  initial: string
  keyboard: boolean
  onCommit: (cents: number, step: Step) => void
  onCancel: () => void
  className: string
}) {
  const [text, setText] = useState(initial)
  const [invalid, setInvalid] = useState(false)
  // one way out: Enter, Tab or Escape close the field, so the blur that follows is not a second save
  const closed = useRef(false)

  const commit = (step: Step) => {
    if (closed.current) return
    const cents = text.trim() === '' ? 0 : parseAmount(text)
    if (cents === null) {
      setInvalid(true)
      return
    }
    closed.current = true
    onCommit(cents, step)
  }
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      closed.current = true
      onCancel()
    } else if (e.key === 'Enter') {
      e.preventDefault()
      commit(keyboard ? (e.shiftKey ? -1 : 1) : 0)
    } else if (e.key === 'Tab' && keyboard) {
      e.preventDefault()
      commit(e.shiftKey ? -1 : 1)
    }
  }
  return (
    <input autoFocus inputMode="decimal" enterKeyHint="done" aria-label={`Assigned to ${name}`} aria-invalid={invalid}
           onFocus={(e) => e.currentTarget.select()} onClick={(e) => e.stopPropagation()}
           value={text} onChange={(e) => { setText(e.target.value); setInvalid(false) }} onKeyDown={onKey} onBlur={() => commit(0)}
           className={`num min-h-11 w-full rounded-control border-2 bg-surface text-right text-callout outline-none ${invalid
             ? 'border-negative' : 'border-accent'} ${className}`} />
  )
}
