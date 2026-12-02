// Errors from PostgREST and Auth carry a code; EE409 is the database's "changed since you read
// it" (data-model.md decision 10, §6).

export interface DbErrorLike {
  code?: string
  message: string
  details?: string | null
  hint?: string | null
}

export class DbError extends Error {
  readonly code: string | undefined
  readonly hint: string | undefined
  constructor(e: DbErrorLike) {
    super(e.message)
    this.name = 'DbError'
    this.code = e.code
    this.hint = e.hint ?? undefined
  }
}

export const CONFLICT = 'EE409'
/**
 * Also "try again": Postgres cancels one of two writes that met at the same instant (a
 * deadlock, 40P01, or a serialisation failure, 40001); reloading and retrying succeeds.
 */
const TRY_AGAIN = new Set([CONFLICT, '40P01', '40001'])

export function isConflict(e: unknown): boolean {
  const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined
  return typeof code === 'string' && TRY_AGAIN.has(code)
}

/**
 * Something the live database does not have yet, because its migration has not been applied
 * (the draft runs against the live project before the morning's `supabase db push`): Postgres's
 * own codes, and PostgREST's schema-cache codes, which it answers with first.
 */
const MISSING_FUNCTION = new Set(['42883', 'PGRST202'])
const MISSING_TABLE = new Set(['42P01', 'PGRST205'])

const codeOf = (e: unknown) => (typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined)

export function isMissingFunction(e: unknown): boolean {
  const code = codeOf(e)
  return typeof code === 'string' && MISSING_FUNCTION.has(code)
}

export function isMissingTable(e: unknown): boolean {
  const code = codeOf(e)
  return typeof code === 'string' && MISSING_TABLE.has(code)
}

/** Throws the error of a supabase-js result, as a DbError. */
export function check<T>(result: { data: T; error: DbErrorLike | null }): T {
  if (result.error) throw new DbError(result.error)
  return result.data
}

/** What fetch says when there is no connection: Chrome, Safari, Firefox (supabase-js passes it on). */
const NETWORK = /Failed to fetch|Load failed|NetworkError when attempting to fetch|Network request failed/i

export function isNetworkError(e: unknown): boolean {
  return e instanceof Error && NETWORK.test(e.message)
}

/** A sentence for the person: the database's own message, without the SQLSTATE noise. */
export function messageOf(e: unknown): string {
  if (isConflict(e)) return 'This changed on the other phone a moment ago. It has been reloaded; try again.'
  if (isNetworkError(e)) return 'You\'re offline, or the server cannot be reached. Nothing was changed; try again when the connection is back.'
  if (e instanceof Error) return e.message.charAt(0).toUpperCase() + e.message.slice(1)
  return 'Something went wrong.'
}
