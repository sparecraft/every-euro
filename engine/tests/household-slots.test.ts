// Household member slots (migration 20261201100000; docs/data-model.md §1 decision 13,
// §3): profiles.member_slot is 1–4 and unique, readable by members and agents, never writable from
// the app; a member with a slot may only use their own slot's Enable Banking key and Trading 212
// keys; a member without one keeps the four names; my_profile() returns the caller's own row; the
// agent roles claude_m3 and claude_m4 see nothing until a profile names them. Every row is invented.
import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { asClaude, asUser, freshDb } from './harness'
import { seedWorld, type World } from './seed'

let db: PGlite
let world: World
beforeAll(async () => {
  db = await freshDb()
  world = await seedWorld(db)
  await db.query(`update public.profiles set member_slot = 1 where user_id = $1`, [world.users.w])
  await db.query(`update public.profiles set member_slot = 2 where user_id = $1`, [world.users.s])
})

const as = async <T>(user: string, sql: string, params: unknown[] = []) =>
  asUser(db, user, async (tx) => (await tx.query<T>(sql, params)).rows)
const APP = (n: number) => `0a0a0a0a-1111-4222-8333-${String(n).padStart(12, '0')}`
const addConnection = (user: string, key: string, n: number) => as(user,
  `insert into public.bank_connections (eb_application_id, key_secret_name, aspsp_name, aspsp_country)
   values ($1, $2, 'Mock ASPSP', 'IE') returning id`, [APP(n), key])

describe('profiles.member_slot', () => {
  test('1–4 and unique; set only as postgres', async () => {
    await expect(db.query(`update public.profiles set member_slot = 5 where user_id = $1`, [world.users.x])).rejects.toThrow(/check/)
    await expect(db.query(`update public.profiles set member_slot = 1 where user_id = $1`, [world.users.x])).rejects.toThrow(/unique|duplicate/)
    await expect(as(world.users.w, `update public.profiles set member_slot = 3 where user_id = $1`, [world.users.w]))
      .rejects.toThrow(/permission denied/)
  })

  test('members read their own and co-members\' slots; my_profile() returns the caller only', async () => {
    const seen = await as<{ display_name: string; member_slot: number | null }>(world.users.w,
      `select display_name, member_slot from public.profiles order by member_slot nulls last`)
    expect(seen).toEqual([{ display_name: 'w', member_slot: 1 }, { display_name: 's', member_slot: 2 }])
    expect(await as(world.users.s, `select * from public.my_profile()`)).toEqual([{ display_name: 's', member_slot: 2 }])
    expect(await as(world.users.x, `select * from public.my_profile()`)).toEqual([{ display_name: 'x', member_slot: null }])
  })
})

describe('Enable Banking keys follow the slot', () => {
  test('slot 1 may use EB_PRIVATE_KEY_1_B64 only; slot 2 only its own', async () => {
    expect(await addConnection(world.users.w, 'EB_PRIVATE_KEY_1_B64', 1)).toHaveLength(1)
    for (const key of ['EB_PRIVATE_KEY_2_B64', 'EB_PRIVATE_KEY_3_B64', 'EB_PRIVATE_KEY_4_B64', 'EB_SANDBOX_KEY_B64']) {
      await expect(addConnection(world.users.w, key, 2), key).rejects.toThrow(/row-level security|another person/)
    }
    expect(await addConnection(world.users.s, 'EB_PRIVATE_KEY_2_B64', 3)).toHaveLength(1)
    await expect(addConnection(world.users.s, 'EB_PRIVATE_KEY_1_B64', 4)).rejects.toThrow(/row-level security|another person/)
  })

  test('a pending connection cannot be moved to another slot\'s key', async () => {
    const [row] = await addConnection(world.users.w, 'EB_PRIVATE_KEY_1_B64', 5) as { id: string }[]
    const moved = await as(world.users.w,
      `update public.bank_connections set key_secret_name = 'EB_PRIVATE_KEY_3_B64' where id = $1 returning id`, [row!.id])
      .catch((e: Error) => e)
    expect(moved instanceof Error ? moved.message : 'updated').toMatch(/row-level security/)
  })

  test('a member without a slot keeps the four production names, and only those', async () => {
    expect(await addConnection(world.users.x, 'EB_PRIVATE_KEY_4_B64', 6)).toHaveLength(1)
    await expect(addConnection(world.users.x, 'EB_PRIVATE_KEY_5_B64', 7)).rejects.toThrow(/row-level security|check/)
    await expect(addConnection(world.users.x, 'EB_SANDBOX_KEY_B64', 8)).rejects.toThrow(/row-level security|another person/)
  })
})

describe('Trading 212 keys follow the slot', () => {
  test('slot 1 links with T212_1 only', async () => {
    const account = (await as<{ id: string }>(world.users.w,
      `select public.open_account($1, 'Invest slot', 'investment', false, '2026-10-01', 0) as id`, [world.budgets.W.budget]))[0]!.id
    for (const prefix of ['T212_2', 'T212_3', 'T212_4']) {
      await expect(as(world.users.w,
        `insert into public.broker_links (account_id, provider, secret_prefix) values ($1, 'trading212', $2)`, [account, prefix]), prefix)
        .rejects.toThrow(/row-level security/)
    }
    expect(await as(world.users.w,
      `insert into public.broker_links (account_id, provider, secret_prefix) values ($1, 'trading212', 'T212_1') returning secret_prefix`,
      [account])).toEqual([{ secret_prefix: 'T212_1' }])
  })
})

describe('claude_m3 and claude_m4', () => {
  test('see nothing until a profile names them; then exactly that member\'s budgets', async () => {
    for (const role of ['claude_m3', 'claude_m4']) {
      const seen = await asClaude(db, role, async (tx) => (await tx.query(`select id from public.budgets`)).rows)
      expect(seen, role).toEqual([])
    }
    await db.query(`update public.profiles set claude_role = 'claude_m3', member_slot = 3 where user_id = $1`, [world.users.x])
    const names = await asClaude(db, 'claude_m3', async (tx) =>
      (await tx.query<{ id: string }>(`select id from public.budgets order by id`)).rows.map((r) => r.id))
    const own = await as<{ id: string }>(world.users.x, `select id from public.budgets order by id`)
    expect(names).toEqual(own.map((r) => r.id))
    expect(names.length).toBeGreaterThan(0)
  })
})
