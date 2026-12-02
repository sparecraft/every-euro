-- Arithmetic shared by the triggers and the engine: rounding, currency conversion,
-- percentages and month arithmetic. Implements docs/budget-rules.md §1 (rounding), §12
-- (rates and conversion), §13 (months_left, weekday occurrences) and §14 (Example 44), and
-- data-model.md decision 2: integers in, integers out, numeric in between, never float.
-- Internal: no grants; callers are security definer functions owned by postgres.

-- Division rounded half away from zero to a whole number (of cents). round(numeric) rounds
-- half away from zero; round(float8) would round half to even.
create function private.round_div(p_num numeric, p_den numeric) returns bigint
language sql immutable strict set search_path = '' as $$
  select round(p_num / p_den)::bigint $$;

-- Account-currency cents to budget-currency cents at a rate in micro-units of the account
-- currency per 1 EUR: round(amount × 10⁶ / rate), half away from zero (rules §12).
create function private.to_budget(p_amount bigint, p_rate_micro bigint) returns bigint
language sql immutable strict set search_path = '' as $$
  select private.round_div(p_amount::numeric * 1000000, p_rate_micro) $$;

-- The rate a pair of amounts implies, stored on the derived side of a transfer and on
-- overridden rows (rules §12). Null when either amount is zero.
create function private.implied_rate(p_amount bigint, p_amount_budget bigint) returns bigint
language sql immutable strict set search_path = '' as $$
  select case when p_amount = 0 or p_amount_budget = 0 then null
              else private.round_div(abs(p_amount)::numeric * 1000000, abs(p_amount_budget)) end $$;

-- Percentages floored toward −∞ and clamped to [0, 100]; a zero denominator is 100 (rules §1).
create function private.pct(p_num numeric, p_den numeric) returns int
language sql immutable strict set search_path = '' as $$
  select case when p_den = 0 then 100
              else least(100, greatest(0, floor(p_num * 100 / p_den)))::int end $$;

-- Months as integers (year × 12 + month − 1) so that month differences are subtraction.
create function private.month_index(p_month date) returns int
language sql immutable strict set search_path = '' as $$
  select (extract(year from p_month)::int * 12 + extract(month from p_month)::int - 1) $$;

create function private.add_months(p_month date, p_months int) returns date
language sql immutable strict set search_path = '' as $$
  select (p_month + make_interval(months => p_months))::date $$;

-- First day of the date's month, without time zones.
create function private.month_of(p_date date) returns date
language sql immutable strict set search_path = '' as $$
  select p_date - (extract(day from p_date)::int - 1) $$;

-- Occurrences of ISO weekday p_isodow (1 = Monday … 7 = Sunday) in the month (rules §13,
-- spending_weekly): days from the 1st to the first occurrence, then one every seven days.
create function private.weekday_count(p_month date, p_isodow int) returns int
language sql immutable strict set search_path = '' as $$
  select (extract(day from (p_month + interval '1 month' - interval '1 day'))::int - 1
          - ((p_isodow - extract(isodow from p_month)::int + 7) % 7)) / 7 + 1 $$;

-- The rate for a date is the latest published on or before it (rules §12).
create function private.fx_rate_or_null(p_currency text, p_date date) returns bigint
language sql stable strict set search_path = '' as $$
  select r.rate_micro from public.fx_rates r
  where r.currency = p_currency and r.date <= p_date
  order by r.date desc limit 1 $$;

-- As above, and it is an error to have none.
create function private.fx_rate(p_currency text, p_date date) returns bigint
language plpgsql stable set search_path = '' as $$
declare
  v_rate bigint := private.fx_rate_or_null(p_currency, p_date);
begin
  if v_rate is null then
    raise exception 'no % rate on or before %', p_currency, p_date
      using errcode = 'P0002', hint = 'Load ECB rates into fx_rates (the fx-rates job) before writing the row.';
  end if;
  return v_rate;
end $$;

revoke all on function private.round_div(numeric, numeric), private.to_budget(bigint, bigint),
  private.implied_rate(bigint, bigint), private.pct(numeric, numeric), private.month_index(date),
  private.add_months(date, int), private.month_of(date), private.weekday_count(date, int),
  private.fx_rate_or_null(text, date), private.fx_rate(text, date) from public;
