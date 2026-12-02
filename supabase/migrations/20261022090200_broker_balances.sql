-- Broker balances (docs/bank-sync.md §1, §10; budget-rules.md §9; research.md §7; data-model.md
-- §2 broker_links, §3, §4). M6.
--
-- 1. Linking, by the owner in the app. A link says which off-budget account takes the balance of
--    whose Trading 212 account: secret_prefix names the pair of Edge Function secrets that hold
--    that person's API key and secret (T212_1 → T212_1_KEY, T212_1_SECRET; T212_2 for Bob,
--    SETUP.md "Add-on 4"). A name, never the key. A person inserts a link for themselves only
--    (owner_user_id defaults to the caller) naming T212_1 or T212_2; the account must be an open
--    off-budget account in a budget the owner belongs to, one link per account (trigger
--    broker_link_check, for every role); and a prefix another person's link uses is refused
--    (42501), so nobody's balance lands in a budget through someone else's key (the Trading 212
--    terms allow personal use only, research.md §7). delete_broker_link() removes the owner's
--    link (no app role has a delete grant); the account and its rows stay.
-- 2. The job's steps, for the broker-balances Edge Function (service role only; each sets app.job
--    so the audit log says service:broker-balances):
--      broker_begin(p_today)      a sync_runs row (job broker-balances) and every Trading 212 link
--                                 of an open off-budget account, with its currency and the balance
--                                 of its rows through p_today
--      broker_store_balance(...)  budget-rules.md §9 as set_offbudget_balance() does it, under the
--                                 account's lock: the difference from the balance of the rows
--                                 through p_as_of becomes one balance adjustment with no category
--                                 (payee "Trading 212 Balance", import_source broker_api, cleared,
--                                 approved), only when the value changed; the link's
--                                 last_balance_at is set and last_error_code cleared either way
--      broker_note_error(...)     the link's last_error_code (a code, never a body)
--      broker_finish(...)         the run's outcome
--    set_offbudget_balance() itself needs a signed-in member, which the job is not.

-- 1. Links ---------------------------------------------------------------------------------------------

alter table public.broker_links
  alter column owner_user_id set default private.app_user_id(),
  add constraint broker_links_provider check (provider = 'trading212'),
  add constraint broker_links_secret_prefix check (secret_prefix ~ '^T212_[A-Z0-9]{1,16}$');
create unique index broker_links_account on public.broker_links (account_id);
comment on column public.broker_links.secret_prefix is
  'Names the Edge Function secrets <prefix>_KEY and <prefix>_SECRET holding the owner''s Trading 212 API key and secret: T212_1 (Alice) or T212_2 (Bob). A name, never the key.';

create function private.broker_link_check() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.accounts a join public.budget_members m on m.budget_id = a.budget_id
                 where a.id = new.account_id and m.user_id = new.owner_user_id
                   and not a.on_budget and a.closed_at is null) then
    raise exception 'a broker balance goes to an open off-budget account in a budget its owner belongs to'
      using errcode = '42501';
  end if;
  if private.app_user_id() is not null and exists (
       select 1 from public.broker_links l
       where l.id <> new.id and l.owner_user_id <> new.owner_user_id and l.secret_prefix = new.secret_prefix) then
    raise exception 'the key % belongs to another person''s link; each person links their own Trading 212 account',
      new.secret_prefix using errcode = '42501';
  end if;
  return new;
end $$;
revoke all on function private.broker_link_check() from public;
create trigger broker_link_check before insert or update of account_id, owner_user_id, secret_prefix
  on public.broker_links for each row execute function private.broker_link_check();

create policy broker_links_ins on public.broker_links for insert to authenticated
  with check (owner_user_id = (select private.app_user_id()) and provider = 'trading212'
              and secret_prefix in ('T212_1', 'T212_2'));
grant insert (account_id, owner_user_id, provider, secret_prefix) on public.broker_links to authenticated;

create function public.delete_broker_link(p_link uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := private.require_user();
begin
  delete from public.broker_links l where l.id = p_link and l.owner_user_id = v_user;
  if not found then
    raise exception 'no broker link % of yours', p_link using errcode = 'P0002';
  end if;
  return true;
end $$;
comment on function public.delete_broker_link(uuid) is
  'Remove one of your broker links (Trading 212): the account and its rows stay, the daily balance stops. The app only.';

-- 2. The job's steps -------------------------------------------------------------------------------------

create function public.broker_begin(p_today date) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_run uuid;
  v_links jsonb;
begin
  if p_today is null then
    raise exception 'p_today is required' using errcode = '22004';
  end if;
  perform pg_catalog.set_config('app.job', 'broker-balances', true);
  insert into public.sync_runs (job) values ('broker-balances') returning id into v_run;
  select coalesce(jsonb_agg(jsonb_build_object(
           'link_id', l.id, 'account_id', a.id, 'secret_prefix', l.secret_prefix, 'currency', a.currency,
           'balance', coalesce((select sum(t.amount) from public.transactions t
                                where t.account_id = a.id and t.deleted_at is null and t.date <= p_today), 0))
         order by l.owner_user_id, a.name, l.id), '[]')
  into v_links
  from public.broker_links l join public.accounts a on a.id = l.account_id
  where l.provider = 'trading212' and not a.on_budget and a.closed_at is null;
  return jsonb_build_object('run_id', v_run, 'links', v_links);
end $$;
comment on function public.broker_begin(date) is
  'broker-balances: starts a sync_runs row (job broker-balances) and lists every Trading 212 link of an open off-budget account: link_id, account_id, secret_prefix, currency and the balance of its rows through p_today (cents). Service role only.';

create function private.broker_run(p_run uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.sync_runs r where r.id = p_run and r.job = 'broker-balances' and r.status = 'running') then
    raise exception 'no running broker-balances run %', p_run using errcode = 'P0002';
  end if;
end $$;
revoke all on function private.broker_run(uuid) from public;

create function public.broker_store_balance(p_run uuid, p_link uuid, p_balance bigint, p_as_of date) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  l record;
  v_balance bigint;
  v_diff bigint;
  v_id uuid;
begin
  perform pg_catalog.set_config('app.job', 'broker-balances', true);
  perform private.broker_run(p_run);
  if p_balance is null or p_as_of is null then
    raise exception 'a balance update needs the balance and its date' using errcode = '22004';
  end if;
  select x.id as link_id, a.id as account_id, a.budget_id, a.on_budget, a.closed_at is not null as closed into l
  from public.broker_links x join public.accounts a on a.id = x.account_id
  where x.id = p_link
  for update of a;
  if not found then
    raise exception 'no broker link %', p_link using errcode = 'P0002';
  end if;
  if l.on_budget or l.closed then
    raise exception 'a broker balance goes to an open off-budget account' using errcode = '22023';
  end if;
  select coalesce(sum(t.amount), 0) into v_balance
  from public.transactions t where t.account_id = l.account_id and t.deleted_at is null and t.date <= p_as_of;
  v_diff := p_balance - v_balance;
  if v_diff <> 0 then
    insert into public.transactions (budget_id, account_id, date, payee_id, amount, amount_budget, category_id, kind,
                                     cleared, approved, import_source)
    values (l.budget_id, l.account_id, p_as_of, private.payee_by_name(l.budget_id, 'Trading 212 Balance'), v_diff, null,
            null, 'balance_adjustment', 'cleared', true, 'broker_api')
    returning id into v_id;
  end if;
  update public.broker_links set last_balance_at = pg_catalog.now(), last_error_code = null where id = l.link_id;
  update public.sync_runs set rows_updated = coalesce(rows_updated, 0) + 1,
                              rows_new = coalesce(rows_new, 0) + case when v_diff <> 0 then 1 else 0 end
  where id = p_run;
  return jsonb_build_object('link_id', l.link_id, 'account_id', l.account_id, 'adjustment_id', v_id, 'adjustment', v_diff);
end $$;
comment on function public.broker_store_balance(uuid, uuid, bigint, date) is
  'broker-balances: a broker''s balance for a link''s off-budget account on p_as_of (budget-rules.md §9): when it differs from the balance of the account''s rows through p_as_of, the difference becomes a balance adjustment with no category (payee Trading 212 Balance, import_source broker_api); the link''s last_balance_at is set and last_error_code cleared. Returns {link_id, account_id, adjustment_id, adjustment}. Service role only.';

create function public.broker_note_error(p_run uuid, p_link uuid, p_error_code text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform pg_catalog.set_config('app.job', 'broker-balances', true);
  perform private.broker_run(p_run);
  update public.broker_links set last_error_code = left(coalesce(nullif(p_error_code, ''), 'unexpected'), 64)
  where id = p_link;
end $$;
comment on function public.broker_note_error(uuid, uuid, text) is
  'broker-balances: records an error code (at most 64 characters, never a response body) on the link. Service role only.';

create function public.broker_finish(p_run uuid, p_status public.run_status, p_error_code text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform pg_catalog.set_config('app.job', 'broker-balances', true);
  perform private.broker_run(p_run);
  if p_status is null or p_status = 'running' then
    raise exception 'a run ends ok, partial or error' using errcode = '22023';
  end if;
  update public.sync_runs set status = p_status, finished_at = pg_catalog.now(), error_code = left(p_error_code, 64)
  where id = p_run;
end $$;
comment on function public.broker_finish(uuid, public.run_status, text) is
  'broker-balances: the run''s outcome (ok, partial or error) and its first error code. Service role only.';

revoke all on function public.delete_broker_link(uuid) from public;
grant execute on function public.delete_broker_link(uuid) to authenticated;
revoke all on function public.broker_begin(date), public.broker_store_balance(uuid, uuid, bigint, date),
  public.broker_note_error(uuid, uuid, text), public.broker_finish(uuid, public.run_status, text)
  from public, anon, authenticated;
grant execute on function public.broker_begin(date), public.broker_store_balance(uuid, uuid, bigint, date),
  public.broker_note_error(uuid, uuid, text), public.broker_finish(uuid, public.run_status, text)
  to service_role;
