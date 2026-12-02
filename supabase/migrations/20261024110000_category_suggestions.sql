-- Categories from history (docs/bank-sync.md §6 "Categories from history (2026-10-24)";
-- data-model.md §2 tables mcc_categories and category_corrections, budgets.auto_approve_from_history,
-- §4 rows suggest_category and payee_rules). The layer below a person's rules: a row no rule
-- categorised gets the category the budget's own history gives it, with a confidence.
--
-- * budgets.auto_approve_from_history (default true): whether anything but a person's rule may
--   approve a row (the history signals here and the learned default of bank-sync.md §6). Readable
--   by members and their Claude; changed by the database owner until the app has a switch.
-- * mcc_categories: merchant category codes (ISO 18245, public) mapped to a category name; a code
--   finds the budget's category of that name, case, accents and punctuation aside. Reference data,
--   read by everyone signed in, written only by migrations (or the owner as postgres, to fit her
--   category names).
-- * category_corrections: a person changed the category a signal gave a row (one per row, the
--   latest change): the history signal counts the corrected row three times and, after two
--   corrections away from a category for one payee, never makes that category the favourite.
--   Written only by set_category() and update_transaction() (next migrations); members and their
--   Claude read it; audited. A correction follows its row's payee (a rename, a merge).
-- * private.suggest_category(budget, payee, account, amount, date, mcc): the signals in order, the
--   first decisive one wins: refund → amount band → payee history → merchant category code.
-- * private.payee_rules(): migration 20261024100100's decision with that layer between the payee
--   rules and the learned default; new parameters p_account, p_amount, p_date and p_mcc, new out
--   columns confidence, runner_up and suggestions. Without p_account and p_date (older callers)
--   it decides exactly as before. The learned default's median now counts rows without an import
--   batch when no batch is excluded (apply_rules passed null, and "is distinct from null" left out
--   every manual and migrated row, so the learned default never approved there).

-- 1. The switch, the indexes -----------------------------------------------------------------------------

alter table public.budgets add column auto_approve_from_history boolean not null default true;
comment on column public.budgets.auto_approve_from_history is
  'Whether a row may be approved by anything but a person''s payee rule: the history signals and the learned default (bank-sync.md §6 "Categories from history"). Default true; the owner changes it as postgres until the app has a switch.';

-- the history and refund signals read a payee's rows newest first
create index transactions_payee_date on public.transactions (payee_id, date desc) where deleted_at is null;

-- 2. mcc_categories --------------------------------------------------------------------------------------

create table public.mcc_categories (
  mcc           text primary key check (mcc ~ '^[0-9]{4}$'),
  category_name text not null check (btrim(category_name) <> ''),
  note          text
);
comment on table public.mcc_categories is
  'Merchant category codes (ISO 18245, public) and the category name each suggests (bank-sync.md §6 "Categories from history"): a bank row''s code finds the budget''s category of that name, ignoring case, accents and punctuation, at confidence 0.7 when its payee has no history. Reference data; no budget''s own.';
alter table public.mcc_categories enable row level security;
create policy mcc_categories_sel on public.mcc_categories for select to authenticated, claude_reader using (true);
grant select on public.mcc_categories to authenticated, claude_reader;

insert into public.mcc_categories (mcc, category_name, note) values
  ('5411', 'Groceries', 'grocery stores and supermarkets'),
  ('5422', 'Groceries', 'butchers (freezer and locker meat provisioners)'),
  ('5441', 'Groceries', 'sweet, nut and confectionery shops'),
  ('5451', 'Groceries', 'dairy shops'),
  ('5462', 'Groceries', 'bakeries'),
  ('5499', 'Groceries', 'convenience and speciality food shops'),
  ('5811', 'Eating Out', 'caterers'),
  ('5812', 'Eating Out', 'restaurants and cafés'),
  ('5813', 'Eating Out', 'bars, pubs and nightclubs'),
  ('5814', 'Eating Out', 'fast food'),
  ('4111', 'Transport', 'commuter transport and ferries'),
  ('4112', 'Transport', 'passenger railways'),
  ('4121', 'Transport', 'taxis and ride-hailing'),
  ('4131', 'Transport', 'bus lines'),
  ('4784', 'Transport', 'tolls and bridge fees'),
  ('4789', 'Transport', 'other transport services'),
  ('7523', 'Parking', 'car parks and garages'),
  ('5541', 'Fuel', 'service stations'),
  ('5542', 'Fuel', 'automated fuel dispensers'),
  ('5912', 'Health', 'pharmacies'),
  ('8011', 'Health', 'doctors'),
  ('8021', 'Health', 'dentists'),
  ('8062', 'Health', 'hospitals'),
  ('4900', 'Utilities', 'electricity, gas, water and sanitary'),
  ('4812', 'Phone', 'telecoms equipment and phone sales'),
  ('4814', 'Phone', 'telecoms services'),
  ('4816', 'Internet', 'computer network and information services'),
  ('4899', 'Subscriptions', 'cable, satellite and streaming television'),
  ('5815', 'Subscriptions', 'digital goods: books, films, music'),
  ('5817', 'Subscriptions', 'digital goods: apps and games'),
  ('5818', 'Subscriptions', 'digital goods: large digital merchants'),
  ('6300', 'Insurance', 'insurance sales and premiums'),
  ('5200', 'Home', 'home supply warehouse stores'),
  ('5211', 'Home', 'building materials and timber'),
  ('5251', 'Home', 'hardware and DIY'),
  ('5712', 'Home', 'furniture and home furnishings'),
  ('5621', 'Clothing', 'women''s clothing'),
  ('5651', 'Clothing', 'family clothing'),
  ('5691', 'Clothing', 'men''s and women''s clothing'),
  ('5661', 'Clothing', 'shoe shops'),
  ('4511', 'Travel', 'airlines'),
  ('4722', 'Travel', 'travel agencies and tour operators'),
  ('7011', 'Travel', 'hotels and lodging'),
  ('7997', 'Fitness', 'gyms and sports clubs (membership)'),
  ('7941', 'Fitness', 'sports clubs and fields'),
  ('7832', 'Entertainment', 'cinemas'),
  ('7922', 'Entertainment', 'theatre and event tickets');

-- A category name as the MCC map compares it: accents folded, '&' as 'and', anything but letters
-- and digits one space, lower case ("🛒 Eating-out & Takeaway" → "eating out and takeaway").
create function private.category_fold(p_name text) returns text
language sql immutable parallel safe set search_path = '' as $$
  select nullif(btrim(regexp_replace(lower(replace(private.payee_fold(coalesce(p_name, '')), '&', ' and ')),
                                     '[^a-z0-9]+', ' ', 'g')), '') $$;
comment on function private.category_fold(text) is
  'A category name for the MCC map''s comparison (bank-sync.md §6 "Categories from history"): accents folded, & as and, other characters one space, lower case.';

-- 3. category_corrections --------------------------------------------------------------------------------

create table public.category_corrections (
  id             uuid primary key default gen_random_uuid(),
  budget_id      uuid not null references public.budgets,
  transaction_id uuid not null unique,
  payee_id       uuid,
  signal         text not null check (signal in ('refund', 'amount_band', 'history', 'mcc')),
  from_category  uuid not null,
  to_category    uuid,
  created_by     text,
  at             timestamptz not null default now(),
  check (from_category is distinct from to_category),
  foreign key (transaction_id, budget_id) references public.transactions (id, budget_id) on delete cascade,
  foreign key (payee_id, budget_id) references public.payees (id, budget_id) on delete set null (payee_id),
  foreign key (from_category, budget_id) references public.categories (id, budget_id),
  foreign key (to_category, budget_id) references public.categories (id, budget_id)
);
create index category_corrections_payee on public.category_corrections (budget_id, payee_id);
comment on table public.category_corrections is
  'A person changed the category a signal suggested (bank-sync.md §6 "Categories from history"): one row per transaction, the latest change, with the payee (it follows the row''s payee), the signal, the suggested category and the chosen one (null: cleared). The history signal counts a corrected row three times and, after two corrections away from a category for a payee, never makes that category the favourite. Written by set_category() and update_transaction() only; members and their Claude read it.';
alter table public.category_corrections enable row level security;
create policy category_corrections_sel on public.category_corrections for select to authenticated, claude_reader
  using (budget_id in (select private.my_budget_ids()));
grant select on public.category_corrections to authenticated, claude_reader;
create trigger audit after insert or update or delete on public.category_corrections
  for each row execute function private.audit('id');

-- A correction follows its row's payee (set_payee, update_transaction, merge_payees, a rule).
create function private.correction_follows_payee() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.category_corrections set payee_id = new.payee_id
  where transaction_id = new.id and payee_id is distinct from new.payee_id;
  return null;
end $$;
create trigger category_correction_payee after update of payee_id on public.transactions
  for each row when (old.payee_id is distinct from new.payee_id)
  execute function private.correction_follows_payee();

-- 4. suggest_category ------------------------------------------------------------------------------------

-- The signals for one row (p_amount in the account's currency, signed; p_date the row's date), in
-- order, the first decisive one winning:
-- * refund: an inflow from a payee the budget paid the same amount (±1 cent, an account of the same
--   currency) within the previous 60 days takes that purchase's category (approved purchases
--   first, then the latest): confidence 0.95, never approved by itself.
-- * the payee's history: its approved, categorised plain rows dated within 12 months before
--   p_date (or after it), newest 20 at most, each weighing 0.5^(days from p_date / 90), three
--   times when a person corrected the row to its category (category_corrections). A category
--   corrected away from twice for this payee (since it was last chosen in a correction) is never
--   the favourite. Confidence is the favourite's share of the weight, rounded to two places:
--   - amount band, first: among the categories with three rows or more in the same currency, when
--     there are at least two and the amount lies inside exactly one's [min, max] range and that
--     range overlaps no other's, that category, confidence 0.95, reason 'amount_band';
--   - else 'history': ≥ 0.6 assigns the favourite; ≥ 0.9 with at least 3 rows of it also approves,
--     when the amount is within 3× the median of its rows (the same sign; bank-sync.md §6's guard);
--     < 0.6 assigns nothing and returns the top two in suggestions [{category_id, confidence}].
--     Inflow: Ready to Assign is never assigned by history (income stays a rule's or a person's):
--     as the favourite it is only a suggestion.
-- * mcc: only when the payee has no history: mcc_categories names a live category of the budget,
--   not Inflow, at confidence 0.7, never approved by itself.
-- approve is false whenever budgets.auto_approve_from_history is. Off-budget accounts get nothing.
-- p_exclude_batch: rows of that batch are not history (the batch being imported).
create function private.suggest_category(p_budget uuid, p_payee uuid, p_account uuid, p_amount bigint, p_date date,
                                         p_mcc text, p_exclude_batch uuid default null,
                                         out category_id uuid, out confidence numeric, out reason text,
                                         out runner_up uuid, out approve boolean, out suggestions jsonb)
language plpgsql stable security definer set search_path = '' as $$
declare
  a record;
  hs record;
begin
  approve := false;
  select x.currency, x.on_budget, b.auto_approve_from_history as switch into a
  from public.accounts x join public.budgets b on b.id = x.budget_id
  where x.id = p_account and x.budget_id = p_budget;
  if not found or not a.on_budget or p_date is null or coalesce(p_amount, 0) = 0 then
    return;
  end if;

  -- 1. a refund follows the purchase
  if p_payee is not null and p_amount > 0 then
    select t.category_id into category_id
    from public.transactions t
    join public.accounts ta on ta.id = t.account_id
    join public.categories c on c.id = t.category_id
    where t.payee_id = p_payee and t.budget_id = p_budget and t.deleted_at is null and t.kind = 'normal'
      and not t.is_split and t.transfer_id is null and ta.currency = a.currency
      and t.amount between -p_amount - 1 and -p_amount + 1
      and t.date between p_date - 60 and p_date
      and not c.is_inflow and c.deleted_at is null
    order by t.approved desc, t.date desc, t.created_at desc, t.id
    limit 1;
    if category_id is not null then
      confidence := 0.95;
      reason := 'refund';
      return;
    end if;
  end if;

  -- 2. the payee's history: per category its weight, rows, same-currency band and median
  if p_payee is not null then
    with h as (
      select t.category_id, t.amount, t.date, ta.currency = a.currency as same_ccy,
             power(0.5::float8, abs(p_date - t.date) / 90.0)
               * case when exists (select 1 from public.category_corrections k
                                   where k.transaction_id = t.id and k.to_category = t.category_id) then 3 else 1 end as w
      from public.transactions t
      join public.accounts ta on ta.id = t.account_id
      where t.payee_id = p_payee and t.budget_id = p_budget and t.deleted_at is null and t.approved
        and t.category_id is not null and t.kind = 'normal' and not t.is_split
        and t.date > (p_date - interval '12 months')::date
        and (p_exclude_batch is null or t.import_batch_id is distinct from p_exclude_batch)
      order by t.date desc, t.created_at desc, t.id desc
      limit 20
    ), excl as (
      -- corrected away from twice since a correction last chose it
      select k.from_category
      from public.category_corrections k
      where k.budget_id = p_budget and k.payee_id = p_payee
        and k.at > coalesce((select max(k2.at) from public.category_corrections k2
                             where k2.budget_id = p_budget and k2.payee_id = p_payee
                               and k2.to_category = k.from_category), '-infinity'::timestamptz)
      group by k.from_category
      having count(*) >= 2
    ), g as (
      select h.category_id, sum(h.w) as w, count(*)::int as n, (count(*) filter (where h.same_ccy))::int as nc,
             min(h.amount) filter (where h.same_ccy) as lo, max(h.amount) filter (where h.same_ccy) as hi,
             percentile_cont(0.5) within group (order by h.amount) filter (where h.same_ccy) as med,
             max(h.date) as last_date, bool_or(c.is_inflow) as inflow,
             h.category_id in (select e.from_category from excl e) as excluded
      from h join public.categories c on c.id = h.category_id
      where c.deleted_at is null
      group by h.category_id
    ), bands as (
      select g.* from g where g.nc >= 3 and not g.excluded and not g.inflow
    ), band as (
      -- inside exactly one band of three rows or more, which overlaps no other band
      select b.category_id from bands b
      where (select count(*) from bands) >= 2 and p_amount between b.lo and b.hi
        and not exists (select 1 from bands o where o.category_id <> b.category_id and o.lo <= b.hi and b.lo <= o.hi)
        and (select count(*) from bands i where p_amount between i.lo and i.hi) = 1
    ), ranked as (
      select g.*, row_number() over (order by g.w desc, g.last_date desc, g.category_id) as rk
      from g where not g.excluded
    )
    select (select sum(x.w) from g x) as total, (select bd.category_id from band bd) as band,
           r1.category_id as fav, r1.w as fav_w, r1.n as fav_n, r1.med as fav_med, r1.inflow as fav_inflow,
           r2.category_id as second, r2.w as second_w
    into hs
    from (select 1) one
    left join ranked r1 on r1.rk = 1
    left join ranked r2 on r2.rk = 2;

    if hs.total is not null and hs.total > 0 then
      if hs.band is not null then
        category_id := hs.band;
        confidence := 0.95;
        reason := 'amount_band';
        runner_up := case when hs.fav = hs.band then hs.second else hs.fav end;
        approve := a.switch;
        return;
      end if;
      reason := 'history';
      if hs.fav is null then
        return;  -- every category of the payee was corrected away from: nothing to say
      end if;
      confidence := round((hs.fav_w / hs.total)::numeric, 2);
      if confidence >= 0.6 and not hs.fav_inflow then
        category_id := hs.fav;
        runner_up := hs.second;
        approve := a.switch and confidence >= 0.9 and hs.fav_n >= 3
                   and coalesce(hs.fav_med, 0) <> 0 and sign(hs.fav_med) = sign(p_amount)
                   and abs(p_amount) <= 3 * abs(hs.fav_med) and 3 * abs(p_amount) >= abs(hs.fav_med);
      else
        suggestions := jsonb_build_array(jsonb_build_object('category_id', hs.fav, 'confidence', confidence))
                       || case when hs.second is null then '[]'::jsonb
                               else jsonb_build_array(jsonb_build_object(
                                      'category_id', hs.second, 'confidence', round((hs.second_w / hs.total)::numeric, 2))) end;
      end if;
      return;
    end if;
  end if;

  -- 3. the merchant category code, for a payee without history
  if p_mcc ~ '^[0-9]{4}$' then
    select c.id into category_id
    from public.mcc_categories m
    join public.categories c on c.budget_id = p_budget
                            and private.category_fold(c.name) = private.category_fold(m.category_name)
    where m.mcc = p_mcc and c.deleted_at is null and not c.is_inflow
    order by c.hidden, c.sort_order, c.name, c.id
    limit 1;
    if category_id is not null then
      confidence := 0.70;
      reason := 'mcc';
    end if;
  end if;
end $$;
comment on function private.suggest_category(uuid, uuid, uuid, bigint, date, text, uuid) is
  'The category a row''s history suggests, below a person''s rules (bank-sync.md §6 "Categories from history"): refund (0.95), amount band (0.95), payee history (the favourite''s share of recency-weighted rows; ≥ 0.6 assigns, ≥ 0.9 with 3 rows approves within 3× the median; < 0.6 returns the top two as suggestions; never Inflow), else the merchant category code (0.7). approve respects budgets.auto_approve_from_history.';

-- 5. payee_rules with the layer below the rules ------------------------------------------------------------

drop function private.payee_rules(uuid, text, boolean, boolean, bigint, uuid, uuid, uuid, text, text);

-- p_can_categorise: an on-budget row that is not a transfer between on-budget accounts.
-- p_can_approve: an on-budget row. p_current_payee and p_current_category are what the row has now
-- (apply_rules, the backlog); an import passes nulls. Rows of p_exclude_batch count neither as
-- history nor towards the learned default's median. p_source and p_counterparty: where the text
-- came from and the row's counterparty_key. p_account, p_amount (the account's currency), p_date
-- and p_mcc: the row, for the history signals; without the account and date the layer is skipped.
-- The order (bank-sync.md §6): a person's rule (alias) → refund, amount band, history → the learned
-- default (only for a payee with no history in 12 months) → the merchant category code.
create function private.payee_rules(p_budget uuid, p_raw text, p_can_categorise boolean, p_can_approve boolean,
                                    p_amount_budget bigint, p_exclude_batch uuid default null,
                                    p_current_payee uuid default null, p_current_category uuid default null,
                                    p_source text default null, p_counterparty text default null,
                                    p_account uuid default null, p_amount bigint default null, p_date date default null,
                                    p_mcc text default null,
                                    out payee uuid, out category uuid, out approve boolean, out rule text,
                                    out matched_alias uuid, out payee_match text,
                                    out confidence numeric, out runner_up uuid, out suggestions jsonb)
language plpgsql security definer set search_path = '' as $$
declare
  a record;
  d record;
  s record;
  v_reason text;
  v_median numeric;
  v_alias_category boolean := false;
  v_switch boolean;
begin
  approve := false;
  category := case when p_can_categorise then p_current_category end;
  select * into a from private.match_alias(p_budget, p_raw);
  if found then
    matched_alias := a.alias_id;
    payee := a.payee_id;
    if p_can_categorise and a.category_id is not null
       and exists (select 1 from public.categories c where c.id = a.category_id and c.deleted_at is null) then
      category := a.category_id;
      rule := format('rule "%s"', a.pattern);
      v_alias_category := true;
    end if;
    if p_can_approve and a.auto_approve then
      approve := true;
      rule := format('rule "%s"', a.pattern);
    end if;
  elsif p_current_payee is not null then
    payee := p_current_payee;
  else
    select x.payee, x.how into payee, payee_match
    from private.resolve_payee(p_budget, p_raw, p_source, p_counterparty) x;
  end if;

  if not p_can_categorise or v_alias_category then
    return;
  end if;
  select b.auto_approve_from_history into v_switch from public.budgets b where b.id = p_budget;

  -- the history signals
  if p_account is not null and p_date is not null then
    select * into s from private.suggest_category(p_budget, payee, p_account, p_amount, p_date, p_mcc, p_exclude_batch);
    v_reason := s.reason;
    if v_reason in ('refund', 'amount_band', 'history') then
      if category is null then
        category := s.category_id;
        if category is not null then
          rule := s.reason;
          confidence := s.confidence;
          runner_up := s.runner_up;
          approve := approve or (p_can_approve and s.approve);
        else
          suggestions := nullif(s.suggestions, '[]'::jsonb);
        end if;
      elsif category = s.category_id and p_can_approve and s.approve and not approve then
        -- a waiting row whose category its history now backs (apply_rules)
        approve := true;
        rule := s.reason;
        confidence := s.confidence;
        runner_up := s.runner_up;
      end if;
      return;
    end if;
  end if;

  -- no history in the last 12 months: the learned default, never Inflow: Ready to Assign
  if payee is not null and (category is null or rule is null) then
    select x.default_category_id, x.consistent_count into d
    from public.payees x join public.categories c on c.id = x.default_category_id
    where x.id = payee and not c.is_inflow and c.deleted_at is null;
    if found and (category is null or category = d.default_category_id) then
      category := d.default_category_id;
      rule := coalesce(rule, format('learned from %s approval%s', d.consistent_count,
                                    case when d.consistent_count = 1 then '' else 's' end));
      if p_can_approve and not approve and coalesce(v_switch, true) and d.consistent_count >= 3
         and coalesce(p_amount_budget, 0) <> 0 then
        select percentile_cont(0.5) within group (order by t.amount_budget) into v_median
        from public.transactions t
        where t.payee_id = payee and t.budget_id = p_budget and t.deleted_at is null and t.approved
          and not t.is_split and t.transfer_id is null and t.kind = 'normal'
          and (p_exclude_batch is null or t.import_batch_id is distinct from p_exclude_batch);
        approve := coalesce(v_median, 0) <> 0 and sign(v_median) = sign(p_amount_budget)
                   and abs(p_amount_budget) <= 3 * abs(v_median) and 3 * abs(p_amount_budget) >= abs(v_median);
      end if;
      return;
    end if;
  end if;

  -- the merchant category code
  if category is null and v_reason = 'mcc' then
    category := s.category_id;
    rule := 'mcc';
    confidence := s.confidence;
  end if;
end $$;

revoke all on function private.category_fold(text), private.correction_follows_payee(),
  private.suggest_category(uuid, uuid, uuid, bigint, date, text, uuid),
  private.payee_rules(uuid, text, boolean, boolean, bigint, uuid, uuid, uuid, text, text, uuid, bigint, date, text)
  from public;
