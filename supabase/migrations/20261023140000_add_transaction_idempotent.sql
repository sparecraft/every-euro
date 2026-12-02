-- Offline adds (2026-10-23; data-model.md §4, add_transaction and save_transfer "p_client_id"):
-- a row or a transfer entered on the phone without a connection is kept on the phone and sent
-- when the connection is back, and a send whose answer was lost (the request reached the
-- server, the reply never reached the phone) is sent again. Both must leave one row, so the app
-- names the new row itself: p_client_id, a uuid it generated when the form opened, becomes the
-- transaction's id (add_transaction) or the transfer's id (save_transfer with p_transfer null).
--
-- * With p_client_id, a call whose id already names a row of one of the caller's budgets is the
--   retry of an add that went through: it returns that id and changes nothing (whatever was
--   done to the row since, a soft delete included, stays). The check comes before the
--   validation, so a retry still answers after the account was closed in between. An id that
--   names a row of another budget is refused (23505) without saying more. Two calls with the
--   same id at the same moment (two tabs sending one queue) serialise on an advisory lock
--   (class 4204), so the second sees the first's row.
-- * Without it (null, the default) both behave exactly as before, so the app works the same
--   against this migration and without it; the app finds out whether the parameter exists
--   (PostgREST answers PGRST202 for an unknown one) and keeps nothing on the phone until it does.
--
-- Signatures change (a trailing parameter with a default), so the functions are dropped and
-- created again with their grants (authenticated only, never Claude: data-model.md §4) and
-- their comments (claude_access).

-- add_transaction -------------------------------------------------------------------------------

drop function public.add_transaction(uuid, date, bigint, text, uuid, text, public.cleared_state, boolean, bigint);

-- Add a plain row entered by hand. p_amount is signed (outflows negative) in the account's
-- currency; p_category null is Uncategorised (on-budget) and must be null off-budget;
-- p_amount_budget overrides the budget-currency amount, foreign-currency accounts only;
-- p_client_id, when given, is the new row's id (above). Transfers and splits have their own
-- writers (save_transfer, save_split). Returns the id.
create function public.add_transaction(p_account uuid, p_date date, p_amount bigint, p_payee text default null,
                                       p_category uuid default null, p_memo text default null,
                                       p_cleared public.cleared_state default 'uncleared', p_approved boolean default true,
                                       p_amount_budget bigint default null, p_client_id uuid default null)
returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  a record;
  v_id uuid;
  v_budget uuid;
begin
  perform private.require_user();
  if p_client_id is not null then
    perform pg_catalog.pg_advisory_xact_lock(4204, pg_catalog.hashtext(p_client_id::text));
    select x.budget_id into v_budget from public.transactions x where x.id = p_client_id;
    if found then
      if v_budget in (select private.my_budget_ids()) then
        return p_client_id;
      end if;
      raise exception 'that id is taken' using errcode = '23505';
    end if;
  end if;
  if p_date is null or p_amount is null then
    raise exception 'a transaction needs a date and an amount' using errcode = '22004';
  end if;
  select * into a from private.member_account(p_account);
  perform private.require_member(a.budget_id);
  if a.closed then
    raise exception 'account % is closed', a.name using errcode = '22023';
  end if;
  if p_category is not null and not a.on_budget then
    raise exception 'rows in off-budget accounts have no category' using errcode = '22023';
  end if;
  perform private.require_category(a.budget_id, p_category);
  insert into public.transactions (id, budget_id, account_id, date, payee_id, amount, amount_budget, amount_budget_overridden,
                                   category_id, memo, cleared, approved, import_source)
  values (coalesce(p_client_id, pg_catalog.gen_random_uuid()), a.budget_id, a.id, p_date,
          private.payee_by_name(a.budget_id, p_payee), p_amount, p_amount_budget, p_amount_budget is not null, p_category,
          nullif(btrim(p_memo), ''), coalesce(p_cleared, 'uncleared'), coalesce(p_approved, true), 'manual')
  returning id into v_id;
  return v_id;
end $$;

revoke all on function public.add_transaction(uuid, date, bigint, text, uuid, text, public.cleared_state, boolean, bigint, uuid)
  from public;
grant execute on function public.add_transaction(uuid, date, bigint, text, uuid, text, public.cleared_state, boolean, bigint, uuid)
  to authenticated;
comment on function public.add_transaction(uuid, date, bigint, text, uuid, text, public.cleared_state, boolean, bigint, uuid) is
  'A plain row entered by hand: signed amount in the account currency, payee by name, category (none off-budget), memo, cleared, approved, optional budget-currency override for a foreign account; p_client_id (optional) is the new row''s id, and a call whose id is already a row of your budgets returns it unchanged (an offline add sent again). Returns the id. The app only.';

-- save_transfer ---------------------------------------------------------------------------------

drop function public.save_transfer(uuid, uuid, date, uuid, uuid, bigint, bigint, uuid, text, bigint);

-- Create (p_transfer null) or edit a transfer in one request: p_amount leaves p_from_account
-- (positive, its currency), p_to_amount arrives in p_to_account (required when the currencies
-- differ; when they match it defaults to p_amount and must equal it). p_category goes on the
-- on-budget side when the other side is off-budget and must be null otherwise. p_amount_budget
-- overrides the budget-currency amount of both sides, when neither is in the budget currency.
-- p_client_id, when creating, is the new transfer's id (above); an edit ignores it. Returns the
-- transfer id.
create function public.save_transfer(p_budget uuid, p_transfer uuid, p_date date,
                                     p_from_account uuid, p_to_account uuid, p_amount bigint,
                                     p_to_amount bigint default null, p_category uuid default null,
                                     p_memo text default null, p_amount_budget bigint default null,
                                     p_client_id uuid default null)
returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  f record;
  t record;
  v_to_amount bigint;
  v_transfer uuid := p_transfer;
  v_sides int;
  v_budget_currency text;
  v_existing uuid;
begin
  perform private.require_user();
  perform private.require_member(p_budget);
  if v_transfer is null and p_client_id is not null then
    perform pg_catalog.pg_advisory_xact_lock(4204, pg_catalog.hashtext(p_client_id::text));
    select x.budget_id into v_existing from public.transfers x where x.id = p_client_id;
    if found then
      if v_existing = p_budget then
        return p_client_id;
      end if;
      raise exception 'that id is taken' using errcode = '23505';
    end if;
  end if;
  select b.currency into v_budget_currency from public.budgets b where b.id = p_budget;
  if p_date is null or p_amount is null or p_amount <= 0 or p_to_amount <= 0 then
    raise exception 'a transfer needs a date and positive amounts' using errcode = '22023';
  end if;
  if p_amount_budget is not null and p_amount_budget <= 0 then
    raise exception 'p_amount_budget must be positive' using errcode = '22023';
  end if;
  select a.id, a.on_budget, a.currency into f from public.accounts a where a.id = p_from_account and a.budget_id = p_budget;
  if not found then
    raise exception 'account % is not in this budget', p_from_account using errcode = '23503';
  end if;
  select a.id, a.on_budget, a.currency into t from public.accounts a where a.id = p_to_account and a.budget_id = p_budget;
  if not found then
    raise exception 'account % is not in this budget', p_to_account using errcode = '23503';
  end if;
  if f.id = t.id then
    raise exception 'a transfer never joins an account to itself' using errcode = '22023';
  end if;
  if f.currency <> t.currency and p_to_amount is null then
    raise exception 'say what arrives in the % account (p_to_amount)', t.currency using errcode = '22023';
  end if;
  v_to_amount := coalesce(p_to_amount, p_amount);
  if f.currency = t.currency and v_to_amount <> p_amount then
    raise exception 'same-currency sides move the same amount' using errcode = '22023';
  end if;
  if p_amount_budget is not null and (f.currency = v_budget_currency or t.currency = v_budget_currency) then
    raise exception 'a side in the budget currency fixes the amount; override only when neither side is in %', v_budget_currency
      using errcode = '22023';
  end if;
  if p_category is not null and f.on_budget = t.on_budget then
    raise exception 'only a transfer between an on-budget and an off-budget account has a category' using errcode = '22023';
  end if;
  perform private.require_category(p_budget, p_category);

  if v_transfer is null then
    insert into public.transfers (id, budget_id, date)
    values (coalesce(p_client_id, pg_catalog.gen_random_uuid()), p_budget, p_date) returning id into v_transfer;
    insert into public.transactions (budget_id, account_id, date, amount, amount_budget, amount_budget_overridden,
                                     category_id, transfer_id, memo, cleared, approved, import_source)
    values (p_budget, f.id, p_date, -p_amount, -p_amount_budget, p_amount_budget is not null,
            case when f.on_budget then p_category end, v_transfer, p_memo, 'uncleared', true, 'manual'),
           (p_budget, t.id, p_date, v_to_amount, p_amount_budget, false,
            case when t.on_budget then p_category end, v_transfer, p_memo, 'uncleared', true, 'manual');
    return v_transfer;
  end if;

  perform 1 from public.transfers x where x.id = v_transfer and x.budget_id = p_budget for update;
  if not found then
    raise exception 'no transfer % in this budget', v_transfer using errcode = 'P0002';
  end if;
  if exists (select 1 from public.transaction_lines l where l.transfer_id = v_transfer) then
    raise exception 'this transfer is a split line; edit it with save_split' using errcode = '22023';
  end if;
  select count(*) into v_sides from public.transactions x where x.transfer_id = v_transfer and x.deleted_at is null;
  if v_sides <> 2 then
    raise exception 'transfer % has % live sides', v_transfer, v_sides using errcode = '22023';
  end if;
  update public.transfers set date = p_date where id = v_transfer;  -- re-dates both sides (on update cascade)
  update public.transactions x
  set account_id = case when x.amount < 0 then f.id else t.id end,
      amount = case when x.amount < 0 then -p_amount else v_to_amount end,
      amount_budget = case when x.amount < 0 then coalesce(-p_amount_budget, x.amount_budget) else x.amount_budget end,
      amount_budget_overridden = x.amount < 0 and p_amount_budget is not null,
      category_id = case when x.amount < 0 then case when f.on_budget then p_category end
                         else case when t.on_budget then p_category end end,
      memo = p_memo
  where x.transfer_id = v_transfer and x.deleted_at is null;
  return v_transfer;
end $$;

revoke all on function public.save_transfer(uuid, uuid, date, uuid, uuid, bigint, bigint, uuid, text, bigint, uuid) from public;
grant execute on function public.save_transfer(uuid, uuid, date, uuid, uuid, bigint, bigint, uuid, text, bigint, uuid)
  to authenticated;
comment on function public.save_transfer(uuid, uuid, date, uuid, uuid, bigint, bigint, uuid, text, bigint, uuid) is
  'Create (p_transfer null) or edit a transfer in one request (budget-rules.md §5, §12): p_amount leaves p_from_account, p_to_amount arrives in p_to_account (required across currencies), p_category on the on-budget side of an off-budget transfer only; creating, p_client_id (optional) is the new transfer''s id, and a call whose id is already a transfer of the budget returns it unchanged (an offline add sent again). Returns the transfer id. The app only.';
