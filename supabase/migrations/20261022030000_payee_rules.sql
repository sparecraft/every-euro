-- Payee clean-up, auto-categorisation and approval (docs/bank-sync.md §5–§6; data-model.md §4
-- rows normalise_payee, approve, apply_rules). M1c.
--
-- * normalise_payee(raw): the clean name a raw bank payee becomes when no alias matches. Pure
--   (immutable, no table reads), so Claude can try it on any text.
-- * private.match_alias and private.payee_rules: the §5–§6 decision for one row, shared by
--   import_rows() (next migrations) and apply_rules(): alias exact → prefix → regex by
--   priority, else the normalised name (created if new); category from the alias, else the
--   payee's learned default unless that is Inflow: Ready to Assign (income is only ever set by
--   an alias); approval when the alias says so, or after three consistent confirmations for an
--   amount within 3× the payee's median. On-budget rows only; transfers between on-budget
--   accounts get no category (§7 overrides both).
-- * apply_rules(p_budget) re-runs that decision over the budget's unapproved imported rows.
-- * approve() now also learns the payee's default category (§6: the same category again
--   counts one more confirmation, a different one replaces it with a count of one) and
--   clears the row's review flag: approving accepts the row as it is.
--
-- Matching is case-insensitive with whitespace collapsed, for patterns and raw text alike. A
-- regex alias that does not compile (one inserted directly, past add_payee_alias's check)
-- matches nothing instead of failing the import.

-- 1. normalise_payee ---------------------------------------------------------------------------

create function public.normalise_payee(p_raw text) returns text
language plpgsql immutable parallel safe set search_path = '' as $$
declare
  v text := btrim(regexp_replace(coalesce(p_raw, ''), '\s+', ' ', 'g'));
  v_prev text;
  v_words text[];
  v_kept text[] := '{}';
  v_out text[] := '{}';
  v_all_caps boolean;
  v_last text;
  w text;
  i int := 0;
  -- kept in capitals although they have vowels
  c_acronyms constant text[] := array['AIB', 'BOI', 'ESB', 'HSE', 'RTE', 'UCD', 'DCU', 'TCD', 'NUI', 'ATM', 'AA', 'EU',
                                      'UK', 'USA', 'IKEA', 'AXA', 'ASOS', 'UPS'];
  -- title-cased although they have no vowels
  c_words constant text[] := array['LTD', 'ST', 'MR', 'MRS', 'MS', 'DR', 'RD', 'PLC', 'CTR', 'CTRE', 'BRS'];
  -- lower case after the first word
  c_small constant text[] := array['of', 'and', 'the', 'to', 'by', 'for', 'in', 'on', 'at', 'a', 'an', 'de', 'la', 'du'];
begin
  if v = '' then
    return null;
  end if;

  -- what the banks put before the payee: CARD PAYMENT TO, POS (BOI: POS12OCT), VDP-, VDC-,
  -- VDA-, D/D, SEPA (DD, CT), repeatedly
  loop
    v_prev := v;
    v := regexp_replace(v, '^(card payment to|pos([0-9]{1,2}[a-z]{3})?|d/d|sepa( (dd|ct))?)( |$)', '', 'i');
    v := regexp_replace(v, '^(vdp|vdc|vda)-\s*', '', 'i');
    v := btrim(v);
    exit when v = v_prev;
  end loop;

  -- a card fragment at the end: *1234, XX1234, CARD 1234
  v := regexp_replace(v, '\s*(card\s*)?(\*+|x{2,})?\s*[0-9]{4}$', '', 'i');
  -- dates: 2026-10-12, 12/10, 12/10/2026, 12-10-26, 12OCT, 12 OCT 26
  v := regexp_replace(v, '\m[0-9]{4}-[0-9]{2}-[0-9]{2}\M', ' ', 'g');
  v := regexp_replace(v, '\m[0-9]{1,2}[/.-][0-9]{1,2}([/.-][0-9]{2,4})?\M', ' ', 'g');
  v := regexp_replace(v, '\m[0-9]{1,2} ?(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)( ?[0-9]{2,4})?\M', ' ', 'gi');

  -- words: * and # separate them; reference numbers (four or more digits) go
  v := regexp_replace(v, '[*#]', ' ', 'g');
  v_words := regexp_split_to_array(btrim(regexp_replace(v, '\s+', ' ', 'g')), ' ');
  foreach w in array v_words loop
    continue when w = '' or w ~ '^[-.,:;/]+$';
    continue when length(regexp_replace(w, '[^0-9]', '', 'g')) >= 4;
    v_kept := v_kept || w;
  end loop;
  -- at the end: plain numbers (store numbers), country codes and dangling connectors
  while coalesce(array_length(v_kept, 1), 0) > 1 loop
    v_last := v_kept[array_length(v_kept, 1)];
    exit when not (v_last ~ '^[0-9]+$' or lower(v_last) = any(array['ie', 'irl', 'on', 'at', 'ref', 'card', 'to']));
    v_kept := v_kept[1:array_length(v_kept, 1) - 1];
  end loop;
  if coalesce(array_length(v_kept, 1), 0) = 0 then
    return btrim(regexp_replace(p_raw, '\s+', ' ', 'g'));  -- nothing but references and dates: the text as it came
  end if;
  v_kept[array_length(v_kept, 1)] := regexp_replace(v_kept[array_length(v_kept, 1)], '[-.,:;]+$', '');

  -- case: text in capitals becomes title case, except acronyms (no vowels, or listed);
  -- mixed-case text is already written by a person and stays as it is
  v_all_caps := array_to_string(v_kept, ' ') !~ '[a-z]';
  foreach w in array v_kept loop
    i := i + 1;
    continue when w = '';
    if v_all_caps and w ~ '[A-Z]' then
      if w = any(c_acronyms)
         or (w ~ '^[A-Z0-9&]+$' and w !~ '[AEIOUY]' and length(w) <= 5 and not w = any(c_words)) then
        null;
      elsif i > 1 and lower(w) = any(c_small) then
        w := lower(w);
      else
        w := regexp_replace(initcap(w), '''S\M', '''s', 'g');
        if w ~ '\.' then  -- a domain: Amazon.Ie → Amazon.ie
          w := split_part(w, '.', 1) || lower(substr(w, length(split_part(w, '.', 1)) + 1));
        end if;
      end if;
    end if;
    v_out := v_out || w;
  end loop;
  return array_to_string(v_out, ' ');
end $$;
comment on function public.normalise_payee(text) is
  'The clean payee name for a raw bank payee when no alias matches (bank-sync.md §5): whitespace collapsed; bank prefixes (CARD PAYMENT TO, POS, VDP-, VDC-, D/D, SEPA), card fragments, dates and reference numbers dropped; capitals title-cased except acronyms. Pure: try it on any text.';

-- 2. Aliases ------------------------------------------------------------------------------------

create function private.regex_matches(p_text text, p_pattern text) returns boolean
language plpgsql immutable set search_path = '' as $$
begin
  return p_text ~* p_pattern;
exception when invalid_regular_expression then
  return false;
end $$;

create function private.tidy(p_text text) returns text
language sql immutable set search_path = '' as $$
  select lower(btrim(regexp_replace(coalesce(p_text, ''), '\s+', ' ', 'g'))) $$;

-- The first alias of the budget matching a raw bank payee: exact, then prefix, then regex; by
-- priority within a kind (lower first), then the oldest.
create function private.match_alias(p_budget uuid, p_raw text)
returns table (alias_id uuid, payee_id uuid, category_id uuid, auto_approve boolean, pattern text)
language sql stable security definer set search_path = '' as $$
  select a.id, a.payee_id, a.category_id, a.auto_approve, a.pattern
  from public.payee_aliases a
  cross join (select private.tidy(p_raw) as raw) r
  where a.budget_id = p_budget and r.raw <> ''
    and case a.match_kind
          when 'exact' then r.raw = private.tidy(a.pattern)
          when 'prefix' then private.tidy(a.pattern) <> '' and left(r.raw, length(private.tidy(a.pattern))) = private.tidy(a.pattern)
          else private.regex_matches(r.raw, a.pattern)
        end
  order by case a.match_kind when 'exact' then 0 when 'prefix' then 1 else 2 end, a.priority, a.created_at, a.id
  limit 1 $$;

-- 3. The §5–§6 decision for one row -----------------------------------------------------------------

-- p_can_categorise: an on-budget row that is not a transfer between on-budget accounts.
-- p_can_approve: an on-budget row. p_current_payee and p_current_category are what the row
-- has now (apply_rules); an import passes nulls. Rows of p_exclude_batch do not count towards
-- the payee's median (the batch being imported). Returns the payee, the category, whether to
-- approve, why (for the review list) and the alias that matched.
create function private.payee_rules(p_budget uuid, p_raw text, p_can_categorise boolean, p_can_approve boolean,
                                    p_amount_budget bigint, p_exclude_batch uuid default null,
                                    p_current_payee uuid default null, p_current_category uuid default null,
                                    out payee uuid, out category uuid, out approve boolean, out rule text,
                                    out matched_alias uuid)
language plpgsql security definer set search_path = '' as $$
declare
  a record;
  d record;
  v_median numeric;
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
    end if;
    if p_can_approve and a.auto_approve then
      approve := true;
      rule := format('rule "%s"', a.pattern);
    end if;
  else
    payee := coalesce(p_current_payee, private.payee_by_name(p_budget, public.normalise_payee(p_raw)));
  end if;

  if p_can_categorise and payee is not null and (category is null or rule is null) then
    -- the learned default, never Inflow: Ready to Assign
    select x.default_category_id, x.consistent_count into d
    from public.payees x join public.categories c on c.id = x.default_category_id
    where x.id = payee and not c.is_inflow and c.deleted_at is null;
    if found and (category is null or category = d.default_category_id) then
      category := d.default_category_id;
      rule := coalesce(rule, format('learned from %s approval%s', d.consistent_count,
                                    case when d.consistent_count = 1 then '' else 's' end));
      if p_can_approve and not approve and d.consistent_count >= 3 and coalesce(p_amount_budget, 0) <> 0 then
        select percentile_cont(0.5) within group (order by t.amount_budget) into v_median
        from public.transactions t
        where t.payee_id = payee and t.budget_id = p_budget and t.deleted_at is null and t.approved
          and not t.is_split and t.transfer_id is null and t.kind = 'normal'
          and t.import_batch_id is distinct from p_exclude_batch;
        approve := coalesce(v_median, 0) <> 0 and sign(v_median) = sign(p_amount_budget)
                   and abs(p_amount_budget) <= 3 * abs(v_median) and 3 * abs(p_amount_budget) >= abs(v_median);
      end if;
    end if;
  end if;
end $$;

-- 4. apply_rules ---------------------------------------------------------------------------------

-- Re-run §5–§6 over the budget's unapproved imported rows (those with a raw bank payee; split
-- parents and system rows excepted). An alias sets the payee, its category and approval; with
-- no alias the row keeps its payee and category, and an uncategorised row takes the payee's
-- learned default. Returns the number of rows changed.
create or replace function public.apply_rules(p_budget uuid) returns int
language plpgsql security definer set search_path = '' as $$
declare
  t record;
  r record;
  v_count int := 0;
  v_hits uuid[] := '{}';
begin
  perform private.require_user();
  perform private.require_member(p_budget);
  for t in
    select x.id, x.payee_id, x.category_id, x.amount_budget, x.bank_payee_raw, x.transfer_id, a.on_budget
    from public.transactions x join public.accounts a on a.id = x.account_id
    where x.budget_id = p_budget and x.deleted_at is null and not x.approved and not x.is_split
      and x.kind = 'normal' and x.bank_payee_raw is not null
    order by x.date, x.created_at, x.id
    for update of x
  loop
    select * into r from private.payee_rules(
      p_budget, t.bank_payee_raw,
      t.on_budget and not (t.transfer_id is not null
                           and exists (select 1 from private.transfer_partner(t.transfer_id, t.id) p where p.on_budget)),
      t.on_budget, t.amount_budget, null, t.payee_id, t.category_id);
    if r.matched_alias is not null then
      v_hits := v_hits || r.matched_alias;
    end if;
    if (r.payee, r.category, r.approve) is distinct from (t.payee_id, t.category_id, false) then
      update public.transactions x
      set payee_id = r.payee, category_id = r.category, approved = r.approve,
          source_ref = case when r.rule is null then x.source_ref
                            else coalesce(x.source_ref, '{}') || jsonb_build_object('rule', r.rule) end
      where x.id = t.id;
      v_count := v_count + 1;
    end if;
  end loop;
  update public.payee_aliases a set hits = a.hits + h.n
  from (select x as id, count(*)::int as n from unnest(v_hits) x group by x) h
  where a.id = h.id;
  return v_count;
end $$;
comment on function public.apply_rules(uuid) is
  'Re-runs payee clean-up and auto-categorisation (bank-sync.md §5–§6) over the budget''s unapproved imported rows: aliases set payee, category and approval; otherwise an uncategorised row takes the payee''s learned default (never Inflow: Ready to Assign). Returns the rows changed.';

-- 5. approve learns ------------------------------------------------------------------------------

-- Approve rows; all or nothing. Approval changes no number (rules §1). It accepts each row as
-- it is: a person's approval clears its review flag; Claude's clears only transfer_ambiguous
-- (approving says it is not a transfer), so a bank_reverted or bank_amount_changed row stays
-- on the review list until a person has seen it. A newly approved categorised row teaches its payee
-- (bank-sync.md §6): the same category as the payee's default counts one more confirmation, a
-- different one replaces it with a count of one. Inflow: Ready to Assign, transfers, splits
-- and off-budget rows teach nothing. Returns the rows changed.
create or replace function public.approve(p_ids uuid[]) returns int
language plpgsql security definer set search_path = '' as $$
declare
  v_count int;
  v_new uuid[];
  v_claude boolean := session_user::text like 'claude\_%';
  l record;
begin
  perform private.require_user();
  if exists (
    select 1 from unnest(coalesce(p_ids, '{}')) i(id)
    left join public.transactions t on t.id = i.id and t.deleted_at is null
    where t.id is null or t.budget_id not in (select private.my_budget_ids())) then
    raise exception 'every id must be a live transaction in one of your budgets' using errcode = '42501';
  end if;
  v_new := array(select t.id from public.transactions t where t.id = any(p_ids) and not t.approved for update);
  update public.transactions
  set approved = true,
      needs_review = case when v_claude and needs_review <> 'transfer_ambiguous' then needs_review end
  where id = any(p_ids)
    and (not approved or needs_review = 'transfer_ambiguous' or (needs_review is not null and not v_claude));
  get diagnostics v_count = row_count;

  for l in
    select t.payee_id, t.category_id
    from public.transactions t
    join public.accounts a on a.id = t.account_id
    join public.categories c on c.id = t.category_id
    where t.id = any(v_new) and t.payee_id is not null and a.on_budget and not t.is_split
      and t.transfer_id is null and t.kind = 'normal' and not c.is_inflow
    order by t.date, t.created_at, t.id
  loop
    update public.payees p
    set consistent_count = case when p.default_category_id = l.category_id then p.consistent_count + 1 else 1 end,
        default_category_id = l.category_id
    where p.id = l.payee_id;
  end loop;
  return v_count;
end $$;

revoke all on function public.normalise_payee(text), private.regex_matches(text, text), private.tidy(text),
  private.match_alias(uuid, text),
  private.payee_rules(uuid, text, boolean, boolean, bigint, uuid, uuid, uuid) from public;
grant execute on function public.normalise_payee(text) to authenticated, claude_reader;
