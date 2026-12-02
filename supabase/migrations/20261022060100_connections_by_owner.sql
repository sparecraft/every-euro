-- Each person adds their own bank connections in the app (docs/bank-sync.md §3 "As built
-- (M3c)"; data-model.md §2 bank_connections, §3; AGENTS.md decision 2; SETUP.md "Add-on 1").
-- M3c. A member's application (their own Enable Banking account, their key stored as
-- EB_PRIVATE_KEY_<slot>_B64) needs no SQL.
--
-- * key_secret_name names one of the Edge Function secrets that hold an application's private
--   key, and nothing else: EB_PRIVATE_KEY_1_B64 (slot 1's application), EB_PRIVATE_KEY_2_B64
--   (slot 2's), or EB_SANDBOX_KEY_B64 (the sandbox application of SETUP.md "Add-on 1", inserted
--   as postgres). eb-jwt.ts reads only EB_*_B64 names as well.
-- * authenticated may insert a connection for themselves only (owner_user_id = the caller, which
--   is also its default), naming one of the two production keys; the status starts 'pending' and the session, nonce
--   and sync columns are not theirs to write. They may update the application id, the key and
--   the bank of their own connection while it is still 'pending' (never connected), e.g. to fix
--   a mistyped application id. Removing one is disconnect_connection() (a later migration).
-- * A key or an application id belongs to one person: a user's insert or update naming a key
--   or an application id that another person's connection uses is refused (trigger
--   bank_connection_key_owner), so Bob's banks never go through Alice's application and
--   the other way round (research.md §1: the linking user must own the accounts). The developer
--   path (postgres) is not checked.

alter table public.bank_connections
  alter column owner_user_id set default private.app_user_id(),
  add constraint bank_connections_key_secret_name
    check (key_secret_name in ('EB_PRIVATE_KEY_1_B64', 'EB_PRIVATE_KEY_2_B64', 'EB_SANDBOX_KEY_B64')),
  add constraint bank_connections_aspsp
    check (char_length(btrim(aspsp_name)) between 1 and 100 and aspsp_country ~ '^[A-Z]{2}$');

create policy bank_connections_ins on public.bank_connections for insert to authenticated
  with check (owner_user_id = (select private.app_user_id())
              and key_secret_name in ('EB_PRIVATE_KEY_1_B64', 'EB_PRIVATE_KEY_2_B64'));
create policy bank_connections_upd on public.bank_connections for update to authenticated
  using (owner_user_id = (select private.app_user_id()) and status = 'pending')
  with check (owner_user_id = (select private.app_user_id()) and status = 'pending'
              and key_secret_name in ('EB_PRIVATE_KEY_1_B64', 'EB_PRIVATE_KEY_2_B64'));
grant insert (owner_user_id, eb_application_id, key_secret_name, aspsp_name, aspsp_country)
  on public.bank_connections to authenticated;
grant update (eb_application_id, key_secret_name, aspsp_name, aspsp_country) on public.bank_connections to authenticated;

-- Security definer: it must see the other person's connections, which row-level security hides.
create function private.bank_connection_key_owner() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if private.app_user_id() is not null and exists (
       select 1 from public.bank_connections c
       where c.id <> new.id and c.owner_user_id <> new.owner_user_id
         and (c.key_secret_name = new.key_secret_name or c.eb_application_id = new.eb_application_id)) then
    raise exception 'that key or application id belongs to another person''s bank connection; each person connects through their own Enable Banking application'
      using errcode = '42501';
  end if;
  return new;
end $$;
revoke all on function private.bank_connection_key_owner() from public;
create trigger bank_connection_key_owner before insert or update of owner_user_id, eb_application_id, key_secret_name
  on public.bank_connections for each row execute function private.bank_connection_key_owner();

comment on column public.bank_connections.key_secret_name is
  'The Edge Function secret holding this application''s private key (base64 PKCS#8): EB_PRIVATE_KEY_1_B64, EB_PRIVATE_KEY_2_B64 or EB_SANDBOX_KEY_B64. A name, never the key.';
