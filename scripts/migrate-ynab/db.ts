// The database connection: node-postgres for the real run, PGlite in the tests. The script
// needs a query function and one transaction; both drivers give it that.

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>
}

export interface Db {
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>
  close(): Promise<void>
}

/** The environment variable named on the command line must hold the URL; the flag never does. */
export function urlFromEnv(name: string | undefined, env: Record<string, string | undefined>): string {
  if (!name) throw new UsageError('--db is required: the NAME of an environment variable holding the connection URL')
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new UsageError('--db takes the name of an environment variable holding the connection URL, never the URL itself')
  }
  const url = env[name]
  if (!url) throw new UsageError(`the environment variable ${name} is not set (see SETUP.md "Add-on 2")`)
  return url
}

export class UsageError extends Error {}

/** A node-postgres client on the URL (session pooler, user postgres); one connection, closed by close(). */
export async function openPg(url: string): Promise<Db> {
  const { default: pg } = await import('pg')
  const client = new pg.Client({ connectionString: url, application_name: 'migrate-ynab' })
  try {
    await client.connect()
  } catch (e) {
    // the driver's message names host and user at most; the URL (and its password) is never printed
    throw new Error(`cannot connect to the database: ${(e as Error).message}`)
  }
  const q: Queryable = {
    query: async <T>(sql: string, params?: unknown[]) => {
      const r = await client.query(sql, params)
      return { rows: r.rows as T[] }
    },
  }
  return {
    async transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
      await client.query('begin')
      try {
        const result = await fn(q)
        await client.query('commit')
        return result
      } catch (e) {
        await client.query('rollback').catch(() => {})
        throw e
      }
    },
    close: () => client.end(),
  }
}
