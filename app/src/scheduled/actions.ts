// What a person does to a schedule outside its form: Enter now, Skip this one, Pause or Resume, and
// Delete, each said in a notice once done. Enter now and Skip carry the occurrence read, so the
// other phone having done it a moment ago is refused (EE409) rather than done twice.
import {
  deleteScheduled, enterScheduledNow, saveScheduled, scheduleInputOf, skipScheduledOnce, type Scheduled,
} from '../api/scheduled'
import { useNotice } from '../components/ui'
import { dayLabel } from '../lib/dates'
import { useScheduledWrite } from './useScheduled'

/** "Landlord", "the transfer to Savings". */
export function scheduleName(s: Scheduled): string {
  if (s.transfer_account_id) return `the transfer ${s.amount < 0 ? 'to' : 'from'} ${s.transfer_account_name ?? 'another account'}`
  return s.payee_name ?? 'the scheduled transaction'
}

const capital = (t: string) => t.charAt(0).toUpperCase() + t.slice(1)

export function useScheduleActions(budgetId: string) {
  const { notify } = useNotice()
  const enter = useScheduledWrite(budgetId, (db, s: Scheduled) => enterScheduledNow(db, s.id, s.next_date))
  const skip = useScheduledWrite(budgetId, (db, s: Scheduled) => skipScheduledOnce(db, s.id, s.next_date))
  const pause = useScheduledWrite(budgetId, (db, { s, paused }: { s: Scheduled; paused: boolean }) =>
    saveScheduled(db, { ...scheduleInputOf(s), paused }))
  const remove = useScheduledWrite(budgetId, (db, s: Scheduled) => deleteScheduled(db, s.id))
  const next = (d: string | null, ended: boolean) => (ended || !d ? ' That was the last one.' : ` Next: ${dayLabel(d)}.`)
  return {
    busy: enter.isPending || skip.isPending || pause.isPending || remove.isPending,
    enter: (s: Scheduled, done?: () => void) => enter.mutate(s, {
      onSuccess: (r) => { notify(`Entered ${scheduleName(s)}, dated today.${next(r.next_date, r.ended)}`, 'success'); done?.() },
    }),
    skip: (s: Scheduled, done?: () => void) => skip.mutate(s, {
      onSuccess: (r) => { notify(`Skipped ${scheduleName(s)} on ${dayLabel(r.skipped)}.${next(r.next_date, r.ended)}`, 'info'); done?.() },
    }),
    setPaused: (s: Scheduled, paused: boolean, done?: () => void) => pause.mutate({ s, paused }, {
      onSuccess: (r) => {
        notify(paused ? `${capital(scheduleName(s))} is paused; nothing is entered until you resume it.`
          : `${capital(scheduleName(s))} is back on; next on ${dayLabel(r.next_date)}.`, 'info')
        done?.()
      },
    }),
    remove: (s: Scheduled, done?: () => void) => remove.mutate(s, {
      onSuccess: () => { notify(`Deleted ${scheduleName(s)}. The rows it entered stay.`, 'info'); done?.() },
    }),
  }
}
