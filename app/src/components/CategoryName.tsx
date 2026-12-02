// A category's name as every list shows it (the budget, the pickers, Cover from…): a name that
// starts with an emoji (names migrate from YNAB with them) keeps the emoji in a slot of its own,
// so the names after it line up.
import { LEADING_EMOJI } from '../budget/model'

/**
 * A category's name; a leading emoji gets a fixed slot so the names after it line up. `wrap`: a
 * long name takes a second line (the phone's rows) instead of an ellipsis, the emoji beside the
 * first line.
 */
export function CategoryName({ name, wrap = false }: { name: string; wrap?: boolean }) {
  const m = LEADING_EMOJI.exec(name)
  const text = wrap ? 'min-w-0 line-clamp-2 leading-5 [overflow-wrap:anywhere]' : 'min-w-0 truncate'
  if (!m || m[0].length === name.length) return <span className={text}>{name}</span>
  return (
    <span className={`flex min-w-0 gap-1.5 ${wrap ? 'items-start' : 'items-center'}`}>
      <span className={`w-[1.3em] shrink-0 text-center ${wrap ? 'leading-5' : 'leading-none'}`}>{m[1]}</span>
      <span className={text}>{name.slice(m[0].length)}</span>
    </span>
  )
}
