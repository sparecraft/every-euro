// Scheduled transactions (2026-10-23; docs/data-model.md §4 "Scheduled transactions", §5
// v_scheduled; bank-sync.md §4 step 3): the frequencies and the month-end rule, the nightly run
// (catch-up over missed days, the two cron slots across both DST changes, transfers written as
// save_transfer writes them, pause, closed accounts, a schedule that cannot be entered yet), the
// app's writers (save_scheduled, delete_scheduled, enter_scheduled_now, skip_scheduled_once),
// isolation between budgets, Claude's read-only access, the audit log, a CSV row claiming a
// scheduled row, and that an upcoming occurrence changes no number of the engine. The bank feed's
// claim is in bank-sync.test.ts. Every row here is invented.
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { asClaude, asUser, freshDb } from './harness'
import { seedWorld, type BudgetIds, type World } from './seed'

let db: PGlite
let world: World
let W: BudgetIds
let S: BudgetIds
let H: BudgetIds
/** Today in Europe/Dublin: save_scheduled and enter_scheduled_now follow the clock. */
let today: string
beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
  ;({ W, S, H } = world.budgets)
  today = (await db.query<{ d: string }>(`select ((now() at time zone 'Europe/Dublin')::date)::text as d`)).rows[0]!.d
})

const pg = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows
const asW = async <T>(sql: string, params: unknown[] = []) =>
  asUser(db, world.users.w, async (tx) => (await tx.query<T>(sql, params)).rows)
const asS = async <T>(sql: string, params: unknown[] = []) =>
  asUser(db, world.users.s, async (tx) => (await tx.query<T>(sql, params)).rows)
const failure = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    return e as Error & { code?: string }
  }
  throw new Error('expected a failure')
}
const plusDays = (d: string, n: number) => {
  const t = new Date(`${d}T00:00:00Z`)
  t.setUTCDate(t.getUTCDate() + n)
  return t.toISOString().slice(0, 10)
}

let nAccount = 0
/** A fresh account of budget W (open_account), so tests never share rows. */
async function account(opts: { onBudget?: boolean; currency?: string } = {}) {
  nAccount += 1
  const [{ id }] = await asW<{ id: string }>(`select public.open_account($1, $2, $3, $4, '2026-01-01', 0, $5) as id`,
    [W.budget, `Sched ${nAccount}`, opts.onBudget === false ? 'investment' : 'checking', opts.onBudget ?? true, opts.currency ?? null])
  return id
}

const MONTHLY = ['monthly', 'every_2_months', 'every_3_months', 'every_6_months', 'yearly']
interface Spec {
  account: string
  amount: number
  frequency: string
  next: string
  day?: number
  payee?: string | null
  category?: string | null
  transfer?: string | null
  transferAmount?: number | null
  memo?: string | null
  paused?: boolean
  budget?: string
}
/** A schedule written straight into the table (as the database owner), for the nightly run's tests,
 *  whatever today is; the writers' own checks are tested through save_scheduled below. */
async function schedule(s: Spec) {
  const day = s.day ?? (MONTHLY.includes(s.frequency) ? Number(s.next.slice(8, 10)) : null)
  const [{ id }] = await pg<{ id: string }>(
    `insert into public.scheduled_transactions (budget_id, account_id, payee_id, transfer_account_id, category_id, amount,
                                                transfer_amount, memo, frequency, next_date, day_of_month, paused)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9::public.schedule_frequency, $10, $11, $12) returning id`,
    [s.budget ?? W.budget, s.account, s.payee === undefined ? W.payee : s.payee, s.transfer ?? null,
     s.category === undefined ? W.fun : s.category, s.amount, s.transferAmount ?? null, s.memo ?? null, s.frequency, s.next, day,
     s.paused ?? false])
  return id
}
const run = async (day: string) => (await pg<{ r: Record<string, unknown> }>(`select private.run_scheduled($1) as r`, [day]))[0]!.r
const scheduleRow = async (id: string) => (await pg<{ next_date: string; day_of_month: number | null; paused: boolean; version: number }>(
  `select next_date::text, day_of_month, paused, version from public.scheduled_transactions where id = $1`, [id]))[0]
interface Entered {
  id: string
  account_id: string
  date: string
  amount: number
  amount_budget: number
  category_id: string | null
  payee_id: string | null
  transfer_id: string | null
  memo: string | null
  cleared: string
  approved: boolean
  import_source: string
  scheduled_id: string | null
}
const enteredBy = (id: string) => pg<Entered>(
  `select t.id, t.account_id, t.date::text, t.amount::int, t.amount_budget::int, t.category_id, t.payee_id, t.transfer_id, t.memo,
          t.cleared::text, t.approved, t.import_source::text, t.source_ref ->> 'scheduled_id' as scheduled_id
   from public.transactions t where t.source_ref ->> 'scheduled_id' = $1 and t.deleted_at is null
   order by t.date, t.amount`, [id])

describe('frequencies and the month-end rule', () => {
  const next = async (date: string, frequency: string, day: number | null = null) =>
    (await pg<{ d: string | null }>(`select private.schedule_next($1, $2::public.schedule_frequency, $3)::text as d`,
      [date, frequency, day]))[0]!.d
  const chain = async (date: string, frequency: string, day: number | null, n: number) => {
    const out: string[] = []
    let d: string | null = date
    for (let i = 0; i < n && d; i++) {
      d = await next(d, frequency, day)
      if (d) out.push(d)
    }
    return out
  }

  test('once ends; the weekly ones add 7, 14 and 28 days, across a DST change too', async () => {
    expect(await next('2026-10-23', 'once')).toBe(null)
    expect(await chain('2026-10-21', 'weekly', null, 3)).toEqual(['2026-10-28', '2026-11-04', '2026-11-11'])
    expect(await chain('2027-03-24', 'weekly', null, 2)).toEqual(['2027-03-31', '2027-04-07'])
    expect(await chain('2026-12-25', 'every_2_weeks', null, 3)).toEqual(['2027-01-08', '2027-01-22', '2027-02-05'])
    expect(await chain('2026-10-23', 'every_4_weeks', null, 3)).toEqual(['2026-11-20', '2026-12-18', '2027-01-15'])
  })

  test('the 31st falls on the last day of a shorter month and comes back to the 31st', async () => {
    expect(await chain('2027-01-31', 'monthly', 31, 4)).toEqual(['2027-02-28', '2027-03-31', '2027-04-30', '2027-05-31'])
    expect(await chain('2028-01-31', 'monthly', 31, 2)).toEqual(['2028-02-29', '2028-03-31'])
    expect(await chain('2026-10-30', 'monthly', 30, 4)).toEqual(['2026-11-30', '2026-12-30', '2027-01-30', '2027-02-28'])
    expect(await chain('2026-12-31', 'every_2_months', 31, 3)).toEqual(['2027-02-28', '2027-04-30', '2027-06-30'])
    expect(await chain('2026-11-30', 'every_3_months', 31, 3)).toEqual(['2027-02-28', '2027-05-31', '2027-08-31'])
    expect(await chain('2026-08-31', 'every_6_months', 31, 3)).toEqual(['2027-02-28', '2027-08-31', '2028-02-29'])
    expect(await chain('2028-02-29', 'yearly', 29, 4)).toEqual(['2029-02-28', '2030-02-28', '2031-02-28', '2032-02-29'])
    expect(await chain('2026-11-01', 'monthly', 1, 3)).toEqual(['2026-12-01', '2027-01-01', '2027-02-01'])
    // without a stored day, the date's own day
    expect(await next('2026-10-15', 'monthly')).toBe('2026-11-15')
  })
})

describe('the nightly run', () => {
  test('enters every missed occurrence up to today, dated each one, then moves on; a second run enters nothing', async () => {
    const acct = await account()
    const rent = await schedule({ account: acct, amount: -110000, frequency: 'monthly', next: '2026-08-01', category: W.rent,
                                  memo: 'Flat 2' })
    const r = await run('2026-10-23')
    expect(r).toMatchObject({ today: '2026-10-23', failed: 0 })
    expect((r.entered as number)).toBeGreaterThanOrEqual(3)
    const rows = await enteredBy(rent)
    expect(rows.map((t) => t.date)).toEqual(['2026-08-01', '2026-09-01', '2026-10-01'])
    for (const t of rows) {
      expect(t).toMatchObject({ account_id: acct, amount: -110000, amount_budget: -110000, category_id: W.rent, payee_id: W.payee,
                                memo: 'Flat 2', cleared: 'uncleared', approved: true, import_source: 'scheduled', transfer_id: null })
    }
    expect(await scheduleRow(rent)).toMatchObject({ next_date: '2026-11-01', day_of_month: 1 })
    expect(await run('2026-10-23')).toMatchObject({ entered: 0, failed: 0 })
    expect(await enteredBy(rent)).toHaveLength(3)
    // the run is recorded
    expect(await pg(`select job, status::text, rows_new from public.sync_runs where id = $1`, [r.run_id]))
      .toEqual([{ job: 'scheduled', status: 'ok', rows_new: r.entered }])
  })

  test('catch-up over several missed days of a weekly schedule; a monthly one on the 31st keeps its day', async () => {
    const acct = await account()
    const weekly = await schedule({ account: acct, amount: -6500, frequency: 'weekly', next: '2026-10-16' })
    const month31 = await schedule({ account: acct, amount: -1999, frequency: 'monthly', next: '2026-08-31', day: 31 })
    await run('2026-10-30')
    expect((await enteredBy(weekly)).map((t) => t.date)).toEqual(['2026-10-16', '2026-10-23', '2026-10-30'])
    expect(await scheduleRow(weekly)).toMatchObject({ next_date: '2026-11-06', day_of_month: null })
    expect((await enteredBy(month31)).map((t) => t.date)).toEqual(['2026-08-31', '2026-09-30'])
    expect(await scheduleRow(month31)).toMatchObject({ next_date: '2026-10-31', day_of_month: 31 })
    await run('2026-12-31')
    expect((await enteredBy(month31)).map((t) => t.date)).toEqual(['2026-08-31', '2026-09-30', '2026-10-31', '2026-11-30', '2026-12-31'])
  })

  test('a once schedule is entered once and ends', async () => {
    const acct = await account()
    const once = await schedule({ account: acct, amount: -45000, frequency: 'once', next: '2026-10-20' })
    expect(await run('2026-10-19')).toMatchObject({ entered: 0 })
    expect(await run('2026-10-21')).toMatchObject({ ended: 1 })
    expect((await enteredBy(once)).map((t) => t.date)).toEqual(['2026-10-20'])
    expect(await scheduleRow(once)).toBeUndefined()
    // the audit log keeps the schedule it removed
    expect(await pg(`select action from public.audit_log where table_name = 'scheduled_transactions' and row_key ->> 'id' = $1
                     order by id desc limit 1`, [once])).toEqual([{ action: 'delete' }])
  })

  test('the two cron slots run at 00:10 in Dublin on every day around both DST changes, entering each occurrence once', async () => {
    // pg_cron's 23:10 and 00:10 UTC (migration 20261023120200) and the Dublin date each passes
    const slots: string[] = []
    for (const day of ['2026-10-23', '2026-10-24', '2026-10-25', '2026-10-26', '2027-03-26', '2027-03-27', '2027-03-28', '2027-03-29']) {
      slots.push(`${day} 00:10:00+00`, `${day} 23:10:00+00`)
    }
    const seen = await pg<{ at: string; local: string; d: string }>(
      `select s::text as at, to_char(s at time zone 'Europe/Dublin', 'YYYY-MM-DD HH24:MI') as local,
              ((s at time zone 'Europe/Dublin')::date)::text as d
       from unnest($1::timestamptz[]) s order by s`, [slots])
    // the first slot of each Dublin day is at 00:10 local: 23:10 UTC in summer time, 00:10 UTC in winter
    const firsts = new Map<string, string>()
    for (const s of seen) if (!firsts.has(s.d)) firsts.set(s.d, s.local)
    expect(Object.fromEntries(firsts)).toMatchObject({
      '2026-10-24': '2026-10-24 00:10', '2026-10-25': '2026-10-25 00:10', '2026-10-26': '2026-10-26 00:10',
      '2027-03-28': '2027-03-28 00:10', '2027-03-29': '2027-03-29 00:10', '2027-03-30': '2027-03-30 00:10',
    })
    const acct = await account()
    const nights = async (list: typeof seen, ids: string[]) => {
      const out: Record<string, number> = {}
      for (const s of list) {
        const count = async () => (await Promise.all(ids.map(enteredBy))).reduce((n, rows) => n + rows.length, 0)
        const before = await count()
        await run(s.d)
        const after = await count()
        if (after > before) out[s.local] = after - before
      }
      return out
    }
    // autumn: a weekly schedule due on the Sunday the clocks go back is entered at 00:10 IST
    // (23:10 UTC on Saturday), once, and the next week's occurrence waits
    const autumn = await schedule({ account: acct, amount: -1000, frequency: 'weekly', next: '2026-10-25' })
    expect(await nights(seen.filter((s) => s.d < '2027-01-01'), [autumn])).toEqual({ '2026-10-25 00:10': 1 })
    expect((await enteredBy(autumn)).map((t) => t.date)).toEqual(['2026-10-25'])
    expect(await scheduleRow(autumn)).toMatchObject({ next_date: '2026-11-01' })
    await pg(`update public.scheduled_transactions set paused = true where id = $1`, [autumn])
    // spring: one due on the Sunday they go forward is entered at 00:10 GMT (00:10 UTC), once
    const spring = await schedule({ account: acct, amount: -2000, frequency: 'once', next: '2027-03-28' })
    expect(await nights(seen.filter((s) => s.d > '2027-01-01'), [spring])).toEqual({ '2027-03-28 00:10': 1 })
    expect((await enteredBy(spring)).map((t) => t.date)).toEqual(['2027-03-28'])
  })

  test('a transfer is two sides, written as save_transfer writes them', async () => {
    const from = await account()
    const to = await account()
    const usd = await account({ currency: 'USD' })
    const tracking = await account({ onBudget: false })
    const plain = await schedule({ account: from, amount: -20000, frequency: 'monthly', next: '2026-10-20', transfer: to, payee: null,
                                   category: null, memo: 'Savings' })
    const inflow = await schedule({ account: to, amount: 5000, frequency: 'monthly', next: '2026-10-20', transfer: from, payee: null,
                                    category: null })
    const offBudget = await schedule({ account: from, amount: -30000, frequency: 'monthly', next: '2026-10-20', transfer: tracking,
                                       payee: null, category: W.fun })
    const fx = await schedule({ account: from, amount: -10000, frequency: 'monthly', next: '2026-10-20', transfer: usd, payee: null,
                                category: null, transferAmount: 10800 })
    await run('2026-10-20')
    const sides = async (id: string) => (await enteredBy(id)).map((t) => ({
      account: t.account_id, amount: t.amount, amount_budget: t.amount_budget, category: t.category_id, transfer: t.transfer_id !== null,
      memo: t.memo, approved: t.approved, cleared: t.cleared, source: t.import_source,
    }))
    const base = { transfer: true, approved: true, cleared: 'uncleared', source: 'scheduled' }
    expect(await sides(plain)).toEqual([
      { ...base, account: from, amount: -20000, amount_budget: -20000, category: null, memo: 'Savings' },
      { ...base, account: to, amount: 20000, amount_budget: 20000, category: null, memo: 'Savings' },
    ])
    expect(await sides(inflow)).toEqual([
      { ...base, account: from, amount: -5000, amount_budget: -5000, category: null, memo: null },
      { ...base, account: to, amount: 5000, amount_budget: 5000, category: null, memo: null },
    ])
    // on-budget to off-budget: the on-budget side carries the category (rules §5)
    expect(await sides(offBudget)).toEqual([
      { ...base, account: from, amount: -30000, amount_budget: -30000, category: W.fun, memo: null },
      { ...base, account: tracking, amount: 30000, amount_budget: 30000, category: null, memo: null },
    ])
    const [{ transfer_id: oneTransfer }] = await enteredBy(plain)
    expect(await pg(`select date::text from public.transfers where id = $1`, [oneTransfer])).toEqual([{ date: '2026-10-20' }])

    // cross-currency: the same amounts and pricing as save_transfer gives (rules §12)
    const [{ id: manual }] = await asW<{ id: string }>(
      `select public.save_transfer($1, null, '2026-10-20', $2, $3, 10000, 10800) as id`, [W.budget, from, usd])
    const app = await pg<{ account_id: string; amount: number; amount_budget: number; fx: string | null }>(
      `select account_id, amount::int, amount_budget::int, fx_rate_micro::text as fx from public.transactions where transfer_id = $1 order by amount`,
      [manual])
    const scheduled = await pg<{ account_id: string; amount: number; amount_budget: number; fx: string | null }>(
      `select account_id, amount::int, amount_budget::int, fx_rate_micro::text as fx from public.transactions
       where source_ref ->> 'scheduled_id' = $1 order by amount`, [fx])
    expect(scheduled).toEqual(app)
    expect(scheduled.map((t) => t.amount)).toEqual([-10000, 10800])
  })

  test('paused schedules and closed accounts wait; a schedule that cannot be entered yet is tried again, the others go on', async () => {
    const acct = await account()
    const usd = await account({ currency: 'USD' })
    const closing = await account()
    const paused = await schedule({ account: acct, amount: -100, frequency: 'weekly', next: '2026-07-01', paused: true })
    const gone = await schedule({ account: closing, amount: -100, frequency: 'weekly', next: '2026-07-01' })
    // no USD rate on or before July 2026 (the seed's first is 30 September): the row cannot be valued yet
    const noRate = await schedule({ account: usd, amount: -100, frequency: 'once', next: '2026-07-01', category: null })
    const fine = await schedule({ account: acct, amount: -100, frequency: 'once', next: '2026-07-01' })
    await asW(`select public.close_account($1, '2026-07-01')`, [closing])
    const r = await run('2026-07-02')
    expect(r).toMatchObject({ failed: 1, ended: 1 })
    expect(await enteredBy(fine)).toHaveLength(1)
    for (const id of [paused, gone, noRate]) expect(await enteredBy(id)).toEqual([])
    expect(await scheduleRow(paused)).toMatchObject({ next_date: '2026-07-01' })
    expect(await scheduleRow(noRate)).toMatchObject({ next_date: '2026-07-01' })
    expect(await pg(`select status::text, error_code from public.sync_runs where id = $1`, [r.run_id]))
      .toEqual([{ status: 'partial', error_code: 'scheduled_failed' }])
    // once the rate exists, the next run enters it
    await pg(`update public.scheduled_transactions set next_date = '2026-10-16' where id = $1`, [noRate])
    await run('2026-10-16')
    expect(await enteredBy(noRate)).toMatchObject([{ amount: -100, amount_budget: -93 }])
  })

  test('a category deleted since leaves the row Uncategorised', async () => {
    const acct = await account()
    const [{ id: cat }] = await pg<{ id: string }>(
      `insert into public.categories (budget_id, group_id, name) values ($1, $2, 'Old subscriptions') returning id`, [W.budget, W.group])
    const sub = await schedule({ account: acct, amount: -999, frequency: 'monthly', next: '2026-10-05', category: cat })
    await pg(`update public.categories set deleted_at = now() where id = $1`, [cat])
    await run('2026-10-05')
    expect(await enteredBy(sub)).toMatchObject([{ category_id: null, approved: true }])
  })

  test('a CSV row of the same payment claims the scheduled row instead of duplicating it', async () => {
    const acct = await account()
    const gym = await schedule({ account: acct, amount: -3999, frequency: 'monthly', next: '2026-10-18', payee: W.payee, category: W.fun })
    await run('2026-10-18')
    const [entered] = await enteredBy(gym)
    const [{ r }] = await asW<{ r: Record<string, number> }>(`select public.import_rows(gen_random_uuid(), $1::jsonb, true) as r`,
      [JSON.stringify({ account_id: acct, today: '2026-10-22', rows: [{ line: 2, date: '2026-10-19', amount: -3999, payee_raw: 'SHOP 123', status: 'booked' }] })])
    expect(r).toMatchObject({ matched: 1, new: 0 })
    const rows = await pg<Record<string, unknown>>(
      `select id, date::text, cleared::text, category_id, import_source::text, approved from public.transactions
       where account_id = $1 and deleted_at is null and kind = 'normal'`, [acct])
    expect(rows).toEqual([{ id: entered!.id, date: '2026-10-19', cleared: 'cleared', category_id: W.fun, import_source: 'scheduled', approved: true }])
  })

  test('an upcoming occurrence changes no number of the engine; an entered one is a row like any other', async () => {
    // every other schedule here waits, so only this one can change the numbers
    await pg(`update public.scheduled_transactions set paused = true where budget_id = $1`, [W.budget])
    const numbers = async () => ({
      months: await asW(`select * from public.budget_months($1, '2026-10-01', '2026-12-01', '2026-11-01')`, [W.budget]),
      categories: await asW(`select category_id, month::text as month, activity::text as activity, available::text as available
                             from public.category_months($1, '2026-10-01', '2026-12-01', '2026-11-01')`, [W.budget]),
      balances: await asW(`select * from public.account_balances($1, '2026-12-31')`, [W.budget]),
    })
    const acct = await account()
    const [{ id: holidays }] = await pg<{ id: string }>(
      `insert into public.categories (budget_id, group_id, name) values ($1, $2, 'Holidays') returning id`, [W.budget, W.group])
    const before = await numbers()
    const later = await schedule({ account: acct, amount: -50000, frequency: 'monthly', next: '2026-11-01', category: holidays })
    expect(await numbers()).toEqual(before)
    await run('2026-11-01')
    expect(await enteredBy(later)).toHaveLength(1)
    const after = await numbers()
    const activity = (n: typeof before) => (n.categories as { category_id: string; month: string; activity: string }[])
      .find((c) => c.category_id === holidays && c.month === '2026-11-01')?.activity ?? '0'
    expect([activity(before), activity(after)].map(Number)).toEqual([0, -50000])
    await pg(`update public.scheduled_transactions set paused = false where budget_id = $1`, [W.budget])
  })
})

describe('the app\'s writers', () => {
  const save = (args: Record<string, unknown>, as = asW) => {
    const keys = Object.keys(args)
    return as<{ s: Record<string, unknown> }>(
      `select public.save_scheduled(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as s`, keys.map((k) => args[k]))
      .then((rows) => rows[0]!.s)
  }
  const base = () => ({ p_budget: W.budget, p_frequency: 'monthly', p_amount: -110000, p_payee: 'Landlord', p_category: W.rent })

  test('save_scheduled adds a schedule, finding or creating its payee; the day of a month-end date is kept', async () => {
    const acct = await account()
    const next = plusDays(today, 3)
    const s = await save({ ...base(), p_account: acct, p_next_date: next, p_memo: '  Flat 2 ' })
    expect(s).toMatchObject({ account_id: acct, amount: -110000, frequency: 'monthly', next_date: next,
                              day_of_month: Number(next.slice(8, 10)), paused: false, memo: 'Flat 2', version: 1,
                              created_by: `user:${world.users.w}` })
    expect(await pg(`select name from public.payees where id = $1`, [s.payee_id])).toEqual([{ name: 'Landlord' }])
    // the view names everything
    expect(await asW(`select payee_name, category_name, account_name, frequency::text from public.v_scheduled where id = $1`, [s.id]))
      .toEqual([{ payee_name: 'Landlord', category_name: 'Rent', account_name: expect.stringMatching(/^Sched/), frequency: 'monthly' }])

    // an edit with the version read; a month-end date keeps the 31st it aims for
    const edited = await save({ ...base(), p_id: s.id, p_version: 1, p_account: acct, p_next_date: '2099-04-30', p_day_of_month: 31,
                                p_amount: -115000 })
    expect(edited).toMatchObject({ next_date: '2099-04-30', day_of_month: 31, amount: -115000, version: 2 })
    // without a day, a date that is not a month-end takes its own day
    expect(await save({ ...base(), p_id: s.id, p_version: 2, p_account: acct, p_next_date: '2099-05-15' }))
      .toMatchObject({ day_of_month: 15 })
    // the weekly ones carry no day
    expect(await save({ ...base(), p_id: s.id, p_version: 3, p_account: acct, p_next_date: '2099-05-15', p_frequency: 'weekly' }))
      .toMatchObject({ day_of_month: null, frequency: 'weekly' })
    // a stale version
    expect(await failure(save({ ...base(), p_id: s.id, p_version: 1, p_account: acct, p_next_date: '2099-05-15' })))
      .toMatchObject({ code: 'EE409' })
  })

  test('save_scheduled refuses what a schedule cannot be', async () => {
    const acct = await account()
    const usd = await account({ currency: 'USD' })
    const tracking = await account({ onBudget: false })
    const next = plusDays(today, 1)
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ p_next_date: plusDays(today, -1) }, /has passed/],
      [{ p_amount: 0 }, /not 0/],
      [{ p_account: tracking }, /off-budget accounts have no category/],
      [{ p_transfer_account: acct, p_payee: null, p_category: null }, /never joins an account to itself/],
      [{ p_transfer_account: usd, p_payee: null, p_category: null }, /say what moves in the USD account/],
      [{ p_transfer_account: await account(), p_payee: null }, /only a transfer between an on-budget and an off-budget/],
      [{ p_account: S.current }, /not in this budget/],
      [{ p_category: S.fun }, /not a live category of this budget/],
      [{ p_frequency: null }, /needs an account, a next date, a frequency and an amount/],
    ]
    for (const [patch, message] of cases) {
      expect(await failure(save({ ...base(), p_account: acct, p_next_date: next, ...patch })), String(message))
        .toHaveProperty('message', expect.stringMatching(message))
    }
    // a transfer to an off-budget account takes a category; a cross-currency one what arrives
    expect(await save({ ...base(), p_account: acct, p_next_date: next, p_transfer_account: tracking, p_payee: 'ignored' }))
      .toMatchObject({ transfer_account_id: tracking, payee_id: null, category_id: W.rent })
    expect(await save({ ...base(), p_account: acct, p_next_date: next, p_transfer_account: usd, p_payee: null, p_category: null,
                        p_transfer_amount: 120000 }))
      .toMatchObject({ transfer_account_id: usd, transfer_amount: 120000 })
    // not a member of the budget
    expect(await failure(save({ ...base(), p_budget: S.budget, p_account: S.current, p_next_date: next, p_category: null })))
      .toHaveProperty('message', expect.stringMatching(/not a member/))
  })

  test('resuming a paused schedule skips the occurrences while it was paused', async () => {
    const acct = await account()
    const id = await schedule({ account: acct, amount: -2000, frequency: 'weekly', next: plusDays(today, -15), paused: true })
    const [{ version }] = await pg<{ version: number }>(`select version from public.scheduled_transactions where id = $1`, [id])
    const s = await save({ p_budget: W.budget, p_id: id, p_version: version, p_account: acct, p_next_date: plusDays(today, -15),
                           p_frequency: 'weekly', p_amount: -2000, p_payee: 'Shop', p_category: W.fun, p_paused: false })
    expect(s).toMatchObject({ paused: false, next_date: plusDays(today, 6) })
    // pausing keeps the date
    expect(await save({ p_budget: W.budget, p_id: id, p_version: s.version, p_account: acct, p_next_date: s.next_date,
                        p_frequency: 'weekly', p_amount: -2000, p_category: W.fun, p_paused: true }))
      .toMatchObject({ paused: true, next_date: plusDays(today, 6) })
  })

  test('enter_scheduled_now enters today and moves on; skip_scheduled_once moves on without a row; once ends', async () => {
    const acct = await account()
    const monthly = await schedule({ account: acct, amount: -4500, frequency: 'monthly', next: '2099-01-31', day: 31, memo: 'Phone' })
    const [{ e }] = await asW<{ e: Record<string, unknown> }>(`select public.enter_scheduled_now($1, '2099-01-31') as e`, [monthly])
    expect(e).toMatchObject({ date: today, occurrence: '2099-01-31', next_date: '2099-02-28', ended: false, transfer_id: null })
    expect(await enteredBy(monthly)).toEqual([expect.objectContaining({ id: e.transaction_id, date: today, amount: -4500, memo: 'Phone',
                                                                         approved: true, cleared: 'uncleared', import_source: 'scheduled' })])
    // the other phone read the old occurrence: refused, nothing changes
    expect(await failure(asW(`select public.enter_scheduled_now($1, '2099-01-31')`, [monthly]))).toMatchObject({ code: 'EE409' })
    expect(await failure(asW(`select public.skip_scheduled_once($1, '2099-01-31')`, [monthly]))).toMatchObject({ code: 'EE409' })
    const [{ k }] = await asW<{ k: Record<string, unknown> }>(`select public.skip_scheduled_once($1, '2099-02-28') as k`, [monthly])
    expect(k).toEqual({ skipped: '2099-02-28', next_date: '2099-03-31', ended: false })
    expect(await enteredBy(monthly)).toHaveLength(1)

    const once = await schedule({ account: acct, amount: -100, frequency: 'once', next: '2099-06-01' })
    expect((await asW<{ k: Record<string, unknown> }>(`select public.skip_scheduled_once($1) as k`, [once]))[0]!.k)
      .toEqual({ skipped: '2099-06-01', next_date: null, ended: true })
    expect(await scheduleRow(once)).toBeUndefined()

    // a transfer entered now: both sides, today
    const to = await account()
    const transfer = await schedule({ account: acct, amount: -7000, frequency: 'once', next: '2099-06-01', transfer: to, payee: null,
                                      category: null })
    const [{ t }] = await asW<{ t: Record<string, unknown> }>(`select public.enter_scheduled_now($1) as t`, [transfer])
    expect(t).toMatchObject({ ended: true, date: today })
    expect((await enteredBy(transfer)).map((x) => [x.account_id, x.amount, x.date, x.transfer_id]))
      .toEqual([[acct, -7000, today, t.transfer_id], [to, 7000, today, t.transfer_id]])

    // a closed account: refused
    const closing = await account()
    const onClosed = await schedule({ account: closing, amount: -100, frequency: 'weekly', next: '2099-06-01' })
    await asW(`select public.close_account($1)`, [closing])
    expect(await failure(asW(`select public.enter_scheduled_now($1)`, [onClosed])))
      .toHaveProperty('message', expect.stringMatching(/is closed/))
  })

  test('delete_scheduled removes a schedule and keeps the rows it entered; every write is audited as the person', async () => {
    const acct = await account()
    const next = plusDays(today, 2)
    const s = await save({ ...base(), p_account: acct, p_next_date: next })
    await asW(`select public.enter_scheduled_now($1)`, [s.id])
    expect(await asW(`select public.delete_scheduled($1) as ok`, [s.id])).toEqual([{ ok: true }])
    expect(await scheduleRow(s.id as string)).toBeUndefined()
    expect(await enteredBy(s.id as string)).toHaveLength(1)
    expect(await pg(`select action, actor from public.audit_log where table_name = 'scheduled_transactions' and row_key ->> 'id' = $1
                     order by id`, [s.id])).toEqual([
      { action: 'insert', actor: `user:${world.users.w}` },
      { action: 'update', actor: `user:${world.users.w}` },
      { action: 'delete', actor: `user:${world.users.w}` },
    ])
    expect((await failure(asW(`select public.delete_scheduled($1)`, [s.id])))).toMatchObject({ code: 'P0002' })
  })
})

describe('access', () => {
  test('members see their budgets\' schedules only, and write only their own through the writers', async () => {
    const wSees = await asW<{ b: string }>(`select distinct budget_id::text as b from public.scheduled_transactions`)
    expect(wSees.map((r) => r.b).sort()).toEqual([W.budget, H.budget].sort())
    const sSees = await asS<{ b: string }>(`select distinct budget_id::text as b from public.v_scheduled`)
    expect(sSees.map((r) => r.b).sort()).toEqual([S.budget, H.budget].sort())
    const sOwn = await schedule({ budget: S.budget, account: S.current, amount: -100, frequency: 'weekly', next: '2099-01-01',
                                  payee: S.payee, category: S.fun })
    for (const sql of [`select public.delete_scheduled($1)`, `select public.enter_scheduled_now($1)`, `select public.skip_scheduled_once($1)`]) {
      expect(await failure(asW(sql, [sOwn])), sql).toMatchObject({ code: 'P0002' })
    }
    // Household is shared: either member may act on it
    const shared = await schedule({ budget: H.budget, account: H.current, amount: -100, frequency: 'weekly', next: '2099-01-01',
                                    payee: H.payee, category: H.fun })
    await asS(`select public.skip_scheduled_once($1)`, [shared])
    expect(await scheduleRow(shared)).toMatchObject({ next_date: '2099-01-08' })
    // no direct writes for anyone
    for (const sql of [
      `insert into public.scheduled_transactions (budget_id, account_id, amount, frequency, next_date) values ('${W.budget}', '${W.current}', -1, 'weekly', '2099-01-01')`,
      `update public.scheduled_transactions set amount = -1 where id = '${shared}'`,
      `delete from public.scheduled_transactions where id = '${shared}'`,
    ]) {
      await expect(asUser(db, world.users.w, (tx) => tx.query(sql)), sql).rejects.toThrow(/permission denied/)
      await expect(asClaude(db, 'claude_m1', (tx) => tx.query(sql)), sql).rejects.toThrow(/permission denied/)
    }
  })

  test('Claude reads the schedules of its person\'s budgets and calls none of the writers', async () => {
    const seen = await asClaude(db, 'claude_m1', async (tx) =>
      (await tx.query<{ b: string }>(`select distinct budget_id::text as b from public.v_scheduled`)).rows.map((r) => r.b),
    world.users.s)
    expect(seen.sort()).toEqual([W.budget, H.budget].sort())
    const any = (await pg<{ id: string }>(`select id from public.scheduled_transactions where budget_id = $1 limit 1`, [W.budget]))[0]!.id
    for (const sql of [
      `select public.enter_scheduled_now('${any}')`, `select public.skip_scheduled_once('${any}')`, `select public.delete_scheduled('${any}')`,
      `select public.save_scheduled(p_budget => '${W.budget}', p_account => '${W.current}', p_next_date => '2099-01-01', p_frequency => 'weekly', p_amount => -1)`,
      `select private.run_scheduled('2099-01-01')`,
    ]) {
      await expect(asClaude(db, 'claude_m1', (tx) => tx.query(sql)), sql).rejects.toThrow(/permission denied/)
    }
    // nor may the app run the nightly job
    await expect(asUser(db, world.users.w, (tx) => tx.query(`select private.run_scheduled('2099-01-01')`)))
      .rejects.toThrow(/permission denied/)
  })
})
