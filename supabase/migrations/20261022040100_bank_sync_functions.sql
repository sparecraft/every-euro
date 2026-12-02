-- Enable Banking connect, callback and initial pull (docs/bank-sync.md §2–§4, §8; data-model.md
-- §2, §4; AGENTS.md decisions 2, 11). M3a.
--
-- 1. Service-role functions, one per step of the Edge Functions eb-auth-start, eb-callback and
--    eb-sync-worker, so the functions never write a table directly and every step is one
--    transaction that PGlite tests. Each sets app.job, so the audit log names the job
--    (service:eb-auth-start, service:eb-callback, service:eb-initial). Executable by service_role
--    only; Edge Functions call them after their own caller check.
--      eb_auth_begin       the owner's connection gets a fresh single-use state nonce, 15 minutes
--      eb_claim_state      the callback's one statement: the nonce is cleared as it is matched
--      eb_note_error       a failed code exchange is noted on the connection
--      eb_store_session    session, accounts by identification_hash (mappings kept), active, the run
--      eb_run_resume       an invocation takes over a running run: compare-and-set on its state
--      eb_run_checkpoint   the state after each page; a handoff counts a hop, hop > 20 ends the run
--      eb_store_balance    GET /balances' preferred balance on the bank account
--      eb_import_rows      a page of normalised rows: import_rows() for a mapped account, else held
--      eb_run_finish       the run's outcome on the run and the connection
-- 2. The owner's writers (the app): map_bank_account(), apply_held_rows(), bank_account_summary().
--
-- A run's state is the worker's checkpoint, written only by these functions: {v, psu: {ip,
-- user_agent}, accounts: [{id, uid, hash, step, continuation_key, pages, noref, pending}], lease}.
-- psu is the browser's address and user agent from the callback request (the initial pull is
-- user-present); pending holds an account's pending rows until its last page, so step 4's
-- occurrence count spans the whole fetch; lease changes on every takeover, so a stale or
-- repeated invocation cannot continue a run. The owner can read the state (RLS on sync_runs).
--
-- Unmapped bank accounts: their rows wait in bank_rows (held_reason unmapped), one row per key
-- (the booked row's eb: reference, or for a pending row its date, amount, payee and occurrence),
-- and go through import_rows() when the owner maps the account, booked rows oldest first and
-- pending rows last, at most p_limit per call. Applied rows leave bank_rows: they are in the
-- register, or held again under their import batch (before the account opened, future-dated).

-- Rows from a job: normalised rows as import_rows() takes them, booked ones with an eb:
-- reference, pending ones without (the same rule import_rows() applies to enable_banking
-- batches, checked here as well because unmapped rows wait in bank_rows first).
create function private.eb_check_rows(p_rows jsonb) returns void
language plpgsql immutable set search_path = '' as $$
declare
  bad record;
begin
  if jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'p_rows must be an array of normalised rows' using errcode = '22023';
  end if;
  select x.n into bad from jsonb_array_elements(p_rows) with ordinality x(e, n)
  where not (jsonb_typeof(x.e) = 'object'
             and coalesce(x.e ->> 'date', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
             and jsonb_typeof(x.e -> 'amount') = 'number' and (x.e ->> 'amount') ~ '^-?[0-9]{1,15}$'
             and coalesce(x.e ->> 'currency', '') ~ '^[A-Z]{3}$'
             and (x.e ->> 'transaction_date' is null or x.e ->> 'transaction_date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')
             and (x.e ->> 'value_date' is null or x.e ->> 'value_date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')
             and case x.e ->> 'status'
                   when 'booked' then coalesce(x.e ->> 'bank_reference', '') like 'eb:%'
                   when 'pending' then x.e ->> 'bank_reference' is null
                   else false end)
  limit 1;
  if found then
    raise exception 'bank row % is not a normalised bank row (date, whole cents, currency, booked with an eb: reference or pending without one)',
      bad.n using errcode = '22023';
  end if;
end $$;

-- 1. Service-role functions ----------------------------------------------------------------------

create function public.eb_auth_begin(p_connection uuid, p_user uuid, p_state text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  c record;
begin
  if coalesce(length(p_state), 0) < 32 then
    raise exception 'the state nonce must be at least 32 characters' using errcode = '22023';
  end if;
  perform pg_catalog.set_config('app.job', 'eb-auth-start', true);
  update public.bank_connections x
  set auth_state = p_state, auth_state_expires_at = pg_catalog.now() + interval '15 minutes'
  where x.id = p_connection and x.owner_user_id = p_user
  returning x.id, x.eb_application_id, x.key_secret_name, x.aspsp_name, x.aspsp_country into c;
  if not found then
    raise exception 'no bank connection % of yours', p_connection using errcode = 'P0002';
  end if;
  return jsonb_build_object('connection_id', c.id, 'eb_application_id', c.eb_application_id,
                            'key_secret_name', c.key_secret_name, 'aspsp_name', c.aspsp_name,
                            'aspsp_country', c.aspsp_country);
end $$;
comment on function public.eb_auth_begin(uuid, uuid, text) is
  'eb-auth-start (bank-sync.md §3 step 1): for the connection''s owner only, a fresh state nonce valid 15 minutes; returns what POST /auth needs. Service role only.';

-- The single statement of bank-sync.md §3 step 2: no row means a replay or an expired nonce.
create function public.eb_claim_state(p_state text) returns jsonb
language sql volatile security definer set search_path = '' as $$
  update public.bank_connections c set auth_state = null, auth_state_expires_at = null
  where c.auth_state = p_state and c.auth_state_expires_at > pg_catalog.now()
  returning jsonb_build_object('connection_id', c.id, 'owner_user_id', c.owner_user_id,
                               'eb_application_id', c.eb_application_id, 'key_secret_name', c.key_secret_name,
                               'aspsp_name', c.aspsp_name, 'aspsp_country', c.aspsp_country) $$;
comment on function public.eb_claim_state(text) is
  'eb-callback (bank-sync.md §3 step 2): matches and clears the single-use nonce in one statement; null when it is unknown, used or expired. Service role only.';

create function public.eb_note_error(p_connection uuid, p_error_code text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform pg_catalog.set_config('app.job', 'eb-callback', true);
  update public.bank_connections set last_error_code = left(p_error_code, 64) where id = p_connection;
end $$;

create function public.eb_store_session(p_connection uuid, p_session_id text, p_valid_until timestamptz,
                                        p_accounts jsonb, p_psu jsonb default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  c record;
  v_accounts jsonb;
  v_state jsonb;
  v_run uuid;
begin
  if coalesce(p_session_id, '') = '' then
    raise exception 'a session id is required' using errcode = '22004';
  end if;
  if jsonb_typeof(p_accounts) is distinct from 'array' then
    raise exception 'p_accounts must be an array of {uid, identification_hash, name, iban_masked, currency}' using errcode = '22023';
  end if;
  perform pg_catalog.set_config('app.job', 'eb-callback', true);
  select x.id, x.owner_user_id into c from public.bank_connections x where x.id = p_connection for update;
  if not found then
    raise exception 'no bank connection %', p_connection using errcode = 'P0002';
  end if;

  update public.bank_connections
  set session_id = p_session_id, valid_until = p_valid_until, status = 'active', last_error_code = null
  where id = p_connection;

  -- accounts by identification_hash: a re-consent keeps every mapping and gets new uids
  with incoming as (
    select distinct on (a ->> 'identification_hash')
           a ->> 'identification_hash' as hash, a ->> 'uid' as uid, nullif(left(btrim(a ->> 'name'), 200), '') as name,
           nullif(left(a ->> 'iban_masked', 40), '') as iban_masked, upper(nullif(a ->> 'currency', '')) as currency, n
    from jsonb_array_elements(p_accounts) with ordinality j(a, n)
    where coalesce(a ->> 'identification_hash', '') <> '' and coalesce(a ->> 'uid', '') <> ''
    order by a ->> 'identification_hash', n
  ), up as (
    insert into public.bank_accounts as ba (connection_id, identification_hash, eb_account_uid, name, iban_masked, currency)
    select p_connection, i.hash, i.uid, i.name, i.iban_masked, case when i.currency ~ '^[A-Z]{3}$' then i.currency end
    from incoming i
    on conflict (connection_id, identification_hash) do update
      set eb_account_uid = excluded.eb_account_uid,
          name = coalesce(excluded.name, ba.name),
          iban_masked = coalesce(excluded.iban_masked, ba.iban_masked),
          currency = coalesce(excluded.currency, ba.currency)
    returning ba.id, ba.identification_hash, ba.eb_account_uid, ba.account_id, ba.name
  )
  select jsonb_agg(jsonb_build_object('id', up.id, 'uid', up.eb_account_uid, 'hash', up.identification_hash,
                                      'mapped', up.account_id is not null, 'name', up.name) order by i.n)
  into v_accounts
  from up join incoming i on i.hash = up.identification_hash;
  v_accounts := coalesce(v_accounts, '[]');

  -- an account the new session no longer lists keeps its mapping but has no uid to fetch
  update public.bank_accounts ba set eb_account_uid = null
  where ba.connection_id = p_connection and ba.eb_account_uid is not null
    and ba.id not in (select (x ->> 'id')::uuid from jsonb_array_elements(v_accounts) x);

  -- the owner is asked to map each new feed (bank-sync.md §3 step 4)
  insert into public.alerts (user_id, kind, message, dedupe_key)
  select c.owner_user_id, 'unmapped_bank_account',
         'Link the bank account ' || coalesce(x ->> 'name', 'without a name') || ' to an account in one of your budgets.',
         'unmapped:' || (x ->> 'id')
  from jsonb_array_elements(v_accounts) x
  where not (x ->> 'mapped')::boolean
  on conflict (user_id, dedupe_key) where resolved_at is null do nothing;
  update public.alerts set resolved_at = pg_catalog.now()
  where user_id = c.owner_user_id and dedupe_key = 'reconsent:' || p_connection and resolved_at is null;

  -- one pull at a time per connection: an older run would fetch with a dead session
  update public.sync_runs set status = 'error', error_code = 'superseded', finished_at = pg_catalog.now()
  where connection_id = p_connection and status = 'running';

  v_state := jsonb_build_object(
    'v', 1,
    'psu', case when jsonb_typeof(p_psu) = 'object'
                then jsonb_build_object('ip', left(p_psu ->> 'ip', 64), 'user_agent', left(p_psu ->> 'user_agent', 400)) end,
    'accounts', coalesce((select jsonb_agg(jsonb_build_object('id', x -> 'id', 'uid', x -> 'uid', 'hash', x -> 'hash'))
                          from jsonb_array_elements(v_accounts) x), '[]'));
  insert into public.sync_runs (job, connection_id, triggered_by, state)
  values ('eb-initial', p_connection, c.owner_user_id, v_state)
  returning id into v_run;
  return jsonb_build_object('run_id', v_run, 'state', v_state, 'accounts', v_accounts);
end $$;
comment on function public.eb_store_session(uuid, text, timestamptz, jsonb, jsonb) is
  'eb-callback (bank-sync.md §3 steps 2–3): stores the session, upserts the accounts by identification_hash keeping their mappings, sets the connection active, asks for unmapped accounts to be mapped and creates the eb-initial run with the browser''s PSU details. Service role only.';

create function public.eb_run_resume(p_run uuid, p_state jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r record;
begin
  update public.sync_runs x set state = x.state || jsonb_build_object('lease', pg_catalog.gen_random_uuid())
  where x.id = p_run and x.status = 'running' and x.state = p_state
  returning x.id, x.job, x.connection_id, x.hop, x.state into r;
  if not found then
    return null;  -- finished, or another invocation already continued from this state
  end if;
  perform pg_catalog.set_config('app.job', r.job, true);
  return jsonb_build_object('run_id', r.id, 'job', r.job, 'hop', r.hop, 'state', r.state, 'connection',
    (select jsonb_build_object('connection_id', c.id, 'session_id', c.session_id, 'eb_application_id', c.eb_application_id,
                               'key_secret_name', c.key_secret_name, 'aspsp_name', c.aspsp_name)
     from public.bank_connections c where c.id = r.connection_id));
end $$;
comment on function public.eb_run_resume(uuid, jsonb) is
  'eb-sync-worker: takes over a running run whose state is exactly p_state (compare-and-set; a new lease), returning the run and what the worker needs to call the bank; null when the run is finished or was already taken over. Service role only.';

create function public.eb_run_checkpoint(p_run uuid, p_state jsonb, p_handoff boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r record;
begin
  update public.sync_runs x set state = p_state, hop = x.hop + case when p_handoff then 1 else 0 end
  where x.id = p_run and x.status = 'running' and x.state ->> 'lease' is not distinct from p_state ->> 'lease'
  returning x.hop, x.job into r;
  if not found then
    raise exception 'run % is not running under this lease', p_run using errcode = '55000';
  end if;
  if p_handoff and r.hop > 20 then
    perform pg_catalog.set_config('app.job', r.job, true);
    update public.sync_runs set status = 'error', error_code = 'too_many_hops', finished_at = pg_catalog.now()
    where id = p_run;
    return jsonb_build_object('hop', r.hop, 'status', 'error');
  end if;
  return jsonb_build_object('hop', r.hop, 'status', 'running');
end $$;
comment on function public.eb_run_checkpoint(uuid, jsonb, boolean) is
  'eb-sync-worker: stores the state after a page; with p_handoff the next invocation continues it (hop + 1), and hop > 20 ends the run as an error (bank-sync.md §3 step 3). Service role only.';

create function public.eb_store_balance(p_run uuid, p_bank_account uuid, p_amount bigint, p_type text, p_date date)
returns void
language plpgsql security definer set search_path = '' as $$
declare
  r record;
begin
  select x.job, x.connection_id into r from public.sync_runs x where x.id = p_run and x.status = 'running';
  if not found then
    raise exception 'run % is not running', p_run using errcode = '55000';
  end if;
  perform pg_catalog.set_config('app.job', r.job, true);
  update public.bank_accounts
  set balance_amount = p_amount, balance_type = left(p_type, 8), balance_date = p_date, balance_fetched_at = pg_catalog.now()
  where id = p_bank_account and connection_id = r.connection_id;
end $$;

create function public.eb_import_rows(p_run uuid, p_bank_account uuid, p_rows jsonb, p_today date default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r record;
  ba record;
  v_batch uuid;
  v_res jsonb;
  v_n int := 0;
  v_rows int;
begin
  select x.id, x.job, x.connection_id into r from public.sync_runs x where x.id = p_run and x.status = 'running' for update;
  if not found then
    raise exception 'run % is not running', p_run using errcode = '55000';
  end if;
  select x.id, x.account_id, x.currency, a.budget_id into ba
  from public.bank_accounts x left join public.accounts a on a.id = x.account_id
  where x.id = p_bank_account and x.connection_id = r.connection_id;
  if not found then
    raise exception 'bank account % is not on this run''s connection', p_bank_account using errcode = 'P0002';
  end if;
  perform private.eb_check_rows(p_rows);
  perform pg_catalog.set_config('app.job', r.job, true);
  v_rows := jsonb_array_length(p_rows);

  update public.bank_accounts x
  set last_booked_date = greatest(x.last_booked_date, (select max((e ->> 'date')::date) from jsonb_array_elements(p_rows) e
                                                       where e ->> 'status' = 'booked'))
  where x.id = p_bank_account and exists (select 1 from jsonb_array_elements(p_rows) e where e ->> 'status' = 'booked');

  if v_rows = 0 then
    return jsonb_build_object('mapped', ba.account_id is not null, 'rows', 0, 'new', 0, 'pending', 0, 'duplicate', 0,
                              'matched', 0, 'held', 0);
  end if;

  if ba.account_id is null then
    -- held until the owner maps the account, once per key
    with x as (
      select e, n, e ->> 'status' as status, (e ->> 'date')::date as day, (e ->> 'transaction_date')::date as tday,
             (e ->> 'amount')::bigint as amount, nullif(btrim(e ->> 'payee_raw'), '') as payee_raw
      from jsonb_array_elements(p_rows) with ordinality j(e, n)
    ), k as (
      select x.*,
             case when x.status = 'booked' then x.e ->> 'bank_reference'
                  else format('pending:%s:%s:%s:%s', coalesce(x.tday, x.day), x.amount, pg_catalog.md5(coalesce(x.payee_raw, '')),
                              row_number() over (partition by x.status, coalesce(x.tday, x.day), x.amount, x.payee_raw order by x.n))
             end as key
      from x
    ), fresh as (
      select distinct on (k.key) k.* from k
      where not exists (select 1 from public.bank_rows br
                        where br.bank_account_id = p_bank_account and br.held_reason = 'unmapped' and br.payload ->> 'key' = k.key)
      order by k.key, k.n
    )
    insert into public.bank_rows (bank_account_id, bank_status, booking_date, value_date, transaction_date, amount, currency,
                                  payee_raw, memo, entry_reference, payload, held_reason)
    select p_bank_account, f.status::public.bank_status, case when f.status = 'booked' then f.day end,
           (f.e ->> 'value_date')::date, coalesce(f.tday, f.day), f.amount, f.e ->> 'currency', f.payee_raw,
           nullif(btrim(f.e ->> 'memo'), ''), nullif(f.e ->> 'entry_reference', ''),
           f.e || jsonb_build_object('key', f.key), 'unmapped'
    from fresh f;
    get diagnostics v_n = row_count;
    update public.sync_runs set rows_held = rows_held + v_n where id = p_run;
    return jsonb_build_object('mapped', false, 'rows', v_rows, 'new', 0, 'pending', 0, 'duplicate', v_rows - v_n,
                              'matched', 0, 'held', v_n);
  end if;

  insert into public.import_batches (budget_id, account_id, source, created_by)
  values (ba.budget_id, ba.account_id, 'enable_banking', private.actor())
  returning id into v_batch;
  v_res := public.import_rows(v_batch, jsonb_build_object('rows', p_rows, 'today', p_today), true);
  update public.sync_runs
  set rows_new = rows_new + (v_res ->> 'new')::int - (v_res ->> 'pending')::int,
      rows_pending = rows_pending + (v_res ->> 'pending')::int,
      rows_updated = rows_updated + (v_res ->> 'matched')::int,
      rows_held = rows_held + (v_res ->> 'held')::int
  where id = p_run;
  return jsonb_build_object('mapped', true) || v_res;
end $$;
comment on function public.eb_import_rows(uuid, uuid, jsonb, date) is
  'eb-sync-worker: one page (≤ 500 rows) for one bank account of the run''s connection: through import_rows() into the mapped account (an enable_banking batch), or held in bank_rows (unmapped) once per key until the owner maps it. Adds the counts to the run. Service role only.';

create function public.eb_run_finish(p_run uuid, p_status public.run_status, p_error_code text default null,
                                     p_needs_reconsent boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r record;
begin
  if p_status = 'running' then
    raise exception 'a finished run is ok, partial or error' using errcode = '22023';
  end if;
  update public.sync_runs x
  set status = p_status, finished_at = pg_catalog.now(), error_code = left(p_error_code, 64),
      state = case when p_status = 'ok' then x.state - 'psu' else x.state end
  where x.id = p_run and x.status = 'running'
  returning x.id, x.job, x.connection_id, x.status, x.rows_new, x.rows_updated, x.rows_pending, x.rows_held into r;
  if not found then
    raise exception 'run % is not running', p_run using errcode = '55000';
  end if;
  perform pg_catalog.set_config('app.job', r.job, true);
  update public.bank_connections c
  set last_success_at = case when p_status = 'ok' then pg_catalog.now() else c.last_success_at end,
      last_error_code = case when p_status = 'ok' then null else left(p_error_code, 64) end,
      status = case when p_needs_reconsent then 'needs_reconsent'::public.connection_status else c.status end
  where c.id = r.connection_id;
  if p_needs_reconsent then
    insert into public.alerts (user_id, kind, message, dedupe_key)
    select c.owner_user_id, 'needs_reconsent', 'Your bank connection to ' || c.aspsp_name || ' needs to be renewed.',
           'reconsent:' || c.id
    from public.bank_connections c where c.id = r.connection_id
    on conflict (user_id, dedupe_key) where resolved_at is null do nothing;
  end if;
  return jsonb_build_object('run_id', r.id, 'status', r.status, 'rows_new', r.rows_new, 'rows_updated', r.rows_updated,
                            'rows_pending', r.rows_pending, 'rows_held', r.rows_held);
end $$;
comment on function public.eb_run_finish(uuid, public.run_status, text, boolean) is
  'eb-sync-worker: the run''s outcome; ok records last_success_at and drops the PSU details from the state; a session error sets the connection needs_reconsent with an alert (bank-sync.md §8–§9). Service role only.';

-- 2. The owner's writers ---------------------------------------------------------------------------

-- Up to p_limit of a mapped bank account's waiting rows through import_rows(): booked rows oldest
-- first, pending rows last (so no booked row of the same fetch claims them). Called by the
-- writers below, as the signed-in owner.
create function private.apply_unmapped(p_bank_account uuid, p_limit int) returns jsonb
language plpgsql set search_path = '' as $$
declare
  ba record;
  v_ids uuid[];
  v_rows jsonb;
  v_batch uuid;
  v_res jsonb;
  v_remaining int;
begin
  select x.id, x.account_id, a.budget_id into ba
  from public.bank_accounts x join public.accounts a on a.id = x.account_id
  where x.id = p_bank_account;
  if not found then
    raise exception 'bank account % is not linked to an account', p_bank_account using errcode = '22023';
  end if;
  select array_agg(s.id order by s.ord), jsonb_agg(s.payload order by s.ord) into v_ids, v_rows
  from (select br.id, br.payload,
               row_number() over (order by br.bank_status = 'pending', coalesce(br.booking_date, br.transaction_date, br.value_date),
                                           br.fetched_at, br.id) as ord
        from public.bank_rows br
        where br.bank_account_id = p_bank_account and br.held_reason = 'unmapped' and br.transaction_id is null
        order by ord
        limit greatest(coalesce(p_limit, 500), 1)) s;
  if v_ids is null then
    return jsonb_build_object('applied', 0, 'remaining', 0);
  end if;
  insert into public.import_batches (budget_id, account_id, source, created_by)
  values (ba.budget_id, ba.account_id, 'enable_banking', private.actor())
  returning id into v_batch;
  v_res := public.import_rows(v_batch, jsonb_build_object('rows', v_rows), true);
  delete from public.bank_rows where id = any(v_ids);
  select count(*) into v_remaining from public.bank_rows br
  where br.bank_account_id = p_bank_account and br.held_reason = 'unmapped' and br.transaction_id is null;
  return jsonb_build_object('applied', cardinality(v_ids), 'remaining', v_remaining,
                            'new', v_res -> 'new', 'pending', v_res -> 'pending', 'duplicate', v_res -> 'duplicate',
                            'matched', v_res -> 'matched', 'held', v_res -> 'held', 'transfers', v_res -> 'transfers');
end $$;

create function public.map_bank_account(p_bank_account uuid, p_account uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := private.require_user();
  ba record;
  a record;
  v_res jsonb;
begin
  select x.id, x.account_id, x.currency, c.owner_user_id into ba
  from public.bank_accounts x join public.bank_connections c on c.id = x.connection_id
  where x.id = p_bank_account
  for update of x;
  if not found or ba.owner_user_id <> v_user then
    raise exception 'no bank account % in your connections', p_bank_account using errcode = 'P0002';
  end if;
  select * into a from private.member_account(p_account);
  if a.closed then
    raise exception 'account % is closed', a.name using errcode = '22023';
  end if;
  if ba.currency is not null and ba.currency <> a.currency then
    raise exception 'the bank account is in %, account % in %; link it to an account in its currency', ba.currency, a.name, a.currency
      using errcode = '22023';
  end if;
  if ba.account_id is not null and ba.account_id <> p_account then
    raise exception 'this bank account is already linked to another account' using errcode = '22023';
  end if;
  if exists (select 1 from public.bank_accounts y where y.account_id = p_account and y.id <> p_bank_account) then
    raise exception 'another bank account is already linked to %', a.name using errcode = '22023';
  end if;
  update public.bank_accounts set account_id = p_account where id = p_bank_account and account_id is null;
  update public.alerts set resolved_at = pg_catalog.now()
  where user_id = v_user and dedupe_key = 'unmapped:' || p_bank_account and resolved_at is null;
  begin  -- a savepoint: rows that cannot import yet (no rate for a currency, say) leave the link in place
    v_res := private.apply_unmapped(p_bank_account, 500);
  exception when others then
    v_res := jsonb_build_object('applied', 0, 'error', sqlerrm, 'remaining',
      (select count(*) from public.bank_rows br
       where br.bank_account_id = p_bank_account and br.held_reason = 'unmapped' and br.transaction_id is null));
  end;
  return jsonb_build_object('bank_account_id', p_bank_account, 'account_id', p_account) || v_res;
end $$;
comment on function public.map_bank_account(uuid, uuid) is
  'Links one of your bank accounts to an account in a budget you belong to (same currency, not closed, one feed per account) and imports the first 500 of its waiting rows through import_rows(); apply_held_rows() takes the rest. Returns {bank_account_id, account_id, applied, remaining, new, duplicate, matched, held, transfers} or an error with the link kept.';

create function public.apply_held_rows(p_connection uuid, p_limit int default 500) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := private.require_user();
  ba record;
  v_res jsonb;
  v_out jsonb := '[]';
begin
  if not exists (select 1 from public.bank_connections c where c.id = p_connection and c.owner_user_id = v_user) then
    raise exception 'no bank connection % of yours', p_connection using errcode = 'P0002';
  end if;
  for ba in
    select x.id from public.bank_accounts x
    where x.connection_id = p_connection and x.account_id is not null
      and exists (select 1 from public.bank_rows br
                  where br.bank_account_id = x.id and br.held_reason = 'unmapped' and br.transaction_id is null)
    order by x.id
  loop
    begin
      v_res := private.apply_unmapped(ba.id, p_limit);
    exception when others then
      v_res := jsonb_build_object('applied', 0, 'error', sqlerrm);
    end;
    v_out := v_out || jsonb_build_array(jsonb_build_object('bank_account_id', ba.id) || v_res);
  end loop;
  return jsonb_build_object('accounts', v_out, 'remaining',
    (select count(*) from public.bank_rows br join public.bank_accounts x on x.id = br.bank_account_id
     where x.connection_id = p_connection and x.account_id is not null and br.held_reason = 'unmapped'
       and br.transaction_id is null));
end $$;
comment on function public.apply_held_rows(uuid, int) is
  'Imports up to p_limit waiting rows per linked bank account of one of your connections through import_rows() (bank-sync.md §3 step 4); call again while remaining > 0. A failing account reports its error and keeps its rows.';

-- What the mapping screen offers for a new account (bank-sync.md §3 step 4): an opening balance
-- of the bank balance less the fetched booked rows (less every row when the balance is an
-- "available" one, which counts pending rows), dated the earliest fetched row.
create function public.bank_account_summary(p_bank_account uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_user uuid := private.require_user();
  ba record;
  s record;
begin
  select x.id, x.name, x.currency, x.iban_masked, x.account_id, x.balance_amount, x.balance_type, x.balance_date, c.owner_user_id
  into ba
  from public.bank_accounts x join public.bank_connections c on c.id = x.connection_id
  where x.id = p_bank_account;
  if not found or ba.owner_user_id <> v_user then
    raise exception 'no bank account % in your connections', p_bank_account using errcode = 'P0002';
  end if;
  select count(*)::int as n, count(*) filter (where br.bank_status = 'booked')::int as booked,
         coalesce(sum(br.amount) filter (where br.bank_status = 'booked'), 0)::bigint as booked_sum,
         coalesce(sum(br.amount) filter (where br.bank_status = 'pending'), 0)::bigint as pending_sum,
         min(coalesce(br.booking_date, br.transaction_date, br.value_date)) as earliest,
         max(coalesce(br.booking_date, br.transaction_date, br.value_date)) as latest
  into s
  from public.bank_rows br
  where br.bank_account_id = p_bank_account and br.held_reason = 'unmapped' and br.transaction_id is null;
  return jsonb_build_object(
    'bank_account_id', ba.id, 'name', ba.name, 'currency', ba.currency, 'iban_masked', ba.iban_masked,
    'account_id', ba.account_id, 'balance_amount', ba.balance_amount, 'balance_type', ba.balance_type,
    'balance_date', ba.balance_date, 'held_rows', s.n, 'booked_rows', s.booked, 'booked_sum', s.booked_sum,
    'pending_sum', s.pending_sum, 'earliest', s.earliest, 'latest', s.latest,
    'opening_balance', case when ba.balance_amount is not null
                            then ba.balance_amount - s.booked_sum
                                 - case when ba.balance_type like '%AV' then s.pending_sum else 0 end end,
    'opened_on', s.earliest);
end $$;
comment on function public.bank_account_summary(uuid) is
  'One of your bank accounts with its waiting rows: count, date range, sums, and the opening balance and date to offer when creating an account for it (bank-sync.md §3 step 4).';

-- Grants: the eb_* steps for the Edge Functions' service role only, the writers for the app.
revoke all on function private.eb_check_rows(jsonb), private.apply_unmapped(uuid, int) from public;
revoke all on function public.eb_auth_begin(uuid, uuid, text), public.eb_claim_state(text), public.eb_note_error(uuid, text),
  public.eb_store_session(uuid, text, timestamptz, jsonb, jsonb), public.eb_run_resume(uuid, jsonb),
  public.eb_run_checkpoint(uuid, jsonb, boolean), public.eb_store_balance(uuid, uuid, bigint, text, date),
  public.eb_import_rows(uuid, uuid, jsonb, date), public.eb_run_finish(uuid, public.run_status, text, boolean),
  public.map_bank_account(uuid, uuid), public.apply_held_rows(uuid, int), public.bank_account_summary(uuid)
  from public, anon, authenticated;
grant execute on function public.eb_auth_begin(uuid, uuid, text), public.eb_claim_state(text), public.eb_note_error(uuid, text),
  public.eb_store_session(uuid, text, timestamptz, jsonb, jsonb), public.eb_run_resume(uuid, jsonb),
  public.eb_run_checkpoint(uuid, jsonb, boolean), public.eb_store_balance(uuid, uuid, bigint, text, date),
  public.eb_import_rows(uuid, uuid, jsonb, date), public.eb_run_finish(uuid, public.run_status, text, boolean)
  to service_role;
grant execute on function public.map_bank_account(uuid, uuid), public.apply_held_rows(uuid, int),
  public.bank_account_summary(uuid) to authenticated;
