-- Re-consent (docs/bank-sync.md §9 "As built (M3c)"; research.md §2; data-model.md §4). M3c.
-- eb_store_session() of migration 20261022040100 with these changes, everything else as it was
-- (accounts by identification_hash with their mappings kept and new uids, the unmapped alerts,
-- active, older runs superseded, the PSU details in the run's state):
--
-- * A renewal is a callback for a connection that has had a session before: it has a session id
--   or bank accounts (a disconnected connection keeps its accounts). Its run is job
--   'eb-reconsent' instead of 'eb-initial'. Each bank account it already knew and has fetched
--   before (last_booked_date set) fetches from date_from = today − 89 days, with the user's PSU
--   headers like the initial pull; a feed the new session brings for the first time (a new
--   pocket, say), or one that never completed a fetch, gets the full history the bank allows
--   (strategy=longest), as in an initial pull. New feeds raise unmapped_bank_account as before.
-- * The consent_expiring and needs_reconsent alerts of the connection are resolved (the status
--   is active again).
-- * history_gap: when the previous consent ended (valid_until) more than 89 days before today,
--   the bank cannot give the rows in between; the owner gets one alert per connection naming
--   the period (the old valid_until's day to the day before the new window) and pointing at a
--   CSV import. A later renewal with a gap updates its message. It is resolved by the owner
--   (dismissed) or with the connection (disconnect).
-- * p_today (Europe/Dublin; the database's own when null) dates the window, as eb_sync_begin's.

drop function public.eb_store_session(uuid, text, timestamptz, jsonb, jsonb);

create function public.eb_store_session(p_connection uuid, p_session_id text, p_valid_until timestamptz,
                                        p_accounts jsonb, p_psu jsonb default null, p_today date default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_today date := coalesce(p_today, (pg_catalog.now() at time zone 'Europe/Dublin')::date);
  v_from date := v_today - 89;
  c record;
  v_renewal boolean;
  v_lapsed date;
  v_gap jsonb;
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
  select x.id, x.owner_user_id, x.aspsp_name, x.session_id, x.valid_until into c
  from public.bank_connections x where x.id = p_connection for update;
  if not found then
    raise exception 'no bank connection %', p_connection using errcode = 'P0002';
  end if;
  v_renewal := c.session_id is not null
               or exists (select 1 from public.bank_accounts ba where ba.connection_id = p_connection);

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
    returning ba.id, ba.identification_hash, ba.eb_account_uid, ba.account_id, ba.name, ba.last_booked_date,
              ba.xmax = 0 as added
  )
  select jsonb_agg(jsonb_build_object('id', up.id, 'uid', up.eb_account_uid, 'hash', up.identification_hash,
                                      'mapped', up.account_id is not null, 'name', up.name,
                                      'known', not up.added and up.last_booked_date is not null) order by i.n)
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

  -- consent renewed: the consent alerts clear (bank-sync.md §9)
  update public.alerts set resolved_at = pg_catalog.now()
  where user_id = c.owner_user_id and resolved_at is null
    and dedupe_key in ('reconsent:' || p_connection, 'consent_expiring:' || p_connection);

  -- a consent that lapsed more than 89 days ago leaves rows the bank no longer gives
  v_lapsed := (c.valid_until at time zone 'Europe/Dublin')::date;
  if v_renewal and v_lapsed is not null and v_lapsed < v_from then
    v_gap := jsonb_build_object('from', v_lapsed, 'to', v_from - 1);
    insert into public.alerts as a (user_id, kind, message, dedupe_key)
    values (c.owner_user_id, 'history_gap',
            c.aspsp_name || ': the bank no longer gives the rows from ' || to_char(v_lapsed, 'FMDD Mon YYYY') || ' to '
              || to_char(v_from - 1, 'FMDD Mon YYYY')
              || ', because the consent had lapsed for more than 89 days. Import that period from the bank''s CSV export into each linked account.',
            'history_gap:' || p_connection)
    on conflict (user_id, dedupe_key) where resolved_at is null do update set message = excluded.message;
  end if;

  -- one pull at a time per connection: an older run would fetch with a dead session
  update public.sync_runs set status = 'error', error_code = 'superseded', finished_at = pg_catalog.now()
  where connection_id = p_connection and status = 'running';

  v_state := jsonb_build_object(
    'v', 1,
    'psu', case when jsonb_typeof(p_psu) = 'object'
                then jsonb_build_object('ip', left(p_psu ->> 'ip', 64), 'user_agent', left(p_psu ->> 'user_agent', 400)) end,
    'accounts', coalesce((select jsonb_agg(jsonb_build_object('id', x -> 'id', 'uid', x -> 'uid', 'hash', x -> 'hash')
                                           || case when v_renewal and (x ->> 'known')::boolean
                                                   then jsonb_build_object('date_from', to_char(v_from, 'YYYY-MM-DD'))
                                                   else '{}' end)
                          from jsonb_array_elements(v_accounts) x), '[]'));
  insert into public.sync_runs (job, connection_id, triggered_by, state)
  values (case when v_renewal then 'eb-reconsent' else 'eb-initial' end, p_connection, c.owner_user_id, v_state)
  returning id into v_run;
  return jsonb_build_object('run_id', v_run, 'state', v_state,
                            'accounts', coalesce((select jsonb_agg(x - 'known') from jsonb_array_elements(v_accounts) x), '[]'),
                            'renewed', v_renewal, 'history_gap', v_gap);
end $$;
comment on function public.eb_store_session(uuid, text, timestamptz, jsonb, jsonb, date) is
  'eb-callback (bank-sync.md §3 steps 2–3, §9): stores the session, upserts the accounts by identification_hash keeping their mappings, sets the connection active, asks for unmapped accounts to be mapped, and creates the run with the browser''s PSU details: eb-initial for a first connection (full history), eb-reconsent for a renewal (date_from = today − 89 for the feeds it fetched before, full history for new ones), resolving the consent alerts and raising history_gap when the old consent ended more than 89 days ago. Returns {run_id, state, accounts, renewed, history_gap}. Service role only.';

revoke all on function public.eb_store_session(uuid, text, timestamptz, jsonb, jsonb, date) from public, anon, authenticated;
grant execute on function public.eb_store_session(uuid, text, timestamptz, jsonb, jsonb, date) to service_role;
