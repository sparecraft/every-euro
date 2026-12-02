// Access model checks that run on every migration (data-model.md §1 decision 7, §3, §4).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, test } from 'vitest'
import { asAnon, asUser, createUser, freshDb, migrationFiles, newPglite } from './harness'

let db: PGlite
beforeAll(async () => {
  db = await freshDb()
})

const ourSchemas = `n.nspname in ('public', 'private')`
const notExtensionMember = `not exists (select 1 from pg_depend d where d.objid = x.oid and d.deptype = 'e')`

describe('privileges', () => {
  test('anon can execute only heartbeat()', async () => {
    const { rows } = await db.query<{ fn: string }>(`
      select n.nspname || '.' || x.proname || '(' || pg_get_function_identity_arguments(x.oid) || ')' as fn
      from pg_proc x join pg_namespace n on n.oid = x.pronamespace
      where ${ourSchemas} and ${notExtensionMember}
        and has_function_privilege('anon', x.oid, 'execute')
      order by 1`)
    expect(rows.map((r) => r.fn)).toEqual(['public.heartbeat()'])
  })

  test('anon has no privilege on any table, view or sequence', async () => {
    const { rows } = await db.query<{ rel: string }>(`
      select n.nspname || '.' || x.relname as rel
      from pg_class x join pg_namespace n on n.oid = x.relnamespace
      where ${ourSchemas} and ${notExtensionMember}
        and (   (x.relkind in ('r', 'p', 'v', 'm', 'f')
                 and has_table_privilege('anon', x.oid, 'select, insert, update, delete, truncate, references, trigger'))
             or (x.relkind = 'S' and has_sequence_privilege('anon', x.oid, 'usage, select, update')))`)
    expect(rows).toEqual([])
  })

  test('anon cannot use schema private', async () => {
    const { rows } = await db.query<{ ok: boolean }>(`select has_schema_privilege('anon', 'private', 'usage') as ok`)
    expect(rows[0].ok).toBe(false)
  })

  test('every table in public has row-level security, not forced', async () => {
    const { rows } = await db.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(`
      select x.relname, x.relrowsecurity, x.relforcerowsecurity
      from pg_class x where x.relnamespace = 'public'::regnamespace and x.relkind in ('r', 'p')`)
    expect(rows.length).toBeGreaterThan(0)
    for (const r of rows) {
      expect({ table: r.relname, rls: r.relrowsecurity, forced: r.relforcerowsecurity }).toEqual({
        table: r.relname,
        rls: true,
        forced: false,
      })
    }
  })

  test('app roles cannot write budgets or memberships, and may update only a display name', async () => {
    const { rows } = await db.query<{ check: string; ok: boolean }>(`
      select 'budgets write' as check, has_table_privilege('authenticated', 'public.budgets', 'insert, update, delete') as ok
      union all select 'budget_members write', has_table_privilege('authenticated', 'public.budget_members', 'insert, update, delete')
      union all select 'profiles insert/delete', has_table_privilege('authenticated', 'public.profiles', 'insert, delete')
      union all select 'profiles.claude_role update', has_column_privilege('authenticated', 'public.profiles', 'claude_role', 'update')
      union all select 'profiles.member_slot update', has_column_privilege('authenticated', 'public.profiles', 'member_slot', 'update')
      union all select 'profiles.member_slot not readable', not has_column_privilege('authenticated', 'public.profiles', 'member_slot', 'select')
      union all select 'claude_reader cannot read member_slot', not has_column_privilege('claude_reader', 'public.profiles', 'member_slot', 'select')
      union all select 'profiles.user_id update', has_column_privilege('authenticated', 'public.profiles', 'user_id', 'update')
      union all select 'claude_reader writes profiles', has_table_privilege('claude_reader', 'public.profiles', 'insert, update, delete')`)
    expect(rows.filter((r) => r.ok).map((r) => r.check)).toEqual([])
    const { rows: allowed } = await db.query<{ ok: boolean }>(
      `select has_column_privilege('authenticated', 'public.profiles', 'display_name', 'update') as ok`,
    )
    expect(allowed[0].ok).toBe(true)
  })
})

// Exact grant lists (data-model.md §3, §4). A change here is a change of the access model:
// update docs/data-model.md first.
const AUTHENTICATED_UPDATE = [
  'accounts.closed_at', 'accounts.kind', 'accounts.name', 'accounts.note', 'accounts.opened_on', 'accounts.sort_order',
  'alerts.resolved_at',
  'bank_accounts.account_id',
  // M3c: the owner fixes a connection that never connected (policy bank_connections_upd: status pending)
  'bank_connections.aspsp_country', 'bank_connections.aspsp_name', 'bank_connections.eb_application_id',
  'bank_connections.key_secret_name',
  'categories.deleted_at', 'categories.group_id', 'categories.hidden', 'categories.name', 'categories.note',
  'categories.sort_order',
  'category_groups.deleted_at', 'category_groups.hidden', 'category_groups.name', 'category_groups.sort_order',
  'payee_aliases.auto_approve', 'payee_aliases.category_id', 'payee_aliases.match_kind', 'payee_aliases.pattern',
  'payee_aliases.payee_id', 'payee_aliases.priority',
  'payees.default_category_id', 'payees.name',
  'profiles.display_name',
  'targets.amount', 'targets.created_month', 'targets.due_month', 'targets.linked_account_id', 'targets.mode',
  'targets.repeat', 'targets.type', 'targets.weekday',
]
// transactions, transaction_lines and transfers are written only through the writers, which
// check versions and rules (migration 20261022020100); none of them is listed here.
// M3c: bank_connections, a person's own connection (policy bank_connections_ins).
// M6: broker_links, a person's own Trading 212 link (policy broker_links_ins).
const AUTHENTICATED_INSERT = [
  'accounts', 'bank_connections', 'broker_links', 'categories', 'category_groups', 'payee_aliases', 'payees', 'targets',
]
const ENGINE = [
  'public.account_balances(p_budget uuid)', 'public.account_balances(p_budget uuid, p_as_of date)',
  'public.budget_months(p_budget uuid, p_from date, p_to date)',
  'public.budget_months(p_budget uuid, p_from date, p_to date, p_today date)',
  'public.category_months(p_budget uuid, p_from date, p_to date)',
  'public.category_months(p_budget uuid, p_from date, p_to date, p_today date)',
]
const CLAUDE_WRITES = [
  'public.add_payee_alias(p_budget uuid, p_pattern text, p_kind match_kind, p_payee text, p_category uuid, p_auto_approve boolean)',
  'public.apply_rules(p_budget uuid)', 'public.approve(p_ids uuid[])', 'public.link_transfer(p_a uuid, p_b uuid)',
  'public.set_category(p_row uuid, p_category uuid)', 'public.set_memo(p_txn uuid, p_memo text)',
  'public.set_payee(p_txn uuid, p_name text)', 'public.unlink_transfer(p_transfer uuid)',
  // 2026-10-25: categories and groups, as on the budget screen (migration 20261025100000; budget-rules.md §10)
  'public.add_category(p_group uuid, p_name text, p_sort_order integer)',
  'public.add_category_group(p_budget uuid, p_name text, p_sort_order integer)',
  'public.delete_category(p_category uuid, p_move_to uuid)',
  'public.delete_category_group(p_group uuid, p_move_to uuid)',
  'public.update_category(p_category uuid, p_name text, p_group uuid, p_sort_order integer, p_hidden boolean)',
  'public.update_category_group(p_group uuid, p_name text, p_sort_order integer, p_hidden boolean)',
]
// Read-only helpers for the review list and for Claude (M1c: bank-sync.md §5, §7).
// M3b: the duplicate guard of a budget's bank rows, for its members and their Claude.
// M3c: each feed's connection health, the owner's feeds and those linked into the caller's budgets.
// M4: how the payee rules are doing in a budget; the other side of a cross-currency transfer.
const READS = ['public.fx_transfer_candidates(p_txn uuid)', 'public.normalise_payee(p_raw text)',
  'public.rules_health(p_budget uuid, p_today date)',
  'public.sync_health(p_budget uuid)', 'public.transfer_candidates(p_txn uuid)', 'public.v_connection_health(p_today date)',
  // 2026-10-25: what the payee field's "Transfer to/from" offers to link (bank-sync.md §7)
  'public.transfer_partners(p_txn uuid, p_amount bigint, p_date date)']
const APP_WRITES = [
  'public.add_transaction(p_account uuid, p_date date, p_amount bigint, p_payee text, p_category uuid, p_memo text, ' +
    'p_cleared cleared_state, p_approved boolean, p_amount_budget bigint, p_client_id uuid)',
  'public.assign(p_category uuid, p_month date, p_amount bigint, p_version integer)',
  'public.clear_must_change_password()',
  'public.close_account(p_account uuid, p_as_of date)',
  'public.delete_transaction(p_txn uuid, p_version integer)',
  'public.import_rows(p_batch uuid, p_rows jsonb, p_commit boolean)',
  'public.open_account(p_budget uuid, p_name text, p_kind account_kind, p_on_budget boolean, p_opened_on date, ' +
    'p_balance bigint, p_currency text)',
  'public.reconcile_account(p_account uuid, p_bank_balance bigint, p_as_of date)',
  'public.save_split(p_txn uuid, p_lines jsonb, p_amount bigint, p_date date)',
  'public.save_transfer(p_budget uuid, p_transfer uuid, p_date date, p_from_account uuid, p_to_account uuid, ' +
    'p_amount bigint, p_to_amount bigint, p_category uuid, p_memo text, p_amount_budget bigint, p_client_id uuid)',
  'public.set_offbudget_balance(p_account uuid, p_balance bigint, p_as_of date)',
  'public.update_transaction(p_txn uuid, p_version integer, p_account uuid, p_date date, p_amount bigint, ' +
    'p_payee text, p_category uuid, p_memo text, p_cleared cleared_state, p_approved boolean, p_amount_budget bigint)',
  // M3a: the owner links a bank feed to an account and applies its waiting rows
  'public.apply_held_rows(p_connection uuid, p_limit integer)',
  'public.map_bank_account(p_bank_account uuid, p_account uuid)',
  // M3b: the review list's answers to a stale pending row and to PTSB's possible duplicates
  'public.dismiss_pending(p_txn uuid, p_version integer)',
  'public.resolve_possible_duplicate(p_txn uuid, p_same boolean)',
  'public.resolve_possible_match(p_txn uuid, p_same boolean, p_version integer)',
  // M3c: the owner ends a connection without a bank session (with one: the Edge Function eb-disconnect)
  'public.disconnect_connection(p_connection uuid)',
  // M4: a person removes a payee rule, or sets a review flag aside ("Not a transfer")
  'public.clear_review_flag(p_txn uuid, p_flag text)',
  'public.delete_payee_alias(p_alias uuid)',
  // M6: a category's target (budget-rules.md §13); an account's name, note and opening date, and its
  // rows held before it opened
  'public.apply_account_held_rows(p_account uuid, p_rebase boolean)',
  'public.delete_broker_link(p_link uuid)',
  'public.delete_target(p_category uuid)',
  'public.set_target(p_category uuid, p_type target_type, p_amount bigint, p_mode target_mode, p_weekday integer, ' +
    'p_due_month date, p_repeat target_repeat, p_linked_account uuid)',
  // 2026-10-23: a target snoozed for a month (budget-rules.md §13 "Snooze")
  'public.snooze_target(p_category uuid, p_month date, p_snoozed boolean)',
  'public.update_account(p_account uuid, p_name text, p_note text, p_opened_on date)',
  // Redesign: category groups and categories managed from the budget screen (budget-rules.md §10) are
  // Claude's too since 2026-10-25, so they are in CLAUDE_WRITES
  // Held rows (bank-sync.md §4 "Migrated history and held rows"): the review list's answer to a row
  // held before its account opened, and the re-try after a rule change
  'public.resolve_held_row(p_row uuid, p_import boolean)',
  'public.retry_held_rows(p_account uuid)',
  // 2026-10-23: quick assign (budget-rules.md §17), one category or the whole month; p_today since
  // 2026-10-27 (Reduce overfunding reads targets as seen on that day)
  'public.quick_assign(p_budget uuid, p_month date, p_mode text, p_category uuid, p_today date)',
  // 2026-10-23: scheduled transactions (data-model.md §4 "Scheduled transactions")
  'public.delete_scheduled(p_id uuid)',
  'public.enter_scheduled_now(p_id uuid, p_next_date date)',
  'public.save_scheduled(p_budget uuid, p_id uuid, p_version integer, p_account uuid, p_next_date date, ' +
    'p_frequency schedule_frequency, p_amount bigint, p_payee text, p_category uuid, p_memo text, p_transfer_account uuid, ' +
    'p_transfer_amount bigint, p_paused boolean, p_day_of_month integer)',
  'public.skip_scheduled_once(p_id uuid, p_next_date date)',
  // 2026-10-24: payee identity (bank-sync.md §5): merge two look-alike payees, keep them apart, the backlog
  'public.keep_payees_apart(p_a uuid, p_b uuid)',
  'public.merge_payees(p_from uuid, p_into uuid)',
  'public.rebuild_payee_keys(p_budget uuid)',
  // 2026-10-24: categories from history (bank-sync.md §6): the backlog, from the app or as postgres
  'public.suggest_for_backlog(p_budget uuid)',
  // 2026-10-25: transfers in the payee field (bank-sync.md §7): make a row a transfer, or end one
  'public.set_transfer(p_txn uuid, p_version integer, p_account uuid, p_partner uuid, p_category uuid, p_other_amount bigint)',
  'public.undo_transfer(p_txn uuid, p_version integer)',
  'public.unmatch_transaction(p_txn uuid, p_version integer)',
]
// M3a: what the mapping screen offers for a new account (owner only; not Claude's).
// 2026-10-23: what quick assign would do in a month, for the sheet and the category's chips (rules §17).
// Household slots: the signed-in person's name and slot, for the key pickers.
const APP_READS = ['public.bank_account_summary(p_bank_account uuid)', 'public.my_profile()',
  'public.quick_assign_preview(p_budget uuid, p_month date, p_today date)']
// M3a: the Edge Functions' steps (bank-sync.md §2–§3), for the service role only.
const SERVICE_ONLY = [
  'public.eb_auth_begin(p_connection uuid, p_user uuid, p_state text)',
  'public.eb_claim_state(p_state text)',
  // M3c: disconnecting (eb-disconnect)
  'public.eb_disconnect_begin(p_connection uuid, p_user uuid)',
  'public.eb_disconnect_finish(p_connection uuid, p_user uuid)',
  'public.eb_import_rows(p_run uuid, p_lease text, p_bank_account uuid, p_rows jsonb, p_today date, p_replace_pending boolean, ' +
    'p_fetch jsonb)',
  'public.eb_note_error(p_connection uuid, p_error_code text)',
  'public.eb_run_checkpoint(p_run uuid, p_state jsonb, p_handoff boolean)',
  'public.eb_run_finish(p_run uuid, p_lease text, p_status run_status, p_error_code text, p_needs_reconsent boolean)',
  'public.eb_run_resume(p_run uuid, p_state jsonb)',
  'public.eb_store_balance(p_run uuid, p_lease text, p_bank_account uuid, p_amount bigint, p_type text, p_date date)',
  'public.eb_store_session(p_connection uuid, p_session_id text, p_valid_until timestamp with time zone, ' +
    'p_accounts jsonb, p_psu jsonb, p_today date)',
  // M3b: routine sync and "Sync now" (bank-sync.md §8)
  'public.eb_sync_begin(p_today date)',
  'public.eb_sync_now_begin(p_connection uuid, p_user uuid, p_psu jsonb, p_today date)',
]
// M3b: the scheduled jobs' SQL (bank-sync.md §8–§10), for the service role only.
// M6: the broker-balances job's steps (bank-sync.md §10).
const SERVICE_JOBS = ['public.reap_stale_runs()', 'public.run_alerts_check(p_today date)',
  'public.broker_begin(p_today date)', 'public.broker_finish(p_run uuid, p_status run_status, p_error_code text)',
  'public.broker_note_error(p_run uuid, p_link uuid, p_error_code text)',
  'public.broker_store_balance(p_run uuid, p_link uuid, p_balance bigint, p_as_of date)']
const POLICY_HELPERS = [
  'private.actor()', 'private.app_user_id()', 'private.my_bank_account_ids()', 'private.my_budget_ids()',
  'private.my_connection_ids()', 'private.my_import_batch_ids()',
]

async function executable(role: string): Promise<string[]> {
  const { rows } = await db.query<{ fn: string }>(`
    select n.nspname || '.' || x.proname || '(' || pg_get_function_identity_arguments(x.oid) || ')' as fn
    from pg_proc x join pg_namespace n on n.oid = x.pronamespace
    where ${ourSchemas} and ${notExtensionMember} and has_function_privilege($1, x.oid, 'execute')
    order by 1`, [role])
  return rows.map((r) => r.fn)
}

describe('grants (M1a)', () => {
  test('authenticated may update exactly the listed columns', async () => {
    const { rows } = await db.query<{ col: string }>(`
      select c.relname || '.' || a.attname as col
      from pg_class c join pg_attribute a on a.attrelid = c.oid
      where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm')
        and a.attnum > 0 and not a.attisdropped
        and has_column_privilege('authenticated', c.oid, a.attnum, 'update')
      order by 1`)
    expect(rows.map((r) => r.col)).toEqual([...AUTHENTICATED_UPDATE].sort())
  })

  test('authenticated may insert into exactly the listed tables, and delete or truncate nothing', async () => {
    const { rows } = await db.query<{ rel: string; ins: boolean; del: boolean }>(`
      select c.relname as rel, has_any_column_privilege('authenticated', c.oid, 'insert') as ins,
             has_table_privilege('authenticated', c.oid, 'delete, truncate, references, trigger') as del
      from pg_class c
      where c.relnamespace in ('public'::regnamespace, 'private'::regnamespace) and c.relkind in ('r', 'p', 'v', 'm')
      order by 1`)
    expect(rows.filter((r) => r.ins).map((r) => r.rel)).toEqual(AUTHENTICATED_INSERT)
    expect(rows.filter((r) => r.del).map((r) => r.rel)).toEqual([])
  })

  test('claude_reader has no insert, update, delete or truncate anywhere', async () => {
    const { rows } = await db.query<{ rel: string }>(`
      select n.nspname || '.' || c.relname as rel
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname in ('public', 'private', 'auth', 'extensions') and c.relkind in ('r', 'p', 'v', 'm', 'S')
        and (has_any_column_privilege('claude_reader', c.oid, 'insert, update')
             or (c.relkind <> 'S' and has_table_privilege('claude_reader', c.oid, 'delete, truncate, references, trigger')))`)
    expect(rows).toEqual([])
  })

  test('claude_reader executes the engine and its own writers only, never assign()', async () => {
    expect(await executable('claude_reader')).toEqual([...CLAUDE_WRITES, ...READS, ...ENGINE, ...POLICY_HELPERS].sort())
    const { rows } = await db.query<{ ok: boolean }>(
      `select has_function_privilege('claude_reader', 'public.assign(uuid, date, bigint, int)', 'execute') as ok`)
    expect(rows[0].ok).toBe(false)
  })

  test('authenticated executes the engine and every writer, not heartbeat()', async () => {
    expect(await executable('authenticated')).toEqual(
      [...APP_WRITES, ...APP_READS, ...CLAUDE_WRITES, ...READS, ...ENGINE, ...POLICY_HELPERS].sort())
  })

  test('the eb_* steps are the service role\'s alone', async () => {
    const service = await executable('service_role')
    expect([...SERVICE_ONLY, ...SERVICE_JOBS].filter((fn) => !service.includes(fn))).toEqual([])
    const { rows } = await db.query<{ fn: string }>(`
      select n.nspname || '.' || x.proname || '(' || pg_get_function_identity_arguments(x.oid) || ')' as fn
      from pg_proc x join pg_namespace n on n.oid = x.pronamespace
      where n.nspname = 'public' and x.proname like 'eb\\_%'
        and (has_function_privilege('authenticated', x.oid, 'execute') or has_function_privilege('anon', x.oid, 'execute')
             or has_function_privilege('claude_reader', x.oid, 'execute'))`)
    expect(rows).toEqual([])
    const { rows: all } = await db.query<{ n: number }>(
      `select count(*)::int as n from pg_proc x where x.pronamespace = 'public'::regnamespace and x.proname like 'eb\\_%'`)
    expect(all[0].n).toBe(SERVICE_ONLY.length)
  })

  test('the Claude login roles log in (M5) with connection limit 6, no expiry and no password yet', async () => {
    const { rows } = await db.query<Record<string, unknown>>(`
      select r.rolname, r.rolcanlogin, r.rolinherit, r.rolconnlimit, r.rolvaliduntil, r.rolpassword is null as no_password,
             r.rolsuper or r.rolcreaterole or r.rolcreatedb or r.rolreplication or r.rolbypassrls as powers,
             array(select g.rolname::text from pg_auth_members m join pg_roles g on g.oid = m.roleid
                   where m.member = r.oid order by 1) as member_of
      from pg_authid r where r.rolname like 'claude\\_m_' order by 1`)
    const role = (rolname: string) => ({
      rolname, rolcanlogin: true, rolinherit: true, rolconnlimit: 6, rolvaliduntil: null, no_password: true,
      powers: false, member_of: ['claude_reader'],
    })
    expect(rows).toEqual([role('claude_m1'), role('claude_m2'), role('claude_m3'), role('claude_m4')])
  })

  test('each Claude login role carries its own timeouts (role settings are not inherited)', async () => {
    const { rows } = await db.query<{ rolname: string; setconfig: string[] }>(`
      select r.rolname, array(select x from unnest(s.setconfig) x order by x) as setconfig
      from pg_roles r join pg_db_role_setting s on s.setrole = r.oid and s.setdatabase = 0
      where r.rolname in ('claude_reader', 'claude_m1', 'claude_m2', 'claude_m3', 'claude_m4') order by 1`)
    const timeouts = ['idle_in_transaction_session_timeout=60s', 'statement_timeout=30s']
    expect(rows).toEqual([
      { rolname: 'claude_m1', setconfig: timeouts },
      { rolname: 'claude_m2', setconfig: timeouts },
      { rolname: 'claude_m3', setconfig: timeouts },
      { rolname: 'claude_m4', setconfig: timeouts },
      { rolname: 'claude_reader', setconfig: timeouts },
    ])
  })

  test('every view is security_invoker and every function pins an empty search_path', async () => {
    const { rows: views } = await db.query<{ relname: string }>(`
      select c.relname from pg_class c
      where c.relnamespace = 'public'::regnamespace and c.relkind = 'v'
        and not coalesce(c.reloptions @> array['security_invoker=true'], false)`)
    expect(views).toEqual([])
    const { rows: fns } = await db.query<{ fn: string }>(`
      select n.nspname || '.' || x.proname as fn
      from pg_proc x join pg_namespace n on n.oid = x.pronamespace
      where ${ourSchemas} and ${notExtensionMember}
        and not coalesce(x.proconfig @> array['search_path=""'], false)`)
    expect(fns).toEqual([])
  })
})

// M5: what each Claude login role may do (data-model.md §3–§4; AGENTS.md decision 7). Everything
// comes through membership of claude_reader; nothing is granted to a login role itself.
const CLAUDE_ROLES = ['claude_m1', 'claude_m2', 'claude_m3', 'claude_m4'] as const
// Never Claude's, by name and every overload: budgeting, the register's writers, deletes, imports,
// reconciling, accounts, bank links, the review list's answers kept for a person, the first-login
// flag, the keep-alive. Every eb_* step and every delete_* function but CLAUDE_DELETES are checked on top.
const NOT_CLAUDES = [
  'add_transaction', 'apply_held_rows', 'assign', 'bank_account_summary', 'clear_must_change_password',
  'clear_review_flag', 'close_account', 'delete_payee_alias', 'delete_transaction', 'disconnect_connection',
  'dismiss_pending', 'heartbeat', 'import_rows', 'map_bank_account', 'open_account', 'reconcile_account',
  'resolve_possible_duplicate', 'save_split', 'save_transfer', 'set_offbudget_balance', 'update_transaction',
  // M6
  'apply_account_held_rows', 'set_target', 'update_account',
  // 2026-10-23
  'snooze_target',
  // held rows
  'resolve_held_row', 'retry_held_rows',
  // quick assign
  'quick_assign', 'quick_assign_preview',
  // scheduled transactions: Claude reads them and changes none
  'delete_scheduled', 'enter_scheduled_now', 'save_scheduled', 'skip_scheduled_once',
  // payee identity: Claude reads payee_keys and payee_merges and merges nothing
  'keep_payees_apart', 'merge_payees', 'rebuild_payee_keys',
  // categories from history: Claude reads category_corrections and mcc_categories and runs no backlog
  'suggest_for_backlog',
  // transfers in the payee field: ending one may delete a side, so Claude keeps unlink_transfer
  'set_transfer', 'undo_transfer',
]
// The delete_* functions that are Claude's (2026-10-25): a category or a group, merged into another
// (rules §10). Every other delete_* is checked as not Claude's.
const CLAUDE_DELETES = ['delete_category', 'delete_category_group']
// What a member reads in bank_connections: everything but the session and the nonce.
const CONNECTION_COLUMNS = [
  'aspsp_country', 'aspsp_name', 'created_at', 'eb_application_id', 'id', 'key_secret_name', 'last_error_code',
  'last_success_at', 'owner_user_id', 'status', 'valid_until',
]

async function selectable(role: string): Promise<string[]> {
  const { rows } = await db.query<{ rel: string }>(`
    select c.relname as rel from pg_class c
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm')
      and has_any_column_privilege($1, c.oid, 'select')
    order by 1`, [role])
  return rows.map((r) => r.rel)
}

describe('Claude roles (M5)', () => {
  for (const role of CLAUDE_ROLES) {
    test(`${role} executes its writers, the engine and the read functions, and nothing else`, async () => {
      expect(await executable(role)).toEqual([...CLAUDE_WRITES, ...READS, ...ENGINE, ...POLICY_HELPERS].sort())
    })

    test(`${role} cannot execute assign, save_transfer, save_split, import_rows, reconcile_account, a delete_* but a category's or a group's, the register writers or an eb_* step`, async () => {
      const { rows } = await db.query<{ proname: string; can: boolean }>(`
        select x.proname, bool_or(has_function_privilege($1, x.oid, 'execute')) as can
        from pg_proc x
        where x.pronamespace = 'public'::regnamespace
          and (x.proname = any($2) or x.proname like 'eb\\_%' or (x.proname like 'delete\\_%' and x.proname <> all($3)))
        group by 1 order by 1`, [role, NOT_CLAUDES, CLAUDE_DELETES])
      expect(rows.filter((r) => r.can).map((r) => r.proname)).toEqual([])
      // every name exists, so the check cannot pass by a typo
      expect(NOT_CLAUDES.filter((n) => !rows.some((r) => r.proname === n))).toEqual([])
      expect(rows.filter((r) => r.proname.startsWith('eb_')).length).toBeGreaterThanOrEqual(SERVICE_ONLY.length)
    })

    test(`${role} reads every table and view a member reads, the connection secrets excepted, and writes none`, async () => {
      const member = (await selectable('authenticated')).filter((r) => r !== 'heartbeat')
      expect(await selectable(role)).toEqual(member)
      expect(member).toEqual(expect.arrayContaining(['transactions', 'v_contributions', 'v_review', 'v_transactions']))
      const { rows: cols } = await db.query<{ attname: string }>(`
        select a.attname from pg_attribute a
        where a.attrelid = 'public.bank_connections'::regclass and a.attnum > 0 and not a.attisdropped
          and has_column_privilege($1, a.attrelid, a.attnum, 'select')
        order by 1`, [role])
      expect(cols.map((c) => c.attname)).toEqual(CONNECTION_COLUMNS)
      const { rows: writes } = await db.query<{ rel: string }>(`
        select n.nspname || '.' || c.relname as rel
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname in ('public', 'private', 'auth', 'extensions') and c.relkind in ('r', 'p', 'v', 'm', 'S')
          and (has_any_column_privilege($1, c.oid, 'insert, update')
               or (c.relkind <> 'S' and has_table_privilege($1, c.oid, 'delete, truncate, references, trigger')))`, [role])
      expect(writes).toEqual([])
    })

    test(`${role} holds no grant of its own, creates nothing, and has no Supabase schema but public and private`, async () => {
      const { rows: own } = await db.query<{ obj: string }>(`
        select c.oid::regclass::text as obj from pg_class c, aclexplode(c.relacl) a
        where a.grantee = $1::regrole
        union all
        select x.oid::regprocedure::text from pg_proc x, aclexplode(x.proacl) a where a.grantee = $1::regrole
        union all
        select n.nspname from pg_namespace n, aclexplode(n.nspacl) a where a.grantee = $1::regrole`, [role])
      expect(own).toEqual([])
      const { rows: schemas } = await db.query<{ nspname: string; usage: boolean; create: boolean }>(`
        select n.nspname, has_schema_privilege($1, n.oid, 'usage') as usage, has_schema_privilege($1, n.oid, 'create') as create
        from pg_namespace n where n.nspname in ('public', 'private', 'auth', 'extensions') order by 1`, [role])
      expect(schemas).toEqual([
        { nspname: 'auth', usage: false, create: false },
        { nspname: 'extensions', usage: false, create: false },
        { nspname: 'private', usage: true, create: false },
        { nspname: 'public', usage: true, create: false },
      ])
    })
  }

  test('the M5 migration refuses to turn on login while any Claude grant differs from the model', async () => {
    const M5 = '20261022080000_claude_access.sql'
    const before = migrationFiles().filter((m) => m.name < M5)
    const m5 = migrationFiles().find((m) => m.name === M5)!
    const here = fileURLToPath(new URL('.', import.meta.url))
    for (const drift of [
      'grant execute on function public.assign(uuid, date, bigint, int) to claude_reader',
      'grant update (memo) on public.transactions to claude_reader',
      'grant select (session_id) on public.bank_connections to claude_reader',
      'grant execute on function public.delete_payee_alias(uuid) to claude_m2',
      'grant authenticated to claude_m1',
      'revoke execute on function public.rules_health(uuid, date) from claude_reader',
    ]) {
      const old = new PGlite()
      await old.exec(readFileSync(join(here, 'shim.sql'), 'utf8'))
      for (const { sql } of before) await old.exec(sql)
      await old.exec(drift)
      await expect(old.exec(m5.sql), drift).rejects.toThrow(/does not hold|is not as docs\/data-model.md/)
      const { rows } = await old.query<{ n: number }>(
        `select count(*)::int as n from pg_roles where rolname like 'claude\\_%' and rolcanlogin`)
      expect({ drift, login: rows[0].n }).toEqual({ drift, login: 0 })
      await old.close()
    }
  })

  test('the category writers migration (2026-10-25) refuses to apply while any other Claude grant differs', async () => {
    const CATEGORIES = '20261025100000_claude_category_writers.sql'
    const before = migrationFiles().filter((m) => m.name < CATEGORIES)
    const m = migrationFiles().find((f) => f.name === CATEGORIES)!
    const here = fileURLToPath(new URL('.', import.meta.url))
    const old = newPglite()
    await old.exec(readFileSync(join(here, 'shim.sql'), 'utf8'))
    for (const { sql } of before) await old.exec(sql)
    for (const drift of [
      'grant execute on function public.assign(uuid, date, bigint, int) to claude_reader',
      'grant insert on public.categories to claude_reader',
      'grant execute on function public.merge_payees(uuid, uuid) to claude_m1',
    ]) {
      await old.exec('begin')
      await old.exec(drift)
      await expect(old.exec(m.sql), drift).rejects.toThrow(/does not hold|holds a grant of its own/)
      await old.exec('rollback')
      const { rows } = await old.query<{ n: number }>(
        `select count(*)::int as n from pg_proc where proname in ('add_category', 'add_category_group')`)
      expect({ drift, created: rows[0].n }).toEqual({ drift, created: 0 })
    }
    await old.close()
  })

  test('every table, view and function in public has a one-line comment (data-model.md §5)', async () => {
    const { rows } = await db.query<{ obj: string }>(`
      select c.relname as obj from pg_class c
      where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm')
        and coalesce(obj_description(c.oid, 'pg_class'), '') = ''
      union all
      select x.oid::regprocedure::text from pg_proc x
      where x.pronamespace = 'public'::regnamespace and coalesce(obj_description(x.oid, 'pg_proc'), '') = ''
      order by 1`)
    expect(rows.map((r) => r.obj)).toEqual([])
  })
})

describe('membership', () => {
  test('a new login gets a profile; members see their own budgets only', async () => {
    const w = await createUser(db, 'w@example.test')
    const s = await createUser(db, 's@example.test')
    const { rows: profiles } = await db.query<{ display_name: string }>(
      `select display_name from public.profiles where user_id = $1`,
      [w],
    )
    expect(profiles).toEqual([{ display_name: 'w' }])

    const { rows: budgets } = await db.query<{ id: string; name: string }>(
      `insert into public.budgets (name) values ('W personal'), ('S personal'), ('Household') returning id, name`,
    )
    const id = Object.fromEntries(budgets.map((b) => [b.name, b.id]))
    await db.query(`insert into public.budget_members values ($1, $2), ($3, $4), ($5, $2), ($5, $4)`, [
      id['W personal'], w, id['S personal'], s, id['Household'],
    ])

    const seenBy = (user: string) =>
      asUser(db, user, async (tx) =>
        (await tx.query<{ name: string }>(`select name from public.budgets order by name`)).rows.map((r) => r.name),
      )
    expect(await seenBy(w)).toEqual(['Household', 'W personal'])
    expect(await seenBy(s)).toEqual(['Household', 'S personal'])

    const coMembers = await asUser(db, w, async (tx) =>
      (await tx.query<{ display_name: string }>(`select display_name from public.profiles order by 1`)).rows,
    )
    expect(coMembers.map((r) => r.display_name)).toEqual(['s', 'w'])
  })

  test('a JWT for nobody sees nothing', async () => {
    const rows = await asUser(db, '00000000-0000-0000-0000-000000000000', async (tx) =>
      (await tx.query(`select * from public.budgets`)).rows,
    )
    expect(rows).toEqual([])
  })
})

describe('heartbeat()', () => {
  test('anon writes one row a minute at most and prunes rows older than 30 days', async () => {
    await db.exec(`delete from public.heartbeat;
      insert into public.heartbeat (at) values (now() - interval '31 days'), (now() - interval '2 minutes');`)
    await asAnon(db, (tx) => tx.query(`select public.heartbeat()`))
    await asAnon(db, (tx) => tx.query(`select public.heartbeat()`))
    const { rows } = await db.query<{ n: number; old: number }>(
      `select count(*)::int as n, count(*) filter (where at < now() - interval '30 days')::int as old from public.heartbeat`,
    )
    expect(rows[0]).toEqual({ n: 2, old: 0 })
  })

  test('anon cannot read or write the table directly', async () => {
    await expect(asAnon(db, (tx) => tx.query(`select * from public.heartbeat`))).rejects.toThrow(/permission denied/)
    await expect(asAnon(db, (tx) => tx.query(`insert into public.heartbeat default values`))).rejects.toThrow(
      /permission denied/,
    )
  })
})
