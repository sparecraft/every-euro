-- Scheduled transactions (docs/data-model.md §2 scheduled_transactions, §4 "Scheduled
-- transactions"; bank-sync.md §4 step 3): a row that a schedule entered carries
-- import_source 'scheduled', so the register, the audit log and Claude can tell it from a row
-- typed by hand, and bank sync claims it like a manual one (migration 20261023120100).
--
-- On its own in this file: a value added to an enum cannot be used in the transaction that adds
-- it, and each migration file runs in one.
alter type public.import_source add value if not exists 'scheduled';
