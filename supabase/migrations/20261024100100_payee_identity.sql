-- Payee identity (docs/bank-sync.md §5 "Payee identity (2026-10-24)"; data-model.md §2 tables
-- payee_keys and payee_merges, §4 rows payee_rules and resolve_payee). A row from the bank or a
-- CSV lands on the payee it means without a rule: by its counterparty's account, by a key the
-- budget already knows, by a similar payee, or on a new payee named by payee_display().
--
-- * pg_trgm, in schema extensions as Supabase keeps extensions (PGlite bundles it; the test
--   harness loads it): extensions.similarity() compares keys.
-- * payees.key: payee_key(name, 'app'), kept by a trigger on insert and on a change of name,
--   filled for every existing payee here. Derived from the name, so the fill is not audited.
-- * transactions.counterparty_key: the 16 hex characters of SHA-256 over the counterparty's
--   account identifier that bank sync sends (supabase/functions/_shared/eb-rows.ts); never the
--   identifier itself. Set by import_rows() (next migration).
-- * payee_keys: what else means a payee in a budget: kind 'counterparty' (a counterparty_key) or
--   'name' (a payee_key the bank wrote that is not the payee's own key), each key once per
--   budget, the first payee that took it kept. Written only by the import, merge_payees() and
--   the migration script's aliases command; members and their Claude read it. The payee rules
--   (payee_aliases, a person's exact, prefix and regex patterns) are unchanged and run first.
-- * payee_merges: two payees that look alike (trigram similarity of their keys ≥ 0.55), one
--   row per pair: 'open' is a review item (v_review's payee_merge, migration 20261024100300),
--   'apart' remembers keep_payees_apart() so the pair is never proposed again. Written only by
--   the import and the payee functions.
-- * private.resolve_payee(budget, raw, source, counterparty): the payee of a row no rule named,
--   in this order: the counterparty's key → a name key → a payee whose own key is the row's →
--   the most similar payee at ≥ 0.8, by its own key or a name key (the row's key learned as a
--   name key) → a new payee named
--   payee_display(raw, source), proposed for a merge when the most similar one scores 0.55 to
--   0.8. A counterparty key it has not seen is learned for the payee found.
-- * private.payee_rules(): migration 20261022030000's decision with that resolver in place of
--   payee_by_name(normalise_payee(raw)); new parameters p_source and p_counterparty, and an out
--   column payee_match saying how the payee was found.

create extension if not exists pg_trgm with schema extensions;

-- 1. Columns -------------------------------------------------------------------------------------------

alter table public.payees add column key text;
comment on column public.payees.key is
  'payee_key(name, ''app''): what bank text is matched on (bank-sync.md §5 "Payee identity"); kept by a trigger, recomputed by rebuild_payee_keys().';
create index payees_budget_key on public.payees (budget_id, key);
-- trigram indexes for the likeness step's % (pg_trgm.similarity_threshold 0.55 in the functions)
create index payees_key_trgm on public.payees using gin (key extensions.gin_trgm_ops);

create function private.payee_set_key() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  new.key := private.payee_key(new.name, 'app');
  return new;
end $$;
create trigger payee_set_key before insert or update of name on public.payees
  for each row execute function private.payee_set_key();

select pg_catalog.set_config('app.skip_audit', 'on', true);
update public.payees set key = private.payee_key(name, 'app');
select pg_catalog.set_config('app.skip_audit', '', true);

alter table public.transactions add column counterparty_key text
  check (counterparty_key ~ '^[0-9a-f]{16}$');
comment on column public.transactions.counterparty_key is
  'The bank''s counterparty as 16 hex characters of SHA-256 over its account identifier (bank-sync.md §5 "Payee identity"); never the identifier.';

-- 2. Tables --------------------------------------------------------------------------------------------

create table public.payee_keys (
  id           uuid primary key default gen_random_uuid(),
  budget_id    uuid not null references public.budgets,
  kind         text not null check (kind in ('counterparty', 'name')),
  key          text not null check (key <> '' and (kind <> 'counterparty' or key ~ '^[0-9a-f]{16}$')),
  payee_id     uuid not null,
  source       text not null check (source ~ '^[a-z_]{1,32}$'),
  created_by   text,
  created_at   timestamptz not null default now(),
  last_seen_at timestamptz,
  unique (budget_id, kind, key),
  foreign key (payee_id, budget_id) references public.payees (id, budget_id)
);
create index payee_keys_payee on public.payee_keys (payee_id);
create index payee_keys_name_trgm on public.payee_keys using gin (key extensions.gin_trgm_ops) where kind = 'name';
comment on table public.payee_keys is
  'Keys that also mean a payee (bank-sync.md §5 "Payee identity"): a counterparty account''s hash or a bank text''s payee_key, once per budget; learned by imports, merges and the YNAB aliases. Read by members and their Claude; written by the import and the payee functions only.';
comment on column public.payee_keys.source is
  'What taught it: bank (a counterparty seen with the payee), import (a new payee''s bank text), match (a similar payee at ≥ 0.8), claim (a row the bank claimed), merge, ynab (migrate-ynab aliases).';

create table public.payee_merges (
  id            uuid primary key default gen_random_uuid(),
  budget_id     uuid not null references public.budgets,
  payee_id      uuid not null,
  into_payee_id uuid not null,
  similarity    numeric(4, 3) not null check (similarity between 0 and 1),
  status        text not null default 'open' check (status in ('open', 'apart')),
  created_by    text,
  created_at    timestamptz not null default now(),
  decided_by    text,
  decided_at    timestamptz,
  check (payee_id <> into_payee_id),
  foreign key (payee_id, budget_id) references public.payees (id, budget_id) on delete cascade,
  foreign key (into_payee_id, budget_id) references public.payees (id, budget_id) on delete cascade
);
create unique index payee_merges_pair on public.payee_merges
  (budget_id, least(payee_id, into_payee_id), greatest(payee_id, into_payee_id));
create index payee_merges_into on public.payee_merges (into_payee_id);
comment on table public.payee_merges is
  'Two payees whose keys look alike (similarity ≥ 0.55), one row per pair (bank-sync.md §5 "Payee identity"): open is a payee_merge review item (payee_id into into_payee_id by default), apart is a person''s keep_payees_apart(). Read by members and their Claude.';

alter table public.payee_keys enable row level security;
alter table public.payee_merges enable row level security;
create policy payee_keys_sel on public.payee_keys for select to authenticated, claude_reader
  using (budget_id in (select private.my_budget_ids()));
create policy payee_merges_sel on public.payee_merges for select to authenticated, claude_reader
  using (budget_id in (select private.my_budget_ids()));
grant select on public.payee_keys, public.payee_merges to authenticated, claude_reader;

create trigger audit after insert or update or delete on public.payee_keys
  for each row execute function private.audit('id');
create trigger audit after insert or update or delete on public.payee_merges
  for each row execute function private.audit('id');

-- 3. Learning and proposing ----------------------------------------------------------------------------

-- The payees the engine itself writes (starting balances and adjustments, budget-rules.md §7–§9,
-- §12): never matched to bank text and never proposed for a merge.
create function private.is_system_payee(p_name text) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(p_name in ('Starting Balance', 'Reconciliation Balance Adjustment', 'Manual Balance Adjustment',
                             'FX Adjustment', 'Trading 212 Balance'), false) $$;
comment on function private.is_system_payee(text) is
  'The payees the engine writes (Starting Balance, the balance adjustments, FX Adjustment, Trading 212 Balance): never matched to bank text or proposed for a merge (bank-sync.md §5 "Payee identity").';

-- A key for a payee, unless the budget already gives it to one (the first payee keeps it).
create function private.learn_payee_key(p_budget uuid, p_kind text, p_key text, p_payee uuid, p_source text)
returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_key is null or p_key = '' or p_payee is null then
    return;
  end if;
  insert into public.payee_keys (budget_id, kind, key, payee_id, source, created_by, last_seen_at)
  values (p_budget, p_kind, p_key, p_payee, p_source, private.actor(), pg_catalog.now())
  on conflict (budget_id, kind, key) do nothing;
end $$;

-- A review item for two payees that look alike, unless the pair already has one (open or apart).
create function private.propose_payee_merge(p_budget uuid, p_payee uuid, p_into uuid, p_similarity real)
returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  v_n int;
begin
  if p_payee is null or p_into is null or p_payee = p_into then
    return false;
  end if;
  insert into public.payee_merges (budget_id, payee_id, into_payee_id, similarity, created_by)
  values (p_budget, p_payee, p_into, round(least(greatest(p_similarity, 0), 1)::numeric, 3), private.actor())
  on conflict do nothing;
  get diagnostics v_n = row_count;
  return v_n > 0;
end $$;

-- 4. The resolver --------------------------------------------------------------------------------------

create function private.resolve_payee(p_budget uuid, p_raw text, p_source text, p_counterparty text,
                                      out payee uuid, out how text)
language plpgsql security definer set search_path = '' set pg_trgm.similarity_threshold = 0.55 as $$
declare
  v_key text := private.payee_key(p_raw, p_source);
  v_cp text := case when p_counterparty ~ '^[0-9a-f]{16}$' then p_counterparty end;
  k record;
  v_best record;
  v_name text;
  v_own text;
begin
  -- 1. the counterparty's account, seen before
  if v_cp is not null then
    select x.id, x.payee_id, x.last_seen_at into k from public.payee_keys x
    where x.budget_id = p_budget and x.kind = 'counterparty' and x.key = v_cp;
    if found then
      payee := k.payee_id;
      how := 'counterparty';
      if k.last_seen_at is null or k.last_seen_at < pg_catalog.now() - interval '1 day' then
        update public.payee_keys set last_seen_at = pg_catalog.now() where id = k.id;
      end if;
      -- its name too, while no payee or name key of the budget has that key
      if v_key is not null
         and not exists (select 1 from public.payees p where p.budget_id = p_budget and p.key = v_key) then
        perform private.learn_payee_key(p_budget, 'name', v_key, payee, 'bank');
      end if;
      return;
    end if;
  end if;
  if v_key is null then
    return;  -- no text and no known counterparty: no payee
  end if;

  -- 2. a name key the budget learned
  select x.id, x.payee_id, x.last_seen_at into k from public.payee_keys x
  where x.budget_id = p_budget and x.kind = 'name' and x.key = v_key;
  if found then
    payee := k.payee_id;
    how := 'name key';
    if k.last_seen_at is null or k.last_seen_at < pg_catalog.now() - interval '1 day' then
      update public.payee_keys set last_seen_at = pg_catalog.now() where id = k.id;
    end if;
  end if;

  -- 3. a payee whose own key it is
  if payee is null then
    select p.id into payee from public.payees p
    where p.budget_id = p_budget and p.key = v_key and not private.is_system_payee(p.name)
    order by p.name, p.id
    limit 1;
    if payee is not null then
      how := 'payee key';
    end if;
  end if;

  -- 4. the most similar payee, by its own key or a name key it learned (% finds the keys that score
  -- 0.55 or more through the trigram indexes; similarity() ranks them)
  if payee is null then
    select c.id, c.s into v_best
    from (select p.id, p.name, extensions.similarity(p.key, v_key) as s
          from public.payees p
          where p.budget_id = p_budget and p.key operator(extensions.%) v_key and not private.is_system_payee(p.name)
          union all
          select p.id, p.name, extensions.similarity(pk.key, v_key)
          from public.payee_keys pk join public.payees p on p.id = pk.payee_id
          where pk.budget_id = p_budget and pk.kind = 'name' and pk.key operator(extensions.%) v_key
            and not private.is_system_payee(p.name)) c
    where c.s >= 0.55
    order by c.s desc, c.name, c.id
    limit 1;
    if found and v_best.s >= 0.8 then
      payee := v_best.id;
      how := format('similar %s', to_char(v_best.s, 'FM0.00'));
      perform private.learn_payee_key(p_budget, 'name', v_key, payee, 'match');
    end if;
  end if;

  -- 5. a new payee, named for people
  if payee is null then
    v_name := coalesce(private.payee_display(p_raw, p_source), btrim(regexp_replace(p_raw, '\s+', ' ', 'g')));
    payee := private.payee_by_name(p_budget, v_name);
    select p.key into v_own from public.payees p where p.id = payee;
    how := 'new';
    if v_own is distinct from v_key then
      perform private.learn_payee_key(p_budget, 'name', v_key, payee, 'import');
    end if;
    if v_best.id is not null then
      perform private.propose_payee_merge(p_budget, payee, v_best.id, v_best.s);
    end if;
  end if;

  if v_cp is not null then
    perform private.learn_payee_key(p_budget, 'counterparty', v_cp, payee, 'bank');
  end if;
end $$;
comment on function private.resolve_payee(uuid, text, text, text) is
  'The payee of an imported row no payee rule named (bank-sync.md §5 "Payee identity"): counterparty key, name key, a payee''s own key, a payee whose own or name key scores ≥ 0.8, else a new payee (payee_display) with a merge proposal when one scores 0.55–0.8. Learns the keys it used.';

-- 5. payee_rules with the resolver ---------------------------------------------------------------------

drop function private.payee_rules(uuid, text, boolean, boolean, bigint, uuid, uuid, uuid);

-- p_can_categorise: an on-budget row that is not a transfer between on-budget accounts.
-- p_can_approve: an on-budget row. p_current_payee and p_current_category are what the row
-- has now (apply_rules); an import passes nulls. Rows of p_exclude_batch do not count towards
-- the payee's median (the batch being imported). p_source and p_counterparty: where the text
-- came from (payee_tokens) and the row's counterparty_key. Returns the payee, the category,
-- whether to approve, why (for the review list), the alias that matched and how the payee was
-- found when no alias did.
create function private.payee_rules(p_budget uuid, p_raw text, p_can_categorise boolean, p_can_approve boolean,
                                    p_amount_budget bigint, p_exclude_batch uuid default null,
                                    p_current_payee uuid default null, p_current_category uuid default null,
                                    p_source text default null, p_counterparty text default null,
                                    out payee uuid, out category uuid, out approve boolean, out rule text,
                                    out matched_alias uuid, out payee_match text)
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
  elsif p_current_payee is not null then
    payee := p_current_payee;
  else
    select x.payee, x.how into payee, payee_match
    from private.resolve_payee(p_budget, p_raw, p_source, p_counterparty) x;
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

revoke all on function private.is_system_payee(text), private.payee_set_key(),
  private.learn_payee_key(uuid, text, text, uuid, text), private.propose_payee_merge(uuid, uuid, uuid, real), private.resolve_payee(uuid, text, text, text),
  private.payee_rules(uuid, text, boolean, boolean, bigint, uuid, uuid, uuid, text, text) from public;
