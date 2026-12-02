// The only logger Edge Functions may use (bank-sync.md §2; CI fails on console. anywhere else
// under supabase/functions). Function logs are kept for a day and would otherwise hold bank
// payloads, authorisation codes, session ids and states, so only these fields get through.

const FIELDS = ['fn', 'run_id', 'connection_id', 'account_uid', 'status', 'count', 'error_code'] as const

export type LogField = (typeof FIELDS)[number]
export type LogEntry = Partial<Record<LogField, string | number | null>>

const MAX_TEXT = 120

export function log(entry: LogEntry): void {
  const safe: Record<string, string | number | null> = {}
  for (const field of FIELDS) {
    const value: unknown = entry[field]
    if (value === null || (typeof value === 'number' && Number.isFinite(value))) safe[field] = value
    else if (typeof value === 'string') safe[field] = value.slice(0, MAX_TEXT)
  }
  console.log(JSON.stringify(safe))
}
