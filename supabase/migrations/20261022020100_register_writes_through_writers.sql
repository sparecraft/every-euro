-- The register is written only through the writers (docs/data-model.md §1 decisions 7, 8 and
-- 10, §3, §4). M1a granted authenticated insert and column-level update on transactions,
-- transaction_lines and transfers, so one PostgREST PATCH could change an amount, a date or a
-- deleted_at with no version check (EE409) and none of the writers' rules: a transfer side's
-- account and amount, a split's amount, closed accounts, categories on transfers. A PATCH on
-- transfers.date re-dated both sides the same way. Every app write already goes through a
-- security definer writer (add_transaction, update_transaction, delete_transaction,
-- save_split, save_transfer, link_transfer, unlink_transfer, set_category, set_payee,
-- set_memo, approve, the account writers), which needs no table grant; selects stay.
--
-- import_rows() (M1c) will be security definer as well, checking the caller's membership of
-- the batch's budget itself (and the service role's app.job for the Edge Functions), so it
-- needs none of these grants either; the stub is switched now so its posture matches the
-- docs (bank-sync.md §1). The insert and update policies go with the grants: with row-level
-- security on and no policy, a grant added back by mistake still writes nothing.
revoke insert, update on public.transactions, public.transaction_lines, public.transfers from authenticated;

drop policy transactions_ins on public.transactions;
drop policy transactions_upd on public.transactions;
drop policy transaction_lines_ins on public.transaction_lines;
drop policy transaction_lines_upd on public.transaction_lines;
drop policy transfers_ins on public.transfers;
drop policy transfers_upd on public.transfers;

alter function public.import_rows(uuid, jsonb, boolean) security definer;
comment on function public.import_rows(uuid, jsonb, boolean) is
  'The import pipeline of bank-sync.md §4 (M1c). Security definer: checks the caller''s membership of the batch''s budget, or the service role''s app.job.';
