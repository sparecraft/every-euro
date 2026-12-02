// supabase/seed/prod-bootstrap.sql.example (SETUP.md "Core setup", setup.ts bootstrap): the three budgets,
// the four memberships, each budget's Inflow: Ready to Assign, the profiles and the
// first-login flag, and nothing more on a re-run. psql's variables are substituted the way
// psql would; PGlite runs the rest unchanged. Also clear_must_change_password(), the app's
// way to clear that flag, and the migration that moved the flag to app metadata.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { asAnon, asClaude, asUser, createUser, freshDb } from './harness'

const file = fileURLToPath(new URL('../../supabase/seed/prod-bootstrap.sql.example', import.meta.url))
const flagMigration = fileURLToPath(new URL('../../supabase/migrations/20261022020400_first_login_flag.sql', import.meta.url))

let db: PGlite
let w: string
let s: string
beforeAll(async () => {
  db = await freshDb()
  w = await createUser(db, 'alice@example.test')
  s = await createUser(db, 'bob@example.test')
})

async function bootstrap(alice = w, bob = s) {
  const sql = readFileSync(file, 'utf8')
    .split('\n').filter((line) => !line.startsWith('\\')).join('\n')
    .replaceAll(`:'alice_id'`, `'${alice}'`)
    .replaceAll(`:'bob_id'`, `'${bob}'`)
  expect(sql).not.toMatch(/:'\w+'/)
  try {
    await db.exec(sql)
  } catch (e) {
    await db.exec('rollback') // psql with ON_ERROR_STOP would end the session here
    throw e
  }
}

const state = async () => ({
  budgets: (await db.query<{ name: string; currency: string; inflow: number }>(
    `select b.name, b.currency, (select count(*)::int from public.categories c where c.budget_id = b.id and c.is_inflow) as inflow
     from public.budgets b order by b.name`)).rows,
  members: (await db.query<{ budget: string; member: string }>(
    `select b.name as budget, p.display_name as member from public.budget_members m
     join public.budgets b on b.id = m.budget_id join public.profiles p on p.user_id = m.user_id order by 1, 2`)).rows,
  profiles: (await db.query<{ display_name: string; claude_role: string; member_slot: number }>(
    `select display_name, claude_role, member_slot from public.profiles order by 1`)).rows,
  // app metadata: user metadata is the user's to rewrite, so the bootstrap never writes it
  flags: (await db.query<{ email: string; flag: string | null }>(
    `select email, raw_app_meta_data ->> 'must_change_password' as flag from auth.users order by email`)).rows,
  userMetadata: (await db.query<{ n: number }>(
    `select count(*)::int as n from auth.users where raw_user_meta_data <> '{}'`)).rows[0]!.n,
})

describe('prod-bootstrap.sql.example', () => {
  test('refuses ids that are not two distinct users', async () => {
    await expect(bootstrap(w, w)).rejects.toThrow(/same user/)
    await expect(bootstrap(w, '00000000-0000-4000-8000-000000000000')).rejects.toThrow(/must be users in auth.users/)
    expect((await state()).budgets).toEqual([])
  })

  test('creates the budgets, memberships, Inflow categories, profiles and first-login flags', async () => {
    await db.query(`delete from public.profiles where user_id = $1`, [s]) // as if the trigger had not run
    await bootstrap()
    const first = await state()
    expect(first).toEqual({
      budgets: [
        { name: 'Alice', currency: 'EUR', inflow: 1 },
        { name: 'Bob', currency: 'EUR', inflow: 1 },
        { name: 'Household', currency: 'EUR', inflow: 1 },
      ],
      members: [
        { budget: 'Alice', member: 'Alice' }, { budget: 'Bob', member: 'Bob' },
        { budget: 'Household', member: 'Alice' }, { budget: 'Household', member: 'Bob' },
      ],
      profiles: [
        { display_name: 'Alice', claude_role: 'claude_m1', member_slot: 1 },
        { display_name: 'Bob', claude_role: 'claude_m2', member_slot: 2 },
      ],
      flags: [{ email: 'alice@example.test', flag: 'true' }, { email: 'bob@example.test', flag: 'true' }],
      userMetadata: 0,
    })

    const seen = async (user: string) => asUser(db, user, async (tx) =>
      (await tx.query<{ name: string }>(`select name from public.budgets order by name`)).rows.map((r) => r.name))
    expect(await seen(w)).toEqual(['Alice', 'Household'])
    expect(await seen(s)).toEqual(['Bob', 'Household'])
  })

  test('a re-run changes nothing, keeps chosen names and never re-flags a user who has signed in', async () => {
    const before = await state()
    // Alice signed in, changed her password (the app cleared the flag) and renamed herself
    await db.query(`update auth.users set last_sign_in_at = now() where id = $1`, [w])
    await asUser(db, w, (tx) => tx.query(`select public.clear_must_change_password()`))
    await db.query(`update public.profiles set display_name = 'Wen' where user_id = $1`, [w])
    const audit = (await db.query<{ n: number }>(`select count(*)::int as n from public.audit_log`)).rows[0]!.n
    await bootstrap()
    const after = await state()
    expect(after.budgets).toEqual(before.budgets)
    expect(after.members).toEqual(before.members.map((m) => (m.member === 'Alice' ? { ...m, member: 'Wen' } : m))
      .sort((a, b) => `${a.budget}${a.member}`.localeCompare(`${b.budget}${b.member}`)))
    expect(after.flags).toEqual([{ email: 'alice@example.test', flag: null }, { email: 'bob@example.test', flag: 'true' }])
    expect((await db.query<{ n: number }>(`select count(*)::int as n from public.audit_log`)).rows[0]!.n).toBe(audit)
  })

  test('a re-run puts the Claude roles right even after a run with the two ids swapped', async () => {
    await db.query(`update public.profiles set claude_role = null`)
    await db.query(`update public.profiles set claude_role = 'claude_m2' where user_id = $1`, [w])
    await db.query(`update public.profiles set claude_role = 'claude_m1' where user_id = $1`, [s])
    await bootstrap()
    const { rows } = await db.query<{ user_id: string; claude_role: string; member_slot: number }>(
      `select user_id, claude_role, member_slot from public.profiles where claude_role is not null order by claude_role`)
    expect(rows).toEqual([{ user_id: w, claude_role: 'claude_m1', member_slot: 1 }, { user_id: s, claude_role: 'claude_m2', member_slot: 2 }])
  })
})

describe('clear_must_change_password()', () => {
  const flagOf = async (user: string) => (await db.query<{ flag: string | null }>(
    `select raw_app_meta_data ->> 'must_change_password' as flag from auth.users where id = $1`, [user])).rows[0]!.flag

  test('clears the caller\'s own flag only, from a password session; a JWT without sub is refused', async () => {
    const a = await createUser(db, 'a@example.test')
    const b = await createUser(db, 'b@example.test')
    await db.query(`update auth.users set raw_app_meta_data = raw_app_meta_data || '{"must_change_password": true}'
                    where id = any($1::uuid[])`, [[a, b]])
    await expect(asUser(db, a, (tx) => tx.query(`select public.clear_must_change_password()`), { sub: undefined }))
      .rejects.toThrow(/signed-in user is required/)
    expect(await flagOf(a)).toBe('true')
    await asUser(db, a, (tx) => tx.query(`select public.clear_must_change_password()`), { aal: 'aal1' })
    expect([await flagOf(a), await flagOf(b)]).toEqual([null, 'true'])
  })

  test('anon and Claude cannot call it', async () => {
    await expect(asAnon(db, (tx) => tx.query(`select public.clear_must_change_password()`))).rejects.toThrow(/permission denied/)
    await expect(asClaude(db, 'claude_m1', (tx) => tx.query(`select public.clear_must_change_password()`)))
      .rejects.toThrow(/permission denied/)
  })

  test('the migration moves a flag the bootstrap wrote to user metadata into app metadata', async () => {
    const c = await createUser(db, 'c@example.test')
    const d = await createUser(db, 'd@example.test')
    await db.query(`update auth.users set raw_user_meta_data = '{"must_change_password": true, "display_name": "C"}' where id = $1`, [c])
    await db.query(`update auth.users set raw_user_meta_data = '{"must_change_password": false}' where id = $1`, [d])
    await db.exec(readFileSync(flagMigration, 'utf8'))
    const { rows } = await db.query<{ id: string; app: string | null; user: Record<string, unknown> }>(
      `select id, raw_app_meta_data ->> 'must_change_password' as app, raw_user_meta_data as user
       from auth.users where id = any($1::uuid[]) order by email`, [[c, d]])
    expect(rows).toEqual([{ id: c, app: 'true', user: { display_name: 'C' } }, { id: d, app: null, user: {} }])
  })
})
