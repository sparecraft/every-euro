---
name: csv-import-help
description: Help with importing a bank statement CSV into Every Euro. Says which adapter reads a file from its header line alone, what the app's dry-run counts mean (new, already here, held, pending, matched, reverted, transfers, possible transfers, approved by rules, skipped lines), how to check an import afterwards, and how to resolve held rows. Use when the person asks which file to export from their bank, why an import shows held or duplicate rows, whether an upload worked, or what to do about held rows.
---

# CSV import help

Read `docs/db-guide.md` §1–§2 first if this session has not, and `app/src/import/README.md`
(the adapters) and `docs/bank-sync.md` §4 (the import procedure) when a question goes deeper.
Placeholders like `:'budget_id'` are replaced with quoted values (db-guide §2.6).

Scope: the person's own budget or a shared one they belong to. Never look for, ask for or guess
another member's private budget. Claude never imports: `import_rows()` is the app's
(AGENTS.md decision 9), and the file never leaves the phone or the browser. Statement files are
real financial data: read **only their first line** (`head -n 1 <file>`), never more, never copy
one into the repo, and never paste rows into the chat.

## Steps

1. **Which adapter.** Read the header line only, then match it as `app/src/import/index.ts` does
   (lower case, punctuation as spaces; checked in this order):

   | Bank | The header has | Notes |
   |---|---|---|
   | Revolut | `Started Date`, `State`, `Amount` (also `Completed Date`, `Description`, `Fee`, `Currency`, `Type`, `Product`) | one file per currency and product: import each into its own account; PENDING rows import as pending, REVERTED ones remove their pending twin, DECLINED and FAILED are skipped; a non-zero `Fee` becomes its own row "Revolut fee" |
   | AIB | `Posted Transactions Date` | Debit and Credit columns, `dd/mm/yyyy`; no pending rows |
   | PTSB | `Date`, `Description`, `Money in…`, `Money out…` | `dd Mon yy`; malformed lines are skipped and listed |
   | Bank of Ireland | `Date`, `Details`, `Debit`, `Credit` | the desktop 365 export only |

   Anything else is refused ("not a statement from Revolut, AIB, Bank of Ireland or PTSB"): a
   bank without an adapter gets one with the `add-csv-bank` skill (a contributor task, from the
   file's header line alone).
   Files over 2 MB are refused: export a shorter date range. Each adapter was built on
   synthetic samples (`tests/fixtures/csv/`); a header that differs from the table is worth
   reporting before the first real import (the add-csv-bank skill).

2. **Where to import.** In the app: the account's register → Import CSV → pick the file. The
   app parses it, runs a dry run and shows the preview; nothing is written until Import.

3. **What the preview means** (`import_rows()` with `p_commit = false`, bank-sync.md §4):
   - **New**: rows that will be inserted; **pending** among them are the bank's not-yet-booked
     rows (they turn booked when a later file or the feed lists them).
   - **Already here**: `duplicate` (the same row from an earlier upload: same account, date,
     amount, bank text and occurrence) plus `matched` (a row typed by hand, migrated from YNAB
     or seen pending, now claimed by the bank's row instead of a second copy).
   - **Held**: rows not imported, listed with the reason: `future_date` (dated after today;
     a later statement imports it) or `before_opening` (before the account's opening date).
   - **Pending rows the bank reverted, to remove**; **transfers to link** (both sides found in
     this budget); **possible transfers to check on the review list** (more than one candidate);
     **approved by your rules**.
   - **Lines of the file not imported**: the adapter skipped them (malformed, declined, failed),
     each with its line number. Rows of amount 0 (card checks) are skipped too, counted as
     `skipped`: no money moved.
   Uploading the same file again changes nothing; an overlapping later file adds only the new
   rows.

4. **After an import**, from the database:

   ```sql
   select b.created_at, a.name as account, b.file_name, b.status, b.row_count, b.rows_new, b.rows_dup, b.rows_held
   from public.import_batches b join public.accounts a on a.id = b.account_id
   where b.budget_id = :'budget_id' and b.source = 'csv'
   order by b.created_at desc
   limit 10;
   ```

   The new rows wait on the review list; the `categorise-new-transactions` skill goes through
   them.

5. **Held rows.** What waits, and why:

   ```sql
   select r.account_name, r.date, r.bank_payee_raw, r.amount, r.detail as reason
   from public.v_review r
   where r.budget_id = :'budget_id' and r.item = 'held_row'
   order by r.date
   limit 50;
   ```

   - `future_date`: nothing to do; upload a statement covering that date once it has passed
     (the held row is stored once and imported then).
   - `before_opening`: the row is older than the account's opening date (for a migrated account,
     the YNAB cutover). A row with a twin already in Every Euro was claimed by it; what is left
     the person answers on the Review page, one row at a time: **Already in the budget** (the
     history has it in another form, or the starting balance counts it; the row is kept aside and
     never comes back) or **Import as new** (YNAB never had it; it lands unapproved at its bank
     date and changes the account's balance from then). The app refuses to import a row older
     than the account's starting balance, which already counts it; for an account opened in the
     app, moving the opening date earlier in the account's settings imports such rows with the
     starting balance re-based. Help them choose: a row whose amount and date match something
     in the register under another payee is already in the budget; an in-and-out pair that
     cancels changes nothing either way. Claude does not answer these.
   - `unmapped` (a bank feed, not a CSV): the bank account is not linked to an account yet:
     Settings → Bank connections → Link.
   - `possible_duplicate` (PTSB feed): answered on the Review page with Same payment or
     Separate payment.
   - any other reason is the error `import_rows()` gave for a bank page: report it as it is.

## What to show the person

The adapter that will read the file (or why none will), what each count of their preview means
for their file in plain words, and for held rows a short table (date, bank text, amount, reason)
with the one thing to do about each reason. Never show rows of the statement itself.
