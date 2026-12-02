-- Claude Code access (AGENTS.md decision 7 and M5; docs/data-model.md §3 "Claude roles", §4, §5;
-- docs/db-guide.md). M5.
--
-- * The grants are checked before anything else: claude_m1 and claude_m2 hold nothing
--   directly and inherit exactly claude_reader's privileges (data-model.md §3–§4): select on
--   every table and view a member may see (heartbeat excepted; bank_connections without
--   session_id, auth_state and auth_state_expires_at), execute on the eight audited writers
--   Claude may call (set_category, set_payee, set_memo, approve, add_payee_alias, link_transfer,
--   unlink_transfer, apply_rules), the engine (budget_months, category_months, account_balances
--   and their today wrappers), the read functions (rules_health, sync_health,
--   v_connection_health, transfer_candidates, fx_transfer_candidates, normalise_payee) and the
--   policy helpers; no insert, update, delete or truncate anywhere; no CREATE in public or
--   private; members of claude_reader only; no superuser, createrole, createdb, replication or
--   bypassrls. Earlier migrations granted all of it; any drift raises here, before login is
--   turned on. Usage on a Supabase schema that holds secrets or jobs (auth, vault, cron, net,
--   storage) is reported as a warning: those grants belong to supabase_admin.
-- * Then both roles become LOGIN with connection limit 2 (one read-only and one write MCP
--   server per person, docs/db-guide.md §8) and no VALID UNTIL (they never expire; the password
--   is the control). No password is set here: Alice installs a pre-computed SCRAM-SHA-256
--   verifier with scripts/claude-role-password.sh (SETUP.md "Add-on 3"), so until then no
--   password can match and nobody logs in as either role.
-- * v_transactions gains source_ref (source extras: the YNAB import id and flag, csv_id, the raw
--   bank row, the payee rule, the auto-approval date) and auto_approved (approved by a payee rule
--   rather than by a person, from source_ref.auto_approved; migration 20261022070000).
-- * v_contributions: inflows to Inflow: Ready to Assign per budget, month and payee, so "did both
--   Household contributions arrive this month?" is one query (the monthly-review skill).
-- * comment on every public function that had none (data-model.md §5: every table, view and
--   function carries one line of semantics; the privileges test keeps it so).

-- 1. The grants, checked -------------------------------------------------------------------------------

-- PostgreSQL 15 and later give PUBLIC no CREATE on schema public; this keeps it so, since an object a
-- Claude role created there would carry that role's default privileges (execute for PUBLIC).
revoke create on schema public from public;

do $$
declare
  v_role text;
  v_bad text;
  v_expected regprocedure[] := array[
    -- the audited writers Claude may call (data-model.md §4)
    'public.set_category(uuid, uuid)', 'public.set_payee(uuid, text)', 'public.set_memo(uuid, text)',
    'public.approve(uuid[])', 'public.add_payee_alias(uuid, text, public.match_kind, text, uuid, boolean)',
    'public.link_transfer(uuid, uuid)', 'public.unlink_transfer(uuid)', 'public.apply_rules(uuid)',
    -- the engine and its wrappers (data-model.md §5)
    'public.budget_months(uuid, date, date, date)', 'public.budget_months(uuid, date, date)',
    'public.category_months(uuid, date, date, date)', 'public.category_months(uuid, date, date)',
    'public.account_balances(uuid, date)', 'public.account_balances(uuid)',
    -- read only
    'public.rules_health(uuid, date)', 'public.sync_health(uuid)', 'public.v_connection_health(date)',
    'public.transfer_candidates(uuid)', 'public.fx_transfer_candidates(uuid)', 'public.normalise_payee(text)',
    -- what row-level security calls on the reader's behalf
    'private.app_user_id()', 'private.my_budget_ids()', 'private.actor()', 'private.my_connection_ids()',
    'private.my_bank_account_ids()', 'private.my_import_batch_ids()'
  ]::regprocedure[];
begin
  foreach v_role in array array['claude_reader', 'claude_m1', 'claude_m2'] loop
    select string_agg(x.fn, ', ' order by x.fn) into v_bad
    from (
      select 'execute ' || p.oid::regprocedure::text || ' (not Claude''s)' as fn
      from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
      where n.nspname in ('public', 'private')
        and not exists (select 1 from pg_catalog.pg_depend d where d.objid = p.oid and d.deptype = 'e')
        and pg_catalog.has_function_privilege(v_role, p.oid, 'execute')
        and p.oid <> all(v_expected::oid[])
      union all
      select 'cannot execute ' || e::text from unnest(v_expected) e
      where not pg_catalog.has_function_privilege(v_role, e, 'execute')
      union all
      select 'writes ' || n.nspname || '.' || c.relname
      from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname in ('public', 'private') and c.relkind in ('r', 'p', 'v', 'm', 'f')
        and (pg_catalog.has_any_column_privilege(v_role, c.oid, 'insert, update')
             or pg_catalog.has_table_privilege(v_role, c.oid, 'delete, truncate, references, trigger'))
      union all
      select 'reads public.bank_connections.' || col
      from unnest(array['session_id', 'auth_state', 'auth_state_expires_at']) col
      where pg_catalog.has_column_privilege(v_role, 'public.bank_connections', col, 'select')
      union all
      select 'creates in schema ' || s from unnest(array['public', 'private']) s
      where pg_catalog.has_schema_privilege(v_role, s, 'create')
    ) x;
    if v_bad is not null then
      raise exception 'the Claude access model (docs/data-model.md §3–§4) does not hold for %: %', v_role, v_bad;
    end if;
  end loop;

  foreach v_role in array array['claude_m1', 'claude_m2'] loop
    select string_agg(x.problem, ', ') into v_bad
    from (
      select 'member of ' || g.rolname as problem
      from pg_catalog.pg_auth_members m join pg_catalog.pg_roles g on g.oid = m.roleid
      where m.member = v_role::regrole and g.rolname <> 'claude_reader'
      union all
      select 'not a member of claude_reader'
      where not pg_catalog.pg_has_role(v_role, 'claude_reader', 'usage')
      union all
      select 'role attribute ' || a
      from pg_catalog.pg_roles r,
           unnest(array[case when r.rolsuper then 'superuser' end, case when r.rolcreaterole then 'createrole' end,
                        case when r.rolcreatedb then 'createdb' end, case when r.rolreplication then 'replication' end,
                        case when r.rolbypassrls then 'bypassrls' end, case when not r.rolinherit then 'noinherit' end]) a
      where r.rolname = v_role and a is not null
      union all
      select 'a direct grant on ' || c.oid::regclass::text
      from pg_catalog.pg_class c
      where c.relnamespace in ('public'::regnamespace, 'private'::regnamespace)
        and exists (select 1 from aclexplode(c.relacl) x where x.grantee = v_role::regrole)
      union all
      select 'a direct grant on ' || p.oid::regprocedure::text
      from pg_catalog.pg_proc p
      where p.pronamespace in ('public'::regnamespace, 'private'::regnamespace)
        and exists (select 1 from aclexplode(p.proacl) x where x.grantee = v_role::regrole)
    ) x;
    if v_bad is not null then
      raise exception 'the Claude login role % is not as docs/data-model.md §3 describes: %', v_role, v_bad;
    end if;

    -- Supabase's own schemas: present on the platform, absent in the PGlite tests
    select string_agg(n.nspname, ', ' order by n.nspname) into v_bad
    from pg_catalog.pg_namespace n
    where n.nspname in ('auth', 'vault', 'cron', 'net', 'storage', 'supabase_functions', 'pgsodium')
      and pg_catalog.has_schema_privilege(v_role, n.oid, 'usage');
    if v_bad is not null then
      raise warning '% has usage on schema(s) %; check SETUP.md "Add-on 3"''s verification query', v_role, v_bad;
    end if;
  end loop;
end $$;

-- 2. Login ---------------------------------------------------------------------------------------------

-- No password and no VALID UNTIL: the verifier comes from scripts/claude-role-password.sh.
alter role claude_m1 login connection limit 2;
alter role claude_m2 login connection limit 2;

-- 3. v_transactions: source_ref and auto_approved, appended ---------------------------------------------

create or replace view public.v_transactions with (security_invoker = true) as
select t.budget_id, b.name as budget_name, t.id, t.date, t.account_id, a.name as account_name, a.on_budget,
       a.currency as account_currency, t.payee_id, p.name as payee_name, t.category_id, c.name as category_name,
       case
         when t.is_split then null
         when not a.on_budget then 'off_budget'
         when t.transfer_id is not null and x.on_budget then 'transfer'
         when t.category_id is null then 'uncategorised'
         when c.is_inflow then 'income'
         else 'activity'
       end as role,
       t.transfer_id, x.account_id as transfer_account_id, x.name as transfer_account_name,
       t.amount, t.amount_budget, t.fx_rate_micro, t.memo, t.cleared, t.approved, t.kind, t.is_split,
       case when t.is_split then (
         select jsonb_agg(jsonb_build_object(
                  'id', l.id, 'amount', l.amount, 'amount_budget', l.amount_budget,
                  'category_id', l.category_id, 'category_name', lc.name, 'transfer_id', l.transfer_id,
                  'transfer_account_name', (select pa.name from public.transactions pt
                                            join public.accounts pa on pa.id = pt.account_id
                                            where pt.transfer_id = l.transfer_id and pt.deleted_at is null limit 1),
                  'memo', l.memo) order by l.sort_order)
         from public.transaction_lines l left join public.categories lc on lc.id = l.category_id
         where l.transaction_id = t.id)
       end as lines,
       t.bank_payee_raw, t.bank_memo, t.bank_date, t.bank_status, t.import_source, t.needs_review,
       t.version, t.created_at, t.updated_at,
       t.source_ref,
       coalesce(t.approved and t.source_ref ? 'auto_approved', false) as auto_approved
from public.transactions t
join public.accounts a on a.id = t.account_id
left join public.budgets b on b.id = t.budget_id
left join public.payees p on p.id = t.payee_id
left join public.categories c on c.id = t.category_id
left join lateral (
  select pa.id as account_id, pa.name, pa.on_budget
  from (select pt.account_id from public.transactions pt
        where pt.transfer_id = t.transfer_id and pt.id <> t.id and pt.deleted_at is null
        union all
        select lt.account_id from public.transaction_lines pl join public.transactions lt on lt.id = pl.transaction_id
        where pl.transfer_id = t.transfer_id and lt.deleted_at is null and lt.is_split) o
  join public.accounts pa on pa.id = o.account_id
  limit 1
) x on t.transfer_id is not null
where t.deleted_at is null;
comment on view public.v_transactions is
  'The register: one row per live transaction with account, payee and category names, its role in the budget (as in v_budget_lines; null for a split, whose lines carry the categories), the transfer partner account, split lines nested as JSON, source_ref (source extras: YNAB import id and flag, csv_id, the raw bank row, the payee rule, the auto-approval date) and auto_approved (approved by a payee rule, not by a person). Query it first, always with a budget_id and date filter, named columns and a limit.';

-- 4. v_contributions -------------------------------------------------------------------------------------

-- Money arriving in Ready to Assign, per payee and month: on-budget rows and split lines
-- categorised Inflow: Ready to Assign (v_budget_lines role income), kind normal, so starting
-- balances and reconciliation or balance adjustments stay out. In Household these are the two
-- people's contributions (their transfers in from personal banks, under their payee names).
create view public.v_contributions with (security_invoker = true) as
select bl.budget_id, bl.budget_name, bl.month, bl.payee_id, bl.payee_name,
       count(distinct bl.transaction_id)::int as transactions,
       sum(bl.amount_budget)::bigint as total,
       min(bl.date) as first_date, max(bl.date) as last_date
from public.v_budget_lines bl
where bl.role = 'income' and bl.kind = 'normal'
group by bl.budget_id, bl.budget_name, bl.month, bl.payee_id, bl.payee_name;
comment on view public.v_contributions is
  'Inflows to Inflow: Ready to Assign per budget, month and payee (budget currency, cents): transactions, total, first_date, last_date; starting balances and adjustments excluded. In Household, "did both contributions arrive this month?" is this view for the month, compared with the months before. Filter by budget_id and month.';

grant select on public.v_contributions to authenticated, claude_reader;

-- 5. Comments where there were none ----------------------------------------------------------------------

comment on function public.set_category(uuid, uuid) is
  'Categorise a transaction or a split line of one of your budgets; null makes it Uncategorised. Refused on off-budget rows, split parents (categorise their lines) and transfers between two on-budget accounts. Claude and the app; audited.';
comment on function public.set_payee(uuid, text) is
  'Rename a transaction''s payee, creating the payee in its budget when the name is new; an empty name clears it. Returns the payee id. Claude and the app; audited.';
comment on function public.set_memo(uuid, text) is
  'Set a transaction''s memo (trimmed; empty clears it). Claude and the app; audited.';
comment on function public.approve(uuid[]) is
  'Approve live transactions of your budgets, all or nothing; approval changes no number (budget-rules.md §1). A person''s approval clears the review flag; Claude''s clears only transfer_ambiguous, so bank_reverted, bank_amount_changed and possible_duplicate wait for a person. A newly approved categorised row teaches its payee''s default category (bank-sync.md §6). Returns the rows changed.';
comment on function public.add_payee_alias(uuid, text, public.match_kind, text, uuid, boolean) is
  'A payee rule (bank-sync.md §5): raw bank payees matching p_pattern (exact, prefix or regex) get payee p_payee, category p_category (optional) and, with p_auto_approve, approval at import; an existing rule with the same kind and pattern is replaced. Returns the rule id. apply_rules() applies it to waiting rows. Claude and the app; audited.';
comment on function public.link_transfer(uuid, uuid) is
  'Link two plain rows of one budget in different accounts as a transfer (budget-rules.md §5, §12): same currency needs equal and opposite amounts, cross-currency only opposite signs; dated on the outflow''s date (the other side''s old date goes in its memo); categories kept only on the on-budget side of an off-budget transfer; clears transfer_ambiguous. Returns the transfer id. Claude and the app; audited.';
comment on function public.unlink_transfer(uuid) is
  'Undo a transfer of one of your budgets: both sides (and any split line) become plain rows on their current dates, the parent goes; sides between on-budget accounts become Uncategorised. Claude and the app; audited.';
comment on function public.assign(uuid, date, bigint, integer) is
  'Set the amount assigned to a category in a month (budget-rules.md §2). p_version is the version read (null when no row): EE409 when stale. Returns the new version. The app only.';
comment on function public.save_transfer(uuid, uuid, date, uuid, uuid, bigint, bigint, uuid, text, bigint) is
  'Create (p_transfer null) or edit a transfer in one request (budget-rules.md §5, §12): p_amount leaves p_from_account, p_to_amount arrives in p_to_account (required across currencies), p_category on the on-budget side of an off-budget transfer only. Returns the transfer id. The app only.';
comment on function public.save_split(uuid, jsonb, bigint, date) is
  'Replace a transaction''s split lines in one request (budget-rules.md §6): lines with a category and/or a transfer account, summing to the parent; an empty array un-splits; optional new amount and date. Returns the transaction id. The app only.';
comment on function public.add_transaction(uuid, date, bigint, text, uuid, text, public.cleared_state, boolean, bigint) is
  'A plain row entered by hand: signed amount in the account currency, payee by name, category (none off-budget), memo, cleared, approved, optional budget-currency override for a foreign account. Returns the id. The app only.';
comment on function public.update_transaction(uuid, integer, uuid, date, bigint, text, uuid, text, public.cleared_state, boolean, bigint) is
  'The whole editable state of a row, with the version read (EE409 when stale): account, date, amount, payee, category, memo, cleared, approved, budget-currency override. A transfer side''s or split''s account, date and amount stay with save_transfer and save_split. Returns the new version. The app only.';
comment on function public.delete_transaction(uuid, integer) is
  'Soft-delete a row with the version read (EE409 when stale); a transfer deletes both sides, a split the partners of its transfer lines. Returns the rows deleted. The app only.';
comment on function public.open_account(uuid, text, public.account_kind, boolean, date, bigint, text) is
  'Open an account, on- or off-budget for life, with its starting balance row dated the opening date (budget-rules.md §7; Inflow: Ready to Assign on-budget). Returns the account id. The app only.';
comment on function public.close_account(uuid, date) is
  'Close an account whose native balance is zero (budget-rules.md §10, §12), writing an FX Adjustment first for a budget-currency remainder. Returns {fx_adjustment_id, fx_adjustment}. The app only.';
comment on function public.reconcile_account(uuid, bigint, date) is
  'Reconcile an account against the bank (budget-rules.md §8): an adjustment for the difference from the cleared balance, then cleared rows through p_as_of become reconciled. Returns {adjustment_id, adjustment, reconciled}. The app only.';
comment on function public.set_offbudget_balance(uuid, bigint, date) is
  'Set an off-budget account''s balance on a date (budget-rules.md §9): the difference becomes a Manual Balance Adjustment with no category; no budget number changes. Returns {adjustment_id, adjustment}. The app only.';
comment on function public.eb_note_error(uuid, text) is
  'eb-callback: records an error code (at most 64 characters) on the connection. Service role only.';
comment on function public.budget_months(uuid, date, date) is
  'budget_months() with p_today = today in Europe/Dublin.';
comment on function public.category_months(uuid, date, date) is
  'category_months() with p_today = today in Europe/Dublin.';
comment on function public.account_balances(uuid) is
  'account_balances() as of today in Europe/Dublin.';
