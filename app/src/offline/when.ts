// When something happened, the way the offline notes say it: "at 08:12" today, "on 21 Oct at
// 08:12" another day (Dublin time, as every date in the app).
import { dayLabel, todayDublin, type IsoDate } from '../lib/dates'

const time = new Intl.DateTimeFormat('en-IE', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Dublin' })
const isoDay = (ms: number): IsoDate => todayDublin(new Date(ms))

/** "at 08:12", or "on 21 Oct at 08:12" for another day. */
export function keptAt(ms: number, now = Date.now()): string {
  const day = isoDay(ms)
  return day === isoDay(now) ? `at ${time.format(ms)}` : `on ${dayLabel(day)} at ${time.format(ms)}`
}
