-- A closed account's balance never changes (budget-rules.md §10, §12; docs/data-model.md §2
-- triggers). Until now only add_transaction, update_transaction and delete_transaction looked
-- at closed_at, without a lock: save_transfer, save_split's transfer lines, link_transfer,
-- re-dating a transfer and any write by postgres could still move a closed account's balance,
-- and a write racing close_account could commit after its zero-balance check.
--
-- This trigger refuses, for every role including postgres, an insert into a closed account
-- and any change to amount, amount_budget, account_id, date or deleted_at of a row whose old or
-- new account is closed. It reads the account rows FOR SHARE, in id order: close_account (like
-- every account writer) locks the account FOR UPDATE first, so either the write waits for the
-- close and then sees closed_at, or the close waits for the write and its balance check sees
-- the row. Memos, payees, categories, cleared and approval stay editable on a closed account's
-- rows (its history), and soft-deleted rows are left alone. Split lines need no guard: they
-- divide their parent's amount and never move an account's balance, and a transfer line's
-- partner is a transactions row, guarded here. The writers keep their own earlier checks for
-- friendlier messages.
--
-- Lock order: a row first (the writers lock it, or the UPDATE does), then its account FOR
-- SHARE here. reconcile_account locks the account first and then its rows (next migration);
-- were it to meet an edit of one of those rows in the same instant, Postgres detects the
-- deadlock and cancels one of the two (40P01), which the app reports like any failed save.
--
-- The trigger's name sorts after compute_amount_budget (BEFORE triggers fire in name order),
-- so it compares the amount_budget that will be stored.
create function private.closed_account_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_accounts uuid[] := array[new.account_id];
  v_closed text;
begin
  if tg_op = 'INSERT' then
    if new.deleted_at is not null then
      return new;
    end if;
  else
    if (old.deleted_at is not null and new.deleted_at is not null)
       or (new.amount, new.amount_budget, new.account_id, new.date, new.deleted_at)
          is not distinct from (old.amount, old.amount_budget, old.account_id, old.date, old.deleted_at) then
      return new;
    end if;
    v_accounts := v_accounts || old.account_id;
  end if;
  select min(x.name) filter (where x.closed_at is not null) into v_closed
  from (select a.name, a.closed_at from public.accounts a
        where a.id = any(v_accounts) order by a.id for share) x;
  if v_closed is not null then
    raise exception 'account % is closed; its balance cannot change', v_closed
      using errcode = '23514',
            hint = 'A closed account keeps its history: memos, payees, categories and cleared state can still be edited.';
  end if;
  return new;
end $$;
revoke all on function private.closed_account_guard() from public;

create trigger guard_closed_account before insert or update on public.transactions
  for each row execute function private.closed_account_guard();
