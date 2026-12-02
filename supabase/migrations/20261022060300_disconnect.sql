-- Disconnecting a bank connection (docs/bank-sync.md §9 "As built (M3c)"; data-model.md §4).
-- M3c. The owner ends a connection from its card; the bank consent ends with it.
--
-- * The Edge Function eb-disconnect (the owner's token) asks eb_disconnect_begin() for the
--   session, closes it at the bank (DELETE /sessions/{id}; a session the bank already ended
--   counts as closed) and then calls eb_disconnect_finish(). Both check the owner.
-- * disconnect_connection(p_connection) is the owner's own writer for a connection with no bank
--   session (never connected, or one whose session was already forgotten); it refuses one that
--   still has a session (55000), so the app cannot leave a consent open at the bank. The app
--   always goes through eb-disconnect.
-- * Disconnecting: running runs end as error 'disconnected' (the worker's next leased write
--   finds the run gone and stops); the connection becomes 'revoked' with no session or nonce,
--   valid_until = now (the consent ended, so a later "Reconnect" measures a history gap from
--   here); its alerts (consent_expiring:, reconsent:, sync_failed:, history_gap: and its feeds'
--   unmapped:) are resolved. Its bank accounts, their mappings, waiting rows and every imported
--   row stay; "Reconnect" is a re-consent (migration 20261022060200) that keeps the mappings.
-- * A connection that never had a session nor any bank account (a mistyped application id, a
--   bank added by mistake) has nothing to keep and is deleted instead.

create function private.disconnect(p_connection uuid, p_user uuid) returns jsonb
language plpgsql set search_path = '' as $$
declare
  c record;
  v_runs int;
  v_alerts int;
begin
  select x.id, x.owner_user_id, x.session_id, x.valid_until into c
  from public.bank_connections x where x.id = p_connection
  for update;
  if not found or c.owner_user_id is distinct from p_user then
    raise exception 'no bank connection % of yours', p_connection using errcode = 'P0002';
  end if;
  update public.sync_runs set status = 'error', error_code = 'disconnected', finished_at = pg_catalog.now()
  where connection_id = p_connection and status = 'running';
  get diagnostics v_runs = row_count;
  update public.alerts a set resolved_at = pg_catalog.now()
  where a.resolved_at is null and a.user_id = p_user and a.budget_id is null
    and (right(a.dedupe_key, 36) = p_connection::text
         or right(a.dedupe_key, 36) in (select ba.id::text from public.bank_accounts ba where ba.connection_id = p_connection));
  get diagnostics v_alerts = row_count;

  if c.session_id is null and c.valid_until is null
     and not exists (select 1 from public.bank_accounts ba where ba.connection_id = p_connection) then
    delete from public.bank_connections where id = p_connection;
    return jsonb_build_object('connection_id', p_connection, 'status', 'deleted', 'runs_ended', v_runs,
                              'alerts_resolved', v_alerts);
  end if;
  update public.bank_connections
  set status = 'revoked', session_id = null, auth_state = null, auth_state_expires_at = null, last_error_code = null,
      valid_until = least(coalesce(valid_until, pg_catalog.now()), pg_catalog.now())
  where id = p_connection;
  return jsonb_build_object('connection_id', p_connection, 'status', 'revoked', 'runs_ended', v_runs,
                            'alerts_resolved', v_alerts);
end $$;

create function public.disconnect_connection(p_connection uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := private.require_user();
  v_session text;
begin
  select x.session_id into v_session from public.bank_connections x where x.id = p_connection and x.owner_user_id = v_user;
  if not found then
    raise exception 'no bank connection % of yours', p_connection using errcode = 'P0002';
  end if;
  if v_session is not null then
    raise exception 'this connection still has a session at the bank; disconnect it from Bank connections, which closes the session at the bank first'
      using errcode = '55000';
  end if;
  return private.disconnect(p_connection, v_user);
end $$;
comment on function public.disconnect_connection(uuid) is
  'Ends one of your bank connections that has no bank session (bank-sync.md §9 "As built (M3c)"): revoked, with its bank accounts, mappings and history kept and its alerts resolved; deleted when it never had a session or a bank account. A connection with a session is disconnected through the Edge Function eb-disconnect. Returns {connection_id, status (revoked or deleted), runs_ended, alerts_resolved}.';

create function public.eb_disconnect_begin(p_connection uuid, p_user uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  c record;
begin
  select x.id, x.session_id, x.eb_application_id, x.key_secret_name, x.aspsp_name, x.status into c
  from public.bank_connections x where x.id = p_connection and x.owner_user_id = p_user;
  if not found then
    raise exception 'no bank connection % of yours', p_connection using errcode = 'P0002';
  end if;
  return jsonb_build_object('connection_id', c.id, 'session_id', c.session_id, 'eb_application_id', c.eb_application_id,
                            'key_secret_name', c.key_secret_name, 'aspsp_name', c.aspsp_name, 'status', c.status);
end $$;
comment on function public.eb_disconnect_begin(uuid, uuid) is
  'eb-disconnect: for the connection''s owner only, what closing its bank session needs (session_id, null when there is none). Service role only.';

create function public.eb_disconnect_finish(p_connection uuid, p_user uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform pg_catalog.set_config('app.job', 'eb-disconnect', true);
  return private.disconnect(p_connection, p_user);
end $$;
comment on function public.eb_disconnect_finish(uuid, uuid) is
  'eb-disconnect, after the bank session is closed: the connection becomes revoked (or is deleted when it never had a session or a bank account), its runs end and its alerts are resolved; bank accounts, mappings and history stay. Service role only.';

revoke all on function private.disconnect(uuid, uuid) from public;
revoke all on function public.disconnect_connection(uuid), public.eb_disconnect_begin(uuid, uuid),
  public.eb_disconnect_finish(uuid, uuid) from public, anon, authenticated;
grant execute on function public.disconnect_connection(uuid) to authenticated;
grant execute on function public.eb_disconnect_begin(uuid, uuid), public.eb_disconnect_finish(uuid, uuid) to service_role;
