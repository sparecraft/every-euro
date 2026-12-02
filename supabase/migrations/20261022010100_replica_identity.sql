-- Realtime prerequisites (docs/data-model.md §1 decision 10, §6): the tables whose changes
-- refresh the other person's screen log whole old rows, so Realtime can apply the row-level
-- security of each subscriber to updates and deletes and can filter them by budget_id.
-- The publication itself is the next migration (-- pglite: skip); this part is plain DDL that
-- PGlite loads, so the tests can assert it.
alter table public.assignments       replica identity full;
alter table public.transactions      replica identity full;
alter table public.transaction_lines replica identity full;
alter table public.sync_runs         replica identity full;
alter table public.alerts            replica identity full;
