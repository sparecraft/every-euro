// Budget isolation (data-model.md §1 decision 6, §3; AGENTS.md decisions 6 and 7): for every
// table and every view in public, each login sees exactly the rows of the budgets it belongs
// to and the bank-sync rows it owns, through the app's path (authenticated with a JWT) and
// through its Claude role (session_user, with a spoofed JWT that must be ignored). A new
// relation without a rule below fails the test.
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { asClaude, asUser, asWriter, freshDb } from './harness'
import { seedWorld, type World } from './seed'

let db: PGlite
let world: World
beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
})

const owner = (connection: string) =>
  `(select 'user:' || c.owner_user_id from public.bank_connections c where c.id = ${connection})`

/** key: identifies a row; scope: a budget id, 'user:<id>' for owned rows, 'public', or a profile. */
const RULES: Record<string, { key: string; scope: string }> = {
  profiles: { key: 'user_id::text', scope: `'profile:' || user_id` },
  budgets: { key: 'id::text', scope: 'id::text' },
  budget_members: { key: `budget_id || ':' || user_id`, scope: 'budget_id::text' },
  heartbeat: { key: 'at::text', scope: `'public'` },
  fx_rates: { key: `currency || date`, scope: `'public'` },
  category_groups: { key: 'id::text', scope: 'budget_id::text' },
  categories: { key: 'id::text', scope: 'budget_id::text' },
  accounts: { key: 'id::text', scope: 'budget_id::text' },
  payees: { key: 'id::text', scope: 'budget_id::text' },
  payee_aliases: { key: 'id::text', scope: 'budget_id::text' },
  payee_keys: { key: 'id::text', scope: 'budget_id::text' },
  payee_merges: { key: 'id::text', scope: 'budget_id::text' },
  category_corrections: { key: 'id::text', scope: 'budget_id::text' },
  mcc_categories: { key: 'mcc', scope: `'public'` },
  transfers: { key: 'id::text', scope: 'budget_id::text' },
  transactions: { key: 'id::text', scope: 'budget_id::text' },
  transaction_lines: { key: 'id::text', scope: 'budget_id::text' },
  assignments: { key: `category_id || ':' || month`, scope: 'budget_id::text' },
  targets: { key: 'category_id::text', scope: 'budget_id::text' },
  target_snoozes: { key: `category_id || ':' || month`, scope: 'budget_id::text' },
  scheduled_transactions: { key: 'id::text', scope: 'budget_id::text' },
  month_summary_cache: { key: `budget_id || ':' || month`, scope: 'budget_id::text' },
  import_batches: { key: 'id::text', scope: 'budget_id::text' },
  audit_log: { key: 'id::text', scope: 'budget_id::text' },
  bank_connections: { key: 'id::text', scope: `'user:' || owner_user_id` },
  bank_accounts: { key: 'id::text', scope: owner('connection_id') },
  sync_runs: { key: 'id::text', scope: `coalesce(${owner('connection_id')}, 'user:' || triggered_by)` },
  bank_rows: {
    key: 'id::text',
    scope: `case when bank_account_id is not null
                 then ${owner('(select ba.connection_id from public.bank_accounts ba where ba.id = bank_account_id)')}
                 else (select b.budget_id::text from public.import_batches b where b.id = import_batch_id) end`,
  },
  broker_links: { key: 'id::text', scope: `'user:' || owner_user_id` },
  alerts: { key: 'id::text', scope: `'user:' || user_id` },
  v_budget_lines: { key: 'coalesce(line_id, transaction_id)::text', scope: 'budget_id::text' },
  v_transactions: { key: 'id::text', scope: 'budget_id::text' },
  v_uncategorised: { key: 'coalesce(line_id, transaction_id)::text', scope: 'budget_id::text' },
  v_unapproved: { key: 'id::text', scope: 'budget_id::text' },
  v_review: {
    key: `item || ':' || coalesce(line_id, transaction_id, ref_id)`,
    scope: `case item
              when 'alert' then (select 'user:' || a.user_id from public.alerts a where a.id = ref_id)
              when 'unmapped_bank_account'
                then ${owner('(select ba.connection_id from public.bank_accounts ba where ba.id = ref_id)')}
              when 'held_row' then (select case when r.bank_account_id is not null
                then ${owner('(select ba.connection_id from public.bank_accounts ba where ba.id = r.bank_account_id)')}
                else budget_id::text end from public.bank_rows r where r.id = ref_id)
              else budget_id::text end`,
  },
  v_month_summary: { key: `budget_id || ':' || month`, scope: 'budget_id::text' },
  v_category_trends: { key: `category_id || ':' || month`, scope: 'budget_id::text' },
  v_payee_monthly: { key: `budget_id || ':' || payee_id || ':' || month`, scope: 'budget_id::text' },
  v_net_worth: { key: 'account_id::text', scope: 'budget_id::text' },
  v_net_worth_monthly: { key: `account_id || ':' || month`, scope: 'budget_id::text' },
  v_audit: { key: 'id::text', scope: 'budget_id::text' },
  v_scheduled: { key: 'id::text', scope: 'budget_id::text' },
  v_contributions: { key: `budget_id || ':' || month || ':' || coalesce(payee_id::text, '-')`, scope: 'budget_id::text' },
}

async function relations(): Promise<{ name: string; kind: string }[]> {
  const { rows } = await db.query<{ name: string; kind: string }>(
    `select c.relname as name, c.relkind::text as kind from pg_class c
     where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm') order by 1`,
  )
  return rows
}

type Who = 'w' | 's' | 'x'

/** The scopes a login may see: its budgets, its own rows, public rows, profiles of co-members. */
function allowed(who: Who): Set<string> {
  const keys = world.members[who]
  const budgetIds = keys.map((k) => world.budgets[k].budget)
  const coMembers = (Object.keys(world.members) as Who[]).filter((o) =>
    world.members[o].some((k) => keys.includes(k)),
  )
  return new Set([
    ...budgetIds,
    `user:${world.users[who]}`,
    'public',
    ...coMembers.map((o) => `profile:${world.users[o]}`),
  ])
}

async function expectIsolation(who: Who, read: (sql: string) => Promise<string[]>) {
  const ok = allowed(who)
  for (const { name } of await relations()) {
    const rule = RULES[name]
    expect(rule, `no isolation rule for public.${name}; add one to rls.test.ts`).toBeDefined()
    const { rows: all } = await db.query<{ k: string; scope: string | null }>(
      `select (${rule.key}) as k, (${rule.scope}) as scope from public.${name}`,
    )
    const want = [...new Set(all.filter((r) => r.scope !== null && ok.has(r.scope)).map((r) => r.k))].sort()
    const got = [...new Set(await read(`select (${rule.key}) as k from public.${name}`))].sort()
    expect({ relation: name, who, rows: got }).toEqual({ relation: name, who, rows: want })
    if (name !== 'heartbeat' && name !== 'fx_rates') {
      // every relation is seeded for every budget, so a member always sees something
      expect({ relation: name, who, sees: got.length > 0 }).toEqual({ relation: name, who, sees: true })
    }
  }
}

describe('budget isolation', () => {
  test('the seed puts a row in every table for every budget it touches', async () => {
    for (const { name, kind } of await relations()) {
      if (kind !== 'r') continue
      const { rows } = await db.query<{ n: number }>(`select count(*)::int as n from public.${name}`)
      expect({ table: name, empty: rows[0].n === 0 }).toEqual({ table: name, empty: false })
    }
  })

  for (const who of ['w', 's', 'x'] as const) {
    test(`${who} through the app sees only its budgets and its own bank rows, in every table and view`, async () => {
      await expectIsolation(who, (sql) =>
        asUser(db, world.users[who], async (tx) => (await tx.query<{ k: string }>(sql)).rows.map((r) => r.k)),
      )
    })
  }

  for (const [who, role, spoof] of [['w', 'claude_m1', 's'], ['s', 'claude_m2', 'x']] as const) {
    test(`${role} sees what ${who} sees, whatever request.jwt.claims says`, async () => {
      const readable = async (relation: string) => {
        const { rows } = await db.query<{ ok: boolean }>(`select has_any_column_privilege('claude_reader', $1, 'select') as ok`, [
          `public.${relation}`,
        ])
        return rows[0].ok
      }
      await expectIsolation(who, async (sql) => {
        const relation = /from public\.(\w+)$/.exec(sql)![1]
        if (!(await readable(relation))) return allowedRows(sql) // heartbeat: no grant to Claude; privileges.test.ts covers it
        return asClaude(db, role, async (tx) => (await tx.query<{ k: string }>(sql)).rows.map((r) => r.k), world.users[spoof])
      })
    })
  }

  // For a relation Claude may not read at all, isolation is vacuous: report what the rule allows.
  async function allowedRows(sql: string): Promise<string[]> {
    const relation = /from public\.(\w+)$/.exec(sql)![1]
    const rule = RULES[relation]
    const { rows } = await db.query<{ k: string }>(`select (${rule.key}) as k from public.${relation} where (${rule.scope}) = 'public'`)
    return rows.map((r) => r.k)
  }

  test('a Claude role without a profile sees nothing', async () => {
    await db.exec(`create role claude_nobody nologin inherit in role claude_reader`)
    const rows = await asClaude(db, 'claude_nobody', async (tx) =>
      (await tx.query(`select id from public.transactions union all select id from public.budgets`)).rows,
    world.users.w)
    expect(rows).toEqual([])
  })

  // AGENTS.md decision 5: login is password-only (by design), so a JWT caller
  // is the user its sub names, whatever its aal claim says (migration 20261022100000)
  for (const [title, claims] of [['no aal claim (a password session)', {}], ['aal1', { aal: 'aal1' }]] as const) {
    test(`a JWT with ${title} sees its own budgets, and only those, and the writers accept it`, async () => {
      const w = world.users.w
      await expectIsolation('w', (sql) =>
        asUser(db, w, async (tx) => (await tx.query<{ k: string }>(sql)).rows.map((r) => r.k), claims))
      const W = world.budgets.W
      await asUser(db, w, (tx) => tx.query(`select public.set_memo($1, 'password only')`, [W.plain]), claims)
      const { rows: memo } = await db.query<{ memo: string }>(`select memo from public.transactions where id = $1`, [W.plain])
      expect(memo).toEqual([{ memo: 'password only' }])
      const months = await asUser(db, w, async (tx) => (await tx.query(
        `select * from public.budget_months($1, '2026-10-01', '2026-10-01', '2026-10-21')`, [W.budget])).rows, claims)
      expect(months).toHaveLength(1)
      await expect(asUser(db, w, (tx) => tx.query(`select * from public.budget_months($1, '2026-10-01', '2026-10-01', '2026-10-21')`,
        [world.budgets.S.budget]), claims)).rejects.toThrow(/not a member/)
    })
  }

  test('a JWT without sub sees only public rows and every writer refuses it', async () => {
    const claims = { sub: undefined }
    const w = world.users.w
    for (const { name } of await relations()) {
      const rule = RULES[name]
      const { rows: all } = await db.query<{ k: string; scope: string | null }>(
        `select (${rule.key}) as k, (${rule.scope}) as scope from public.${name}`)
      const want = [...new Set(all.filter((r) => r.scope === 'public').map((r) => r.k))].sort()
      const got = [...new Set(await asUser(db, w, async (tx) =>
        (await tx.query<{ k: string }>(`select (${rule.key}) as k from public.${name}`)).rows.map((r) => r.k), claims))].sort()
      expect({ relation: name, rows: got }).toEqual({ relation: name, rows: want })
    }
    const W = world.budgets.W
    for (const [sql, params] of [
      [`select public.set_memo($1, 'no user')`, [W.plain]],
      [`select public.add_transaction($1, '2026-10-10', -100)`, [W.current]],
      [`select * from public.budget_months($1, '2026-10-01', '2026-10-01', '2026-10-21')`, [W.budget]],
    ] as const) {
      await expect(asUser(db, w, (tx) => tx.query(sql, [...params]), claims), sql).rejects.toThrow(/signed-in user is required/)
    }
    await expect(asUser(db, w, (tx) => tx.query(`insert into public.categories (budget_id, name) values ($1, 'Sneaky')`,
      [W.budget]), claims)).rejects.toThrow(/row-level security/)
  })

  test('the engine refuses a budget the caller is not a member of, on both paths', async () => {
    const calls = [
      `select * from public.budget_months($1, '2026-01-01', '2027-12-01', '2026-10-21')`,
      `select * from public.category_months($1, '2026-01-01', '2027-12-01', '2026-10-21')`,
      `select * from public.account_balances($1, '2026-10-21')`,
    ]
    for (const call of calls) {
      await expect(asUser(db, world.users.w, (tx) => tx.query(call, [world.budgets.S.budget]))).rejects.toThrow(/not a member/)
      await expect(asClaude(db, 'claude_m1', (tx) => tx.query(call, [world.budgets.S.budget]), world.users.s))
        .rejects.toThrow(/not a member/)
      const { rows } = await asClaude(db, 'claude_m1', (tx) => tx.query(call, [world.budgets.H.budget]))
      expect(rows.length).toBeGreaterThan(0)
    }
  })
})

describe('writes stay inside the caller\'s budgets', () => {
  const W = () => world.budgets.W
  const S = () => world.budgets.S

  test('inserting into another budget is refused by the policy', async () => {
    for (const sql of [
      `insert into public.categories (budget_id, name) values ($1, 'Sneaky')`,
      `insert into public.payees (budget_id, name) values ($1, 'Sneaky')`,
    ]) {
      await expect(asUser(db, world.users.w, (tx) => tx.query(sql, [S().budget])), sql).rejects.toThrow(/row-level security/)
    }
  })

  test("another budget's rows cannot be updated: nothing matches", async () => {
    const { affectedRows } = await asUser(db, world.users.w, (tx) =>
      tx.query(`update public.categories set note = 'mine now' where budget_id = $1`, [S().budget]))
    expect(affectedRows).toBe(0)
  })

  test('the register is written only through the writers: no direct insert or update, not even of a memo', async () => {
    for (const sql of [
      `insert into public.transactions (budget_id, account_id, date, amount) values ('${W().budget}', '${W().current}', '2026-10-10', -100)`,
      `update public.transactions set amount = -1 where id = '${W().plain}'`,
      `update public.transactions set memo = 'direct' where id = '${W().plain}'`,
      `update public.transactions set deleted_at = now() where id = '${W().plain}'`,
      `insert into public.transaction_lines (transaction_id, budget_id, amount, amount_budget) values ('${W().split}', '${W().budget}', 0, 0)`,
      `update public.transaction_lines set category_id = null where id = '${W().lineFun}'`,
      `insert into public.transfers (budget_id, date) values ('${W().budget}', '2026-10-10')`,
      `update public.transfers set date = '2026-10-11' where id = '${W().transfer}'`,
    ]) {
      await expect(asUser(db, world.users.w, (tx) => tx.query(sql)), sql).rejects.toThrow(/permission denied/)
    }
  })

  test('a row cannot point at another budget\'s category, account or transfer', async () => {
    // the composite keys hold for the writers (the owner) too
    await expect(asWriter(db, world.users.w, (tx) => tx.query(
      `insert into public.transactions (budget_id, account_id, date, amount, category_id) values ($1, $2, '2026-10-10', -100, $3)`,
      [W().budget, W().current, S().fun]))).rejects.toThrow(/foreign key/)
    await expect(asWriter(db, world.users.w, (tx) => tx.query(
      `update public.transactions set category_id = $2 where id = $1`, [W().plain, S().fun]))).rejects.toThrow(/foreign key/)
    await expect(asUser(db, world.users.w, (tx) => tx.query(
      `update public.payees set default_category_id = $2 where id = $1`, [W().payee, S().fun]))).rejects.toThrow(/foreign key/)
  })

  test('budget_id, on_budget and currency are not updatable; nothing is deletable', async () => {
    for (const sql of [
      `update public.transactions set budget_id = '${S().budget}' where id = '${W().plain}'`,
      `update public.accounts set on_budget = false where id = '${W().current}'`,
      `update public.accounts set currency = 'USD' where id = '${W().current}'`,
      `update public.assignments set amount = 1 where budget_id = '${W().budget}'`,
      `delete from public.transactions where id = '${W().plain}'`,
      `delete from public.transaction_lines where id = '${W().lineFun}'`,
      `insert into public.budget_members (budget_id, user_id) values ('${S().budget}', '${world.users.w}')`,
    ]) {
      await expect(asUser(db, world.users.w, (tx) => tx.query(sql)), sql).rejects.toThrow(/permission denied/)
    }
  })

  test('Claude roles cannot write any table directly', async () => {
    for (const sql of [
      `insert into public.payees (budget_id, name) values ('${W().budget}', 'Claude was here')`,
      `insert into public.categories (budget_id, name) values ('${W().budget}', 'Claude was here')`,
      `update public.transactions set memo = 'x' where id = '${W().plain}'`,
      `update public.transactions set approved = true where id = '${W().plain}'`,
      `delete from public.audit_log`,
    ]) {
      await expect(asClaude(db, 'claude_m1', (tx) => tx.query(sql)), sql).rejects.toThrow(/permission denied/)
    }
  })

  test('the connection secrets are not readable by app roles', async () => {
    for (const run of [
      (sql: string) => asUser(db, world.users.w, (tx) => tx.query(sql)),
      (sql: string) => asClaude(db, 'claude_m1', (tx) => tx.query(sql)),
    ]) {
      await expect(run(`select session_id from public.bank_connections`)).rejects.toThrow(/permission denied/)
      await expect(run(`select auth_state from public.bank_connections`)).rejects.toThrow(/permission denied/)
      const { rows } = await run(`select id, status from public.bank_connections`)
      expect(rows.length).toBe(1)
    }
  })

  test('a bank account maps only to an account in a budget its owner belongs to', async () => {
    const { rows } = await db.query<{ id: string }>(
      `select ba.id from public.bank_accounts ba join public.bank_connections c on c.id = ba.connection_id
       where c.owner_user_id = $1 and ba.account_id is null`, [world.users.w])
    await expect(asUser(db, world.users.w, (tx) => tx.query(
      `update public.bank_accounts set account_id = $2 where id = $1`, [rows[0].id, S().savings]))).rejects.toThrow(/connection owner/)
    await asUser(db, world.users.w, (tx) => tx.query(
      `update public.bank_accounts set account_id = $2 where id = $1`, [rows[0].id, W().savings]))
    await db.query(`update public.bank_accounts set account_id = null where id = $1`, [rows[0].id])
  })
})

// M5 (AGENTS.md decisions 6 and 7; data-model.md §3 "Privacy outcome"): each person's Claude reads
// that person's budget and Household, and nothing of the other person's budget, through every
// relation and every function it may call; a JWT that names no user reads nothing of any budget.
describe('Claude sessions (M5)', () => {
  const BUDGET_SCOPED = [
    'accounts', 'assignments', 'audit_log', 'categories', 'category_groups', 'import_batches', 'month_summary_cache',
    'payee_aliases', 'payee_keys', 'payee_merges', 'payees', 'scheduled_transactions', 'target_snoozes', 'targets', 'transaction_lines', 'transactions',
    'transfers', 'v_audit', 'v_budget_lines', 'v_category_trends', 'v_contributions', 'v_month_summary', 'v_net_worth',
    'v_net_worth_monthly', 'v_payee_monthly', 'v_scheduled', 'v_transactions', 'v_unapproved', 'v_uncategorised',
  ]
  const cases = [
    { role: 'claude_m1', who: 'w', mine: 'W', theirs: 'S', other: 's' },
    { role: 'claude_m2', who: 's', mine: 'S', theirs: 'W', other: 'w' },
  ] as const

  for (const { role, who, mine, theirs, other } of cases) {
    test(`${role} sees Budget ${mine} and Household, and nothing of Budget ${theirs}, in every budget-scoped relation`, async () => {
      const spoof = world.users[other] // a raw SQL session may claim to be the other person; it is ignored
      const names = await asClaude(db, role, async (tx) =>
        (await tx.query<{ name: string }>(`select name from public.budgets order by name`)).rows.map((r) => r.name), spoof)
      expect(names).toEqual([`Budget H`, `Budget ${mine}`].sort())
      for (const relation of BUDGET_SCOPED) {
        const seen = await asClaude(db, role, async (tx) =>
          (await tx.query<{ b: string }>(`select distinct budget_id::text as b from public.${relation}`)).rows.map((r) => r.b), spoof)
        expect({ relation, budgets: seen.sort() })
          .toEqual({ relation, budgets: [world.budgets[mine].budget, world.budgets.H.budget].sort() })
      }
      const review = await asClaude(db, role, async (tx) =>
        (await tx.query<{ b: string | null }>(`select distinct budget_id::text as b from public.v_review`)).rows.map((r) => r.b), spoof)
      expect(review).not.toContain(world.budgets[theirs].budget)
      // feeds: their own connections' and any feed linked into Household; never the other's personal one
      const feeds = await asClaude(db, role, async (tx) => (await tx.query<{ owner: string; budget: string | null }>(
        `select owner_user_id::text as owner, budget_id::text as budget from public.v_connection_health('2026-10-21')`)).rows, spoof)
      expect(feeds.length).toBeGreaterThan(0)
      for (const f of feeds) {
        expect(f.owner === world.users[who] || f.budget === world.budgets.H.budget, JSON.stringify(f)).toBe(true)
        expect(f.budget).not.toBe(world.budgets[theirs].budget)
      }
    })

    test(`${role}'s read functions and writers refuse Budget ${theirs}`, async () => {
      const T = world.budgets[theirs]
      const calls: [string, unknown[], RegExp][] = [
        [`select public.rules_health($1, '2026-10-21')`, [T.budget], /not a member/],
        [`select public.sync_health($1)`, [T.budget], /not a member/],
        [`select * from public.budget_months($1, '2026-10-01', '2026-10-01', '2026-10-21')`, [T.budget], /not a member/],
        [`select * from public.category_months($1, '2026-10-01', '2026-10-01', '2026-10-21')`, [T.budget], /not a member/],
        [`select * from public.account_balances($1, '2026-10-21')`, [T.budget], /not a member/],
        [`select * from public.transfer_candidates($1)`, [T.plain], /no live transaction/],
        [`select * from public.fx_transfer_candidates($1)`, [T.plain], /no live transaction/],
        [`select public.set_category($1, $2)`, [T.plain, T.rent], /no live transaction/],
        [`select public.set_payee($1, 'Mine now')`, [T.plain], /no live transaction/],
        [`select public.set_memo($1, 'mine now')`, [T.plain], /no live transaction/],
        [`select public.approve(array[$1]::uuid[])`, [T.plain], /every id must be a live transaction/],
        [`select public.add_payee_alias($1, 'SHOP', 'exact', 'Shop', null, false)`, [T.budget], /not a member/],
        [`select public.apply_rules($1)`, [T.budget], /not a member/],
        [`select public.link_transfer($1, $2)`, [T.plain, T.start], /no live transaction/],
        [`select public.unlink_transfer($1)`, [T.transfer], /no transfer/],
        // 2026-10-25: categories and groups (claude-categories.test.ts)
        [`select public.add_category_group($1, 'Mine now')`, [T.budget], /not a member/],
        [`select public.add_category($1, 'Mine now')`, [T.group], /no category group/],
        [`select public.update_category_group($1, 'Mine now')`, [T.group], /no category group/],
        [`select public.delete_category_group($1, null)`, [T.group], /no category group/],
        [`select public.update_category($1, 'Mine now')`, [T.rent], /no category/],
        [`select public.delete_category($1, $2)`, [T.fun, T.rent], /no category/],
      ]
      for (const [sql, params, error] of calls) {
        await expect(asClaude(db, role, (tx) => tx.query(sql, params), world.users[other]), sql).rejects.toThrow(error)
      }
      const { rows } = await db.query<{ n: number }>(
        `select count(*)::int as n from public.audit_log where budget_id = $1 and actor = $2`, [T.budget, `claude:${role}`])
      expect(rows[0].n).toBe(0)
    })
  }

  const startingPoints = `
    select (select count(*) from public.budgets)::int + (select count(*) from public.v_transactions)::int
         + (select count(*) from public.v_review)::int + (select count(*) from public.v_contributions)::int
         + (select count(*) from public.v_audit)::int
         + (select count(*) from public.v_connection_health('2026-10-21'))::int as n`

  test('a JWT without sub sees nothing of any budget where Claude starts, and no bank feed', async () => {
    for (const who of ['w', 's'] as const) {
      const seen = await asUser(db, world.users[who], async (tx) =>
        (await tx.query<{ n: number }>(startingPoints)).rows[0].n, { sub: undefined })
      expect({ who, seen }).toEqual({ who, seen: 0 })
    }
  })

  test('a password session (no aal claim, or aal1) sees its own budgets where Claude starts', async () => {
    for (const claims of [{}, { aal: 'aal1' }]) {
      for (const who of ['w', 's'] as const) {
        const budgets = await asUser(db, world.users[who], async (tx) =>
          (await tx.query<{ id: string }>(`select id::text as id from public.budgets`)).rows.map((r) => r.id), claims)
        expect(budgets.sort()).toEqual(world.members[who].map((k) => world.budgets[k].budget).sort())
        const seen = await asUser(db, world.users[who], async (tx) =>
          (await tx.query<{ n: number }>(startingPoints)).rows[0].n, claims)
        expect(seen).toBeGreaterThan(budgets.length)
      }
    }
  })
})
