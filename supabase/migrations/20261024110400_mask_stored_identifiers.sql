-- Account identifiers masked in what is already stored (docs/bank-sync.md §5 "Payee identity
-- (2026-10-24)": the raw payload keeps both sides' accounts masked). Since that round,
-- supabase/functions/_shared/eb-rows.ts masks each bank row before it leaves the Edge Function
-- (maskAccounts: an IBAN as its first and last four characters, IE00…0098; another identification
-- as … and its last four; nothing else of the account object). Rows stored before it still hold
-- the identifiers; this applies the same masking to:
--   * transactions.source_ref.raw,
--   * bank_rows.payload.raw (rows held for a mapping, a date or a review),
--   * the pending rows in sync_runs.state of runs that are not running (a running run's state is
--     compared exactly when a worker takes it over, so it is left alone; its rows are masked when
--     they are imported),
--   * the copies of transactions' source_ref in audit_log (old and new).
-- Idempotent: an identifier already masked stays as it is, and only rows that change are written,
-- so a second run writes nothing. The audit trigger is off for it (an audit row would keep the
-- identifiers this removes). Re-runnable as a whole (create or replace).

create or replace function private.mask_account_identification(p jsonb) returns jsonb
language plpgsql immutable set search_path = '' as $$
declare
  v_out jsonb := '{}';
  v text;
begin
  if jsonb_typeof(p) is distinct from 'object' then
    return p;
  end if;
  if p ? 'iban' then
    v := case when jsonb_typeof(p -> 'iban') = 'string' then upper(regexp_replace(p ->> 'iban', '\s+', '', 'g')) end;
    v_out := v_out || jsonb_build_object('iban', case when v ~ '^.{4}….{4}$' then v
                                                      when length(v) >= 8 then left(v, 4) || '…' || right(v, 4) end);
  end if;
  if jsonb_typeof(p -> 'other') = 'object' then
    v := case when jsonb_typeof(p #> '{other,identification}') = 'string'
              then regexp_replace(p #>> '{other,identification}', '\s+', '', 'g') end;
    v_out := v_out || jsonb_build_object('other', jsonb_strip_nulls(jsonb_build_object(
      'identification', case when v ~ '^….{4}$' then v when length(v) >= 8 then '…' || right(v, 4) end,
      'scheme_name', case when jsonb_typeof(p #> '{other,scheme_name}') = 'string' then p #> '{other,scheme_name}' end)));
  end if;
  return v_out;
end $$;
comment on function private.mask_account_identification(jsonb) is
  'An account identification object as eb-rows.ts maskAccounts() keeps it: iban as its first four, … and its last four; other.identification as … and its last four; other.scheme_name; nothing else. Already masked values stay (bank-sync.md §5 "Payee identity").';

create or replace function private.mask_bank_raw(p_raw jsonb) returns jsonb
language sql immutable set search_path = '' as $$
  select case when coalesce(jsonb_typeof(p_raw), '') <> 'object' then p_raw
              else p_raw
                   || case when jsonb_typeof(p_raw -> 'creditor_account') = 'object'
                           then jsonb_build_object('creditor_account',
                                                   private.mask_account_identification(p_raw -> 'creditor_account'))
                           else '{}'::jsonb end
                   || case when jsonb_typeof(p_raw -> 'debtor_account') = 'object'
                           then jsonb_build_object('debtor_account',
                                                   private.mask_account_identification(p_raw -> 'debtor_account'))
                           else '{}'::jsonb end
         end $$;
comment on function private.mask_bank_raw(jsonb) is
  'An Enable Banking transaction with both sides'' accounts masked (creditor_account, debtor_account), as source_ref.raw keeps it (bank-sync.md §5 "Payee identity").';

create or replace function private.mask_run_state(p_state jsonb) returns jsonb
language sql immutable set search_path = '' as $$
  select case when coalesce(jsonb_typeof(p_state -> 'accounts'), '') <> 'array' then p_state
              else jsonb_set(p_state, '{accounts}', (
                select coalesce(jsonb_agg(
                         case when jsonb_typeof(ac.a -> 'pending') = 'array'
                              then jsonb_set(ac.a, '{pending}', (
                                select coalesce(jsonb_agg(case when jsonb_typeof(pr.r -> 'raw') = 'object'
                                                               then jsonb_set(pr.r, '{raw}', private.mask_bank_raw(pr.r -> 'raw'))
                                                               else pr.r end order by pr.i), '[]'::jsonb)
                                from jsonb_array_elements(ac.a -> 'pending') with ordinality pr(r, i)))
                              else ac.a end order by ac.j), '[]'::jsonb)
                from jsonb_array_elements(p_state -> 'accounts') with ordinality ac(a, j)))
         end $$;
comment on function private.mask_run_state(jsonb) is
  'A bank pull''s checkpointed state with the raw rows of its waiting pending rows masked (bank-sync.md §5 "Payee identity").';

revoke all on function private.mask_account_identification(jsonb), private.mask_bank_raw(jsonb),
  private.mask_run_state(jsonb) from public;

select pg_catalog.set_config('app.skip_audit', 'on', true);

update public.transactions t
set source_ref = jsonb_set(t.source_ref, '{raw}', private.mask_bank_raw(t.source_ref -> 'raw'))
where jsonb_typeof(t.source_ref -> 'raw') = 'object'
  and private.mask_bank_raw(t.source_ref -> 'raw') is distinct from t.source_ref -> 'raw';

update public.bank_rows br
set payload = jsonb_set(br.payload, '{raw}', private.mask_bank_raw(br.payload -> 'raw'))
where jsonb_typeof(br.payload -> 'raw') = 'object'
  and private.mask_bank_raw(br.payload -> 'raw') is distinct from br.payload -> 'raw';

update public.sync_runs r
set state = private.mask_run_state(r.state)
where r.status <> 'running' and r.state is not null
  and private.mask_run_state(r.state) is distinct from r.state;

update public.audit_log a
set old = case when jsonb_typeof(a.old #> '{source_ref,raw}') = 'object'
               then jsonb_set(a.old, '{source_ref,raw}', private.mask_bank_raw(a.old #> '{source_ref,raw}')) else a.old end,
    new = case when jsonb_typeof(a.new #> '{source_ref,raw}') = 'object'
               then jsonb_set(a.new, '{source_ref,raw}', private.mask_bank_raw(a.new #> '{source_ref,raw}')) else a.new end
where a.table_name = 'transactions'
  and (   (jsonb_typeof(a.old #> '{source_ref,raw}') = 'object'
           and private.mask_bank_raw(a.old #> '{source_ref,raw}') is distinct from a.old #> '{source_ref,raw}')
       or (jsonb_typeof(a.new #> '{source_ref,raw}') = 'object'
           and private.mask_bank_raw(a.new #> '{source_ref,raw}') is distinct from a.new #> '{source_ref,raw}'));

select pg_catalog.set_config('app.skip_audit', '', true);
