// The triggers of data-model.md §2: transfer and split integrity at commit (decision 4),
// budget-currency amounts (rules §12), account and category guards (rules §10), bank
// account mapping, bookkeeping columns and the audit log (decision 9). Each rejection case
// runs in its own transaction against the seeded world and leaves it unchanged. Writes to the
// register run asWriter (the user's claims, the owner's privileges), as the writers make them:
// the app has no direct write grant there.
import type { PGlite, Transaction } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { asClaude, asUser, asWriter, freshDb } from './harness'
import { seedWorld, type BudgetIds, type World } from './seed'

let db: PGlite
let world: World
let W: BudgetIds
let S: BudgetIds
beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
  W = world.budgets.W
  S = world.budgets.S
})

const tx = <T>(fn: (t: Transaction) => Promise<T>) => db.transaction(fn)
const one = async (t: Transaction | PGlite, sql: string, params: unknown[] = []) =>
  (await t.query<{ id: string }>(sql, params)).rows[0].id

/** A new transfer between two accounts of W, inside the given transaction. */
async function transfer(t: Transaction, from: string, to: string, amount: number, date = '2026-10-10') {
  const id = await one(t, `insert into public.transfers (budget_id, date) values ($1, $2) returning id`, [W.budget, date])
  const { rows } = await t.query<{ id: string }>(
    `insert into public.transactions (budget_id, account_id, date, amount, transfer_id)
     values ($1, $2, $4, $5, $6), ($1, $3, $4, $7, $6) returning id`,
    [W.budget, from, to, date, -amount, id, amount],
  )
  return { id, from: rows[0].id, to: rows[1].id }
}

async function row(id: string) {
  const { rows } = await db.query<Record<string, unknown>>(
    `select date::text, amount::text, amount_budget::text, fx_rate_micro::text, version, deleted_at is not null as deleted
     from public.transactions where id = $1`, [id])
  return rows[0]
}

describe('transfer_check (deferred, both tables)', () => {
  test('two balanced sides in different accounts commit', async () => {
    const x = await tx((t) => transfer(t, W.current, W.savings, 2500))
    expect((await row(x.to)).amount_budget).toBe('2500')
  })

  test('a third side is refused at commit', async () => {
    const x = await tx((t) => transfer(t, W.current, W.savings, 2500))
    await expect(tx((t) => t.query(
      `insert into public.transactions (budget_id, account_id, date, amount, transfer_id) values ($1, $2, '2026-10-10', 0, $3)`,
      [W.budget, W.brokerage, x.id]))).rejects.toThrow(/3 live sides; a transfer has exactly two/)
  })

  test('a lone side is refused at commit', async () => {
    await expect(tx(async (t) => {
      const id = await one(t, `insert into public.transfers (budget_id, date) values ($1, '2026-10-10') returning id`, [W.budget])
      await t.query(`insert into public.transactions (budget_id, account_id, date, amount, transfer_id)
                     values ($1, $2, '2026-10-10', -100, $3)`, [W.budget, W.current, id])
    })).rejects.toThrow(/1 live sides/)
  })

  test('editing one side only is refused; editing both in one statement is accepted', async () => {
    const x = await tx((t) => transfer(t, W.current, W.savings, 2500))
    await expect(asWriter(db, world.users.w, (u) =>
      u.query(`update public.transactions set amount = -3000 where id = $1`, [x.from]))).rejects.toThrow(/do not net to zero/)
    await asWriter(db, world.users.w, (u) => u.query(
      `update public.transactions set amount = case when amount < 0 then -3000 else 3000 end where transfer_id = $1`, [x.id]))
    expect((await row(x.to)).amount).toBe('3000')
  })

  test('a side in another budget is refused by the composite keys', async () => {
    const x = await tx((t) => transfer(t, W.current, W.savings, 2500))
    await expect(tx((t) => t.query(
      `insert into public.transactions (budget_id, account_id, date, amount, transfer_id) values ($1, $2, '2026-10-10', 0, $3)`,
      [S.budget, S.current, x.id]))).rejects.toThrow(/foreign key/)
    await expect(tx((t) => t.query(
      `update public.transaction_lines set transfer_id = $2 where id = $1`, [S.lineNone, x.id]))).rejects.toThrow(/foreign key/)
  })

  test('a side on another date is refused: by the key for a row, at commit for a split line', async () => {
    const x = await tx((t) => transfer(t, W.current, W.savings, 2500))
    await expect(tx((t) => t.query(`update public.transactions set date = '2026-10-11' where id = $1`, [x.from])))
      .rejects.toThrow(/foreign key/)
    // a split line takes its date from the parent row
    await expect(tx(async (t) => {
      const id = await one(t, `insert into public.transfers (budget_id, date) values ($1, '2026-10-20') returning id`, [W.budget])
      await t.query(`update public.transaction_lines set transfer_id = $2, category_id = null where id = $1`, [W.lineNone, id])
      await t.query(`insert into public.transactions (budget_id, account_id, date, amount, transfer_id)
                     values ($1, $2, '2026-10-20', 1000, $3)`, [W.budget, W.savings, id])
    })).rejects.toThrow(/must be dated 2026-10-20/)
  })

  test('deleting one side is refused; deleting both in one statement is accepted', async () => {
    const x = await tx((t) => transfer(t, W.current, W.savings, 2500))
    await expect(asWriter(db, world.users.w, (u) =>
      u.query(`update public.transactions set deleted_at = now() where id = $1`, [x.from]))).rejects.toThrow(/1 live sides/)
    await asWriter(db, world.users.w, (u) =>
      u.query(`update public.transactions set deleted_at = now() where transfer_id = $1`, [x.id]))
    expect((await row(x.from)).deleted).toBe(true)
    expect((await row(x.to)).deleted).toBe(true)
  })

  test('a transfer never joins an account to itself', async () => {
    await expect(tx((t) => transfer(t, W.current, W.current, 2500))).rejects.toThrow(/joins an account to itself/)
  })

  test('a transfer between two on-budget accounts carries no category', async () => {
    await expect(tx(async (t) => {
      const x = await transfer(t, W.current, W.savings, 2500)
      await t.query(`update public.transactions set category_id = $2 where id = $1`, [x.from, W.fun])
    })).rejects.toThrow(/cannot have a category/)
    // between on- and off-budget, the on-budget side may
    const x = await tx(async (t) => {
      const x = await transfer(t, W.current, W.brokerage, 2500)
      await t.query(`update public.transactions set category_id = $2 where id = $1`, [x.from, W.fun])
      return x
    })
    expect(x.id).toBeTruthy()
  })

  test('re-dating the parent re-dates both sides', async () => {
    const x = await tx((t) => transfer(t, W.current, W.savings, 2500))
    await asWriter(db, world.users.w, (u) => u.query(`update public.transfers set date = '2026-10-12' where id = $1`, [x.id]))
    expect((await row(x.from)).date).toBe('2026-10-12')
    expect((await row(x.to)).date).toBe('2026-10-12')
  })

  test('the check takes a transaction-scoped advisory lock on the transfer', async () => {
    const locks = await tx(async (t) => {
      await transfer(t, W.current, W.savings, 2500)
      await t.exec('set constraints all immediate')
      return (await t.query<{ n: number }>(
        `select count(*)::int as n from pg_locks where locktype = 'advisory' and classid = 4201`)).rows[0].n
    })
    expect(locks).toBeGreaterThan(0)
  })
})

describe('line_sum_check (deferred, both tables)', () => {
  async function split(t: Transaction, lines: number[], amount = -3000) {
    const id = await one(t, `insert into public.transactions (budget_id, account_id, date, amount, is_split)
                             values ($1, $2, '2026-10-10', $3, true) returning id`, [W.budget, W.current, amount])
    for (const [i, a] of lines.entries()) {
      await t.query(`insert into public.transaction_lines (transaction_id, budget_id, amount, category_id, sort_order)
                     values ($1, $2, $3, $4, $5)`, [id, W.budget, a, W.fun, i])
    }
    return id
  }

  test('lines summing to the parent commit', async () => {
    expect(await tx((t) => split(t, [-1000, -2000]))).toBeTruthy()
  })

  test('lines that do not sum to the parent are refused', async () => {
    await expect(tx((t) => split(t, [-1000, -1500]))).rejects.toThrow(/do not sum to its amount/)
  })

  test('a split with fewer than two lines is refused', async () => {
    await expect(tx((t) => split(t, [-3000]))).rejects.toThrow(/at least two/)
  })

  test('editing the parent amount without its lines is refused', async () => {
    const id = await tx((t) => split(t, [-1000, -2000]))
    await expect(asWriter(db, world.users.w, (u) =>
      u.query(`update public.transactions set amount = -4000 where id = $1`, [id]))).rejects.toThrow(/do not sum/)
  })

  test('lines on a row that is not a split are refused', async () => {
    await expect(tx((t) => t.query(
      `insert into public.transaction_lines (transaction_id, budget_id, amount, sort_order) values ($1, $2, -1000, 0)`,
      [W.plain, W.budget]))).rejects.toThrow(/is not a split/)
  })

  test('a soft-deleted split is not checked', async () => {
    const id = await tx((t) => split(t, [-1000, -2000]))
    await asWriter(db, world.users.w, (u) => u.query(`update public.transactions set deleted_at = now() where id = $1`, [id]))
    expect((await row(id)).deleted).toBe(true)
  })
})

describe('compute_amount_budget (rules §12)', () => {
  const insert = (t: Transaction | PGlite, account: string, date: string, amount: number, extra = '') =>
    one(t, `insert into public.transactions (budget_id, account_id, date, amount, amount_budget, amount_budget_overridden)
            values ($1, $2, $3, $4, ${extra || 'null, false'}) returning id`, [W.budget, account, date, amount])

  test('a row in the budget currency carries its own amount, whatever is sent', async () => {
    const id = await insert(db, W.current, '2026-10-10', -1234, '999, false')
    expect(await row(id)).toMatchObject({ amount_budget: '-1234', fx_rate_micro: null })
  })

  test('a foreign row uses the latest rate on or before its date, and is repriced when re-dated', async () => {
    const id = await insert(db, W.usd, '2026-10-10', -11000)
    expect(await row(id)).toMatchObject({ amount_budget: '-10000', fx_rate_micro: '1100000' })
    await db.query(`update public.transactions set date = '2026-10-15' where id = $1`, [id])
    expect(await row(id)).toMatchObject({ amount_budget: '-10185', fx_rate_micro: '1080000' })
  })

  test('no rate on or before the date is an error', async () => {
    await expect(insert(db, W.usd, '2026-09-01', -100)).rejects.toThrow(/no USD rate on or before 2026-09-01/)
  })

  test('an override is kept and stores the implied rate', async () => {
    const id = await insert(db, W.usd, '2026-10-10', -11000, '-9900, true')
    expect(await row(id)).toMatchObject({ amount_budget: '-9900', fx_rate_micro: '1111111' })
  })

  test('an override on a row in the budget currency is refused, on insert and on update', async () => {
    await expect(asWriter(db, world.users.w, (u) => insert(u, W.current, '2026-10-10', -1000, '-99999, true')))
      .rejects.toThrow(/overridden only on a row in a foreign-currency account/)
    await expect(asWriter(db, world.users.w, (u) => u.query(
      `update public.transactions set amount_budget = -99999, amount_budget_overridden = true where id = $1`, [W.plain])))
      .rejects.toThrow(/overridden only on a row in a foreign-currency account/)
  })

  test('a cross-currency transfer is priced from the EUR side, whichever side is written first', async () => {
    for (const order of ['usd-first', 'eur-first']) {
      const sides = await tx(async (t) => {
        const id = await one(t, `insert into public.transfers (budget_id, date) values ($1, '2026-10-10') returning id`, [W.budget])
        const usd = () => one(t, `insert into public.transactions (budget_id, account_id, date, amount, transfer_id)
                                  values ($1, $2, '2026-10-10', -10800, $3) returning id`, [W.budget, W.usd, id])
        const eur = () => one(t, `insert into public.transactions (budget_id, account_id, date, amount, transfer_id)
                                  values ($1, $2, '2026-10-10', 9500, $3) returning id`, [W.budget, W.current, id])
        return order === 'usd-first' ? { usd: await usd(), eur: await eur() } : { eur: await eur(), usd: await usd() }
      })
      expect({ order, ...(await row(sides.usd)) }).toMatchObject({ order, amount_budget: '-9500', fx_rate_micro: '1136842' })
      expect({ order, ...(await row(sides.eur)) }).toMatchObject({ order, amount_budget: '9500', fx_rate_micro: null })
    }
  })

  test('an override on one side of a transfer applies to both', async () => {
    const sides = await tx(async (t) => {
      const id = await one(t, `insert into public.transfers (budget_id, date) values ($1, '2026-10-10') returning id`, [W.budget])
      const { rows } = await t.query<{ id: string }>(
        `insert into public.transactions (budget_id, account_id, date, amount, amount_budget, amount_budget_overridden, transfer_id)
         values ($1, $2, '2026-10-10', -10800, -9000, true, $4), ($1, $3, '2026-10-10', 9000, null, false, $4) returning id`,
        [W.budget, W.usd, W.savings, id])
      return rows
    })
    expect(await row(sides[0].id)).toMatchObject({ amount_budget: '-9000' })
    expect(await row(sides[1].id)).toMatchObject({ amount_budget: '9000' })
  })

  test('a transfer is priced when written: a later rate and a memo edit leave the other side alone', async () => {
    // CHF and GBP accounts of their own, so the backfilled rate touches no other test's rows
    const account = (name: string, currency: string) => one(db,
      `insert into public.accounts (budget_id, name, kind, on_budget, currency, opened_on)
       values ($1, $2, 'checking', true, $3, '2026-10-01') returning id`, [W.budget, name, currency])
    const chf = await account('CHF Pocket', 'CHF')
    const gbp = await account('GBP Pocket', 'GBP')
    await db.query(`insert into public.fx_rates (currency, date, rate_micro) values ('CHF', '2026-10-01', 1000000)`)
    const sides = await tx(async (t) => {
      const id = await one(t, `insert into public.transfers (budget_id, date) values ($1, '2026-10-12') returning id`, [W.budget])
      const { rows } = await t.query<{ id: string }>(
        `insert into public.transactions (budget_id, account_id, date, amount, transfer_id)
         values ($1, $2, '2026-10-12', -10000, $4), ($1, $3, '2026-10-12', 8500, $4) returning id`, [W.budget, chf, gbp, id])
      return { id, chf: rows[0].id, gbp: rows[1].id }
    })
    const before = await row(sides.chf)
    expect(before).toMatchObject({ amount_budget: '-10000', fx_rate_micro: '1000000' })
    await db.query(`insert into public.fx_rates (currency, date, rate_micro) values ('CHF', '2026-10-11', 1250000)`)
    await asWriter(db, world.users.w, (u) => u.query(`update public.transactions set memo = 'fees' where id = $1`, [sides.gbp]))
    await asWriter(db, world.users.w, (u) => u.query(`update public.transactions set approved = true where id = $1`, [sides.gbp]))
    expect(await row(sides.chf)).toEqual(before)
    // an edit to the amounts is a new write, priced at the rate known now
    await asWriter(db, world.users.w, (u) => u.query(
      `update public.transactions set amount = case when amount < 0 then -12500 else 9000 end where transfer_id = $1`, [sides.id]))
    expect(await row(sides.chf)).toMatchObject({ amount_budget: '-10000', fx_rate_micro: '1250000' })
    expect(await row(sides.gbp)).toMatchObject({ amount_budget: '10000', fx_rate_micro: '900000' })
  })
})

describe('guards', () => {
  test('on_budget and currency never change, not even for postgres', async () => {
    await expect(db.query(`update public.accounts set on_budget = false where id = $1`, [W.current])).rejects.toThrow(/for life/)
    await expect(db.query(`update public.accounts set currency = 'GBP' where id = $1`, [W.usd])).rejects.toThrow(/currency cannot change/)
  })

  test('an account closes only at a zero balance in both currencies', async () => {
    await expect(asUser(db, world.users.w, (u) =>
      u.query(`update public.accounts set closed_at = now() where id = $1`, [W.current]))).rejects.toThrow(/close it at zero/)
    const empty = await one(db, `insert into public.accounts (budget_id, name, kind, on_budget, opened_on)
                                  values ($1, 'Empty', 'cash', true, '2026-10-01') returning id`, [W.budget])
    await asUser(db, world.users.w, (u) => u.query(`update public.accounts set closed_at = now() where id = $1`, [empty]))
  })

  test('rows and split lines in off-budget accounts, and split parents, carry no category', async () => {
    await expect(asWriter(db, world.users.w, (u) => u.query(
      `insert into public.transactions (budget_id, account_id, date, amount, category_id) values ($1, $2, '2026-10-10', -500, $3)`,
      [W.budget, W.brokerage, W.fun]))).rejects.toThrow(/off-budget accounts have no category/)
    await expect(asWriter(db, world.users.w, (u) => u.query(
      `update public.transactions set category_id = $2 where id = $1`, [W.split, W.fun])))
      .rejects.toThrow(/a split carries its categories on its lines/)
    await expect(tx(async (t) => {
      const parent = await one(t, `insert into public.transactions (budget_id, account_id, date, amount, is_split)
                                   values ($1, $2, '2026-10-10', -500, true) returning id`, [W.budget, W.brokerage])
      await t.query(`insert into public.transaction_lines (transaction_id, budget_id, amount, category_id, sort_order)
                     values ($1, $2, -500, $3, 0)`, [parent, W.budget, W.fun])
    })).rejects.toThrow(/split lines in off-budget accounts have no category/)
  })

  test('a category is deleted only once empty; Inflow: Ready to Assign never', async () => {
    await expect(asUser(db, world.users.w, (u) =>
      u.query(`update public.categories set deleted_at = now() where id = $1`, [W.fun]))).rejects.toThrow(/still has/)
    await expect(asUser(db, world.users.w, (u) =>
      u.query(`update public.categories set deleted_at = now() where id = $1`, [W.inflow]))).rejects.toThrow(/cannot be deleted/)
    const spare = await one(db, `insert into public.categories (budget_id, name) values ($1, 'Spare') returning id`, [W.budget])
    await asUser(db, world.users.w, (u) => u.query(`update public.categories set deleted_at = now() where id = $1`, [spare]))
  })
})

describe('bookkeeping', () => {
  test('every update bumps version and updated_at', async () => {
    const before = await db.query<{ version: number; updated_at: string }>(
      `select version, updated_at::text from public.transactions where id = $1`, [W.start])
    await asWriter(db, world.users.w, (u) => u.query(`update public.transactions set memo = 'opening' where id = $1`, [W.start]))
    const after = await db.query<{ version: number; updated_at: string }>(
      `select version, updated_at::text from public.transactions where id = $1`, [W.start])
    expect(after.rows[0].version).toBe(before.rows[0].version + 1)
    expect(after.rows[0].updated_at >= before.rows[0].updated_at).toBe(true)
  })
})

describe('audit', () => {
  const lastAudit = (key: string) => db.query<Record<string, unknown>>(
    `select budget_id, actor, table_name, row_key, action, old, new, xact::text from public.audit_log
     where row_key ->> 'id' = $1 or row_key ->> 'category_id' = $1 order by id desc limit 1`, [key])

  test('an update records only the changed keys, with budget, key, actor and transaction', async () => {
    await asWriter(db, world.users.w, (u) => u.query(`update public.transactions set memo = 'audited' where id = $1`, [W.plain]))
    const { rows } = await lastAudit(W.plain)
    expect(rows[0]).toMatchObject({
      budget_id: W.budget, actor: `user:${world.users.w}`, table_name: 'transactions', row_key: { id: W.plain },
      action: 'update', old: { memo: null }, new: { memo: 'audited' },
    })
  })

  test('an insert records the whole row; assignments are keyed by category and month', async () => {
    await asUser(db, world.users.w, (u) => u.query(`select public.assign($1, '2026-12-01', 700, null)`, [W.rent]))
    const { rows } = await lastAudit(W.rent)
    expect(rows[0]).toMatchObject({
      table_name: 'assignments', action: 'insert', row_key: { category_id: W.rent, month: '2026-12-01' },
      new: { amount: 700, budget_id: W.budget },
    })
  })

  test('two writes in one request share the transaction id', async () => {
    await asWriter(db, world.users.w, async (u) => {
      await u.query(`update public.transactions set memo = 'one' where id = $1`, [W.plain])
      await u.query(`update public.transactions set memo = 'two' where id = $1`, [W.start])
    })
    const a = await lastAudit(W.plain)
    const b = await lastAudit(W.start)
    expect(a.rows[0].xact).toBe(b.rows[0].xact)
  })

  test('app.skip_audit is honoured for postgres, ignored for users and Claude roles', async () => {
    const count = async () => (await db.query<{ n: number }>(`select count(*)::int as n from public.audit_log`)).rows[0].n
    let n = await count()
    await tx(async (t) => {
      await t.exec(`set local app.skip_audit = 'on'`)
      await t.query(`update public.transactions set memo = 'bulk' where id = $1`, [W.plain])
    })
    expect(await count()).toBe(n)

    await asWriter(db, world.users.w, async (u) => {
      await u.query(`select set_config('app.skip_audit', 'on', true)`)
      await u.query(`update public.transactions set memo = 'sneaky' where id = $1`, [W.plain])
    })
    expect(await count()).toBe(++n)

    await asClaude(db, 'claude_m1', async (c) => {
      await c.query(`select set_config('app.skip_audit', 'on', true)`)
      await c.query(`select public.set_memo($1, 'claude')`, [W.plain])
    })
    expect(await count()).toBe(++n)
    const { rows } = await lastAudit(W.plain)
    expect(rows[0].actor).toBe('claude:claude_m1')
  })
})
