-- v_connection_health (data-model.md §3, §5; docs/bank-sync.md §9 "As built (M3c)"). M3c.
-- One row per bank account (feed) with its connection's health: who owns the connection, its
-- status, valid_until and days to expiry, the last successful sync, the feed's last booked date,
-- the account and budget it is linked to, rows waiting and open alerts. The Connections page's
-- cards read it, and Claude's monthly review ("is every feed syncing, which consent ends
-- soon?") through its own role.
--
-- A security definer function with an explicit filter, not a view: its joins cross the
-- owner-only tables (bank_connections, bank_accounts, bank_rows, alerts). A person sees the
-- feeds of their own connections, and a feed of someone else's connection only when it is
-- linked to an account in a budget they belong to (a member sees a joint account's feed from
-- another member's connection when it is linked into a shared budget, and none of that
-- member's personal feeds). The session id
-- and nonce never appear. Claude: select * from v_connection_health() (p_today defaults to
-- today in Dublin).

create function public.v_connection_health(p_today date default null)
returns table (
  bank_account_id uuid, connection_id uuid, owner_user_id uuid, owner_name text, aspsp_name text,
  status public.connection_status, valid_until timestamptz, days_to_expiry int, last_success_at timestamptz,
  last_error_code text, feed_name text, iban_masked text, currency char(3), last_booked_date date,
  balance_amount bigint, balance_type text, balance_date date,
  account_id uuid, account_name text, budget_id uuid, budget_name text, waiting_rows int, open_alerts int)
language sql stable security definer set search_path = '' as $$
  select ba.id, c.id, c.owner_user_id, p.display_name, c.aspsp_name,
         c.status, c.valid_until,
         ((c.valid_until at time zone 'Europe/Dublin')::date
          - coalesce(p_today, (pg_catalog.now() at time zone 'Europe/Dublin')::date))::int,
         c.last_success_at, c.last_error_code, ba.name, ba.iban_masked, ba.currency, ba.last_booked_date,
         ba.balance_amount, ba.balance_type, ba.balance_date,
         a.id, a.name, b.id, b.name,
         (select count(*)::int from public.bank_rows r
          where r.bank_account_id = ba.id and r.held_reason = 'unmapped' and r.transaction_id is null),
         (select count(*)::int from public.alerts al
          where al.resolved_at is null and al.budget_id is null and al.user_id = c.owner_user_id
            and al.dedupe_key in ('consent_expiring:' || c.id, 'reconsent:' || c.id, 'sync_failed:' || c.id,
                                  'history_gap:' || c.id, 'unmapped:' || ba.id))
  from public.bank_accounts ba
  join public.bank_connections c on c.id = ba.connection_id
  join public.profiles p on p.user_id = c.owner_user_id
  left join public.accounts a on a.id = ba.account_id
  left join public.budgets b on b.id = a.budget_id
  where c.owner_user_id = (select private.app_user_id())
     or a.budget_id in (select private.my_budget_ids())
  order by c.created_at, c.id, ba.name nulls last, ba.id $$;
comment on function public.v_connection_health(date) is
  'Per bank feed: owner_name, aspsp_name, status, valid_until, days_to_expiry (Dublin days; negative once ended), last_success_at, last_error_code, feed_name, iban_masked, currency, last_booked_date, the bank balance, the linked account_id/account_name and budget_id/budget_name, waiting_rows (fetched rows not imported yet) and open_alerts (the connection''s and the feed''s). Your own connections'' feeds, and another person''s feed only when it is linked into a budget you belong to. Read only.';

revoke all on function public.v_connection_health(date) from public, anon;
grant execute on function public.v_connection_health(date) to authenticated, claude_reader;
