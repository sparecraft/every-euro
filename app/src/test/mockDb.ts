// A stand-in for the supabase-js client: rpc(), from() and functions.invoke() resolve to canned
// results that a test can change between calls, and every call is recorded (a read's filters
// by column, and its limit as `limit`; a range(a, b) as `range` and its length as `limit`; an or()
// as `or`).
// Realtime channels keep their handlers so a test can fire them.
import type { Db } from '../api/db'
import type { DbErrorLike } from '../lib/errors'

export interface Result {
  data?: unknown
  error?: (DbErrorLike & { context?: Response }) | null
}
export type Responder = Result | ((args: Record<string, unknown>) => Result)

export interface Call {
  kind: 'rpc' | 'select' | 'insert' | 'update' | 'invoke'
  name: string
  args: Record<string, unknown>
}

export interface MockDb {
  db: Db
  calls: Call[]
  rpc: Record<string, Responder>
  tables: Record<string, Responder>
  /** Edge Functions by name; an error result may carry `context`, the Response, as supabase-js does */
  functions: Record<string, Responder>
  channels: { name: string; handlers: { table: string; filter: string; fire: () => void }[]; removed: boolean }[]
  callsTo: (name: string, kind?: Call['kind']) => Call[]
}

const resolve = (r: Responder | undefined, args: Record<string, unknown>) => {
  const out = typeof r === 'function' ? r(args) : r
  return { data: out?.data ?? null, error: out?.error ?? null }
}

export function mockDb(rpc: Record<string, Responder> = {}, tables: Record<string, Responder> = {},
                       functions: Record<string, Responder> = {}): MockDb {
  const m: MockDb = {
    calls: [], rpc, tables, functions, channels: [],
    callsTo: (name, kind) => m.calls.filter((c) => c.name === name && (!kind || c.kind === kind)),
    db: null as unknown as Db,
  }
  const from = (table: string) => {
    const call: Call = { kind: 'select', name: table, args: {} }
    const builder: Record<string, unknown> = {}
    const chain = (method: string) => (...a: unknown[]) => {
      if (method === 'insert' || method === 'update') {
        call.kind = method
        call.args.values = a[0]
      } else if (method === 'eq' || method === 'is' || method === 'in') {
        call.args[String(a[0])] = a[1]
      } else if (method === 'gte' || method === 'lt' || method === 'lte' || method === 'gt' || method === 'neq') {
        call.args[`${String(a[0])}.${method}`] = a[1]
      } else if (method === 'or') {
        call.args.or = a[0]
      } else if (method === 'limit') {
        call.args.limit = a[0]
      } else if (method === 'range') {
        call.args.range = [a[0], a[1]]
        call.args.limit = Number(a[1]) - Number(a[0]) + 1
      }
      return builder
    }
    for (const method of ['select', 'eq', 'neq', 'is', 'in', 'not', 'or', 'gte', 'gt', 'lt', 'lte', 'order', 'limit', 'range', 'insert', 'update']) {
      builder[method] = chain(method)
    }
    builder.then = (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) => {
      m.calls.push(call)
      return Promise.resolve(resolve(m.tables[`${call.kind}:${table}`] ?? m.tables[table], call.args)).then(ok, fail)
    }
    return builder
  }
  const channel = (name: string) => {
    const entry = { name, handlers: [] as MockDb['channels'][number]['handlers'], removed: false }
    m.channels.push(entry)
    const ch = {
      on: (_type: string, filter: { table: string; filter: string }, cb: () => void) => {
        entry.handlers.push({ table: filter.table, filter: filter.filter, fire: cb })
        return ch
      },
      subscribe: () => ch,
      entry,
    }
    return ch
  }
  m.db = {
    rpc: (name: string, args: Record<string, unknown> = {}) => {
      m.calls.push({ kind: 'rpc', name, args })
      return Promise.resolve(resolve(m.rpc[name], args))
    },
    from,
    channel,
    functions: {
      invoke: (name: string, options: { body?: Record<string, unknown> } = {}) => {
        m.calls.push({ kind: 'invoke', name, args: options.body ?? {} })
        return Promise.resolve(resolve(m.functions[name], options.body ?? {}))
      },
    },
    removeChannel: (ch: { entry: { removed: boolean } }) => {
      ch.entry.removed = true
      return Promise.resolve('ok')
    },
  } as unknown as Db
  return m
}
