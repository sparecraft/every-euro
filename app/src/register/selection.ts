// Selecting rows in a register (one account's or the combined one) to categorise or approve them
// together. The selection belongs to what the register shows (`owner`: the account, or the scope):
// another account or scope starts with none, and selecting is off again. Only the rows shown count
// (a search that hides a ticked row leaves it out of the action), so the bar's count is what the
// action changes.
import { useState } from 'react'
import type { RegisterRow } from '../api/types'

/** What a list needs to draw and change the ticks. */
export interface RowSelection {
  ids: ReadonlySet<string>
  /** ticks or unticks a row; `range` (Shift) gives every row from the last one ticked to it the same tick */
  toggle: (row: RegisterRow, range?: boolean) => void
  /** ticks every row shown, or none */
  setAll: (on: boolean) => void
}

/** The ticks after a click on `id` among `order` (the rows shown, in order); `anchor` is the last row clicked. */
export function toggled(ids: ReadonlySet<string>, order: string[], id: string, anchor: string | null, range: boolean): Set<string> {
  const next = new Set(ids)
  const on = !ids.has(id)
  const from = anchor === null ? -1 : order.indexOf(anchor)
  const to = order.indexOf(id)
  if (range && from >= 0 && to >= 0) {
    for (const x of order.slice(Math.min(from, to), Math.max(from, to) + 1)) {
      if (on) next.add(x)
      else next.delete(x)
    }
  } else if (on) {
    next.add(id)
  } else {
    next.delete(id)
  }
  return next
}

/** The rows of `rows` that are ticked, in their order. */
export const chosenOf = (rows: RegisterRow[], ids: ReadonlySet<string>) => rows.filter((r) => ids.has(r.id))

/** The category every row shares (the bulk picker's tick), undefined when they differ or none can take one. */
export function commonCategory(rows: RegisterRow[]): string | null | undefined {
  const plain = rows.filter((r) => r.on_budget && !r.is_split && r.transfer_id === null)
  if (plain.length === 0) return undefined
  const first = plain[0]!.category_id
  return plain.every((r) => r.category_id === first) ? first : undefined
}

interface State {
  owner: string
  on: boolean
  ids: ReadonlySet<string>
  anchor: string | null
}
const NONE: ReadonlySet<string> = new Set()

export function useRowSelection(owner: string) {
  const [state, setState] = useState<State>({ owner, on: false, ids: NONE, anchor: null })
  const cur: State = state.owner === owner ? state : { owner, on: false, ids: NONE, anchor: null }
  // another account or scope: drop the old ticks for good, so coming back starts with none too
  if (state !== cur) setState(cur)
  return {
    /** selecting: the lists show ticks and the selection bar */
    on: cur.on,
    ids: cur.ids,
    start: () => setState({ owner, on: true, ids: NONE, anchor: null }),
    stop: () => setState({ owner, on: false, ids: NONE, anchor: null }),
    /** unticks every row (after an action), still selecting */
    clear: () => setState({ ...cur, ids: NONE, anchor: null }),
    /** the ticks over the rows shown */
    over: (rows: RegisterRow[]): RowSelection => ({
      ids: cur.ids,
      toggle: (row, range = false) => setState((s) => {
        const base = s.owner === owner ? s : cur
        return { ...base, ids: toggled(base.ids, rows.map((r) => r.id), row.id, base.anchor, range), anchor: row.id }
      }),
      setAll: (on) => setState({ ...cur, ids: on ? new Set(rows.map((r) => r.id)) : NONE, anchor: null }),
    }),
  }
}
