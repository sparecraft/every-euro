// The category detail's line for what is scheduled in it this month: "Upcoming: -€1,100.00 on
// 1 Nov (Landlord)", one per occurrence still to come in the month on screen (at most three, then
// how many more). An occurrence changes no number until it is entered, so the figures above stay
// as they are (data-model.md §4 "Scheduled transactions").
import { useMemo } from 'react'
import { RepeatIcon } from '../components/icons'
import { dayLabel, type Month } from '../lib/dates'
import { formatFlow } from '../lib/money'
import { useToday } from '../lib/today'
import { upcomingInCategory } from './occurrences'
import { useScheduled } from './useScheduled'

const SHOWN = 3

export function CategoryUpcoming({ budgetId, categoryId, month }: { budgetId: string; categoryId: string; month: Month }) {
  const { schedules } = useScheduled(budgetId)
  const today = useToday()
  const items = useMemo(() => upcomingInCategory(schedules, categoryId, month, today), [schedules, categoryId, month, today])
  if (items.length === 0) return null
  return (
    <div data-testid="category-upcoming" className="space-y-1.5 rounded-control bg-sunken px-3 py-2.5">
      {items.slice(0, SHOWN).map((i) => (
        <p key={i.key} className="flex items-start gap-2 text-footnote text-ink-2">
          <RepeatIcon size={14} className="mt-0.5 text-muted" />
          <span className="min-w-0">
            Upcoming: <span className="num font-semibold whitespace-nowrap text-ink">{formatFlow(i.amount, i.currency)}</span> on{' '}
            <span className="whitespace-nowrap">{dayLabel(i.date)}</span> ({i.who})
          </span>
        </p>
      ))}
      {items.length > SHOWN ? <p className="pl-[1.375rem] text-caption text-muted">and {items.length - SHOWN} more this month</p> : null}
    </div>
  )
}
