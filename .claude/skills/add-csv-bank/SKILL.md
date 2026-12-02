---
name: add-csv-bank
description: Add a CSV import adapter for a bank Every Euro does not know yet (for example N26, Monzo, ING, KBC), from the header line of one real export, with an invented fixture and tests. Use when someone says "my bank's CSV is not recognised", "add support for <bank> exports", or the Import screen says it cannot tell which bank a file is from.
---

# Add a CSV bank adapter

CSV import is parsed in the browser by one adapter per bank (`app/src/import/`, AGENTS.md
decision 9). An adapter recognises its bank's header row and turns each line into a
normalised row: date, signed amount in cents, payee text, memo, an optional reference. The rows
then go through the same SQL procedure as bank sync. Read `app/src/import/README.md`,
`app/src/import/types.ts` and one existing adapter (`boi.ts` is the simplest; `revolut.ts`
handles pending and reverted rows) before writing anything.

## Real data: what you may look at

Never ask the person to paste a password, key or token into the chat, and never ask for their
bank file's contents either. A real export holds their transactions and stays outside the
repository.

- Ask the person for the path of one export, then read **only its first line**:
  `head -n 1 <path>`. That header row has no personal data. Do not open, `cat`, `Read` or
  `grep` the rest of the file, and do not copy it into the repository (`*.csv` is gitignored
  outside `tests/fixtures/`).
- For what the columns hold, ask the person in plain words: the date format, whether money out
  is negative or in a separate column, the decimal separator, whether pending rows appear and
  how they are marked, and which column has the shop's name. The bank's help pages are another
  source.

## Steps

1. **Fixture.** Write `tests/fixtures/csv/<bank>.csv` with the real header line and 6–10
   invented rows: made-up shops (`Corner Shop`, `Example Cafe`), round amounts, dates in one
   month of a past year, no real names, IBANs or card numbers. Cover what the format has: money
   in and money out, a transfer, a fee, a pending row if the bank exports them, an amount with
   thousands, a payee with a comma in quotes. `tests/fixtures/README.md` lists what fixtures
   may contain; add a line for the new file.
2. **Adapter.** Write `app/src/import/<bank>.ts` exporting an adapter with the same shape as
   the others: `id`, `name`, `matches(keys)` (true only for this bank's header; compare the
   exact column names so two banks never both match) and `parse(lines)` returning a
   `ParseResult` (`types.ts`): `NormalisedRow`s and `skipped` lines with a reason. `amount` is
   signed integer cents, parsed from the text with no floating point; `date` is `YYYY-MM-DD`;
   `status` is booked, pending or reverted; `payee_raw` is the bank's text as printed (the
   database cleans payees). Add a `warnings` entry for anything the person should know before
   importing.
3. **Register it.** Add the id to `BankId` in `app/src/import/types.ts`, the adapter to
   `ADAPTERS` in `app/src/import/index.ts` (the order matters: a looser header is checked
   last), the bank's name to the "This is not a statement from …" message there, and the bank to
   `const BANKS` in `app/src/import/ImportView.tsx` (the Import screen's own list).
4. **Tests.** In `app/src/import/adapters.test.ts` (copy an existing bank's block): the fixture
   is recognised by this adapter and by no other; every row's date, cents, payee and memo; the
   pending, reverted or fee rows; a file with a changed header is not recognised; a bad amount
   or date is reported as a problem on its line, not thrown.
5. **Docs.** Add the bank to the table in `app/src/import/README.md`, to SETUP.md (the
   sentence after "Core setup" that lists the built-in banks) and to README.md (the "Bank data
   your way" line).
6. **Check.** `npm --prefix app test`, `npm --prefix app run build`, `npm test` (it runs the
   zero-leak check on the new fixture) and `npm run check:sanitised`.
7. **Ship it to their instance.** Commit as one change ("Add a CSV adapter for <Bank>"), then,
   after the person's yes, `npm run deploy -- --yes` (SETUP.md "Core setup" step 9). The
   adapter runs in the browser, so the new app version is what makes it available.
8. **Their first import.** The person reloads the app, imports their real file (Import) and
   checks the preview before confirming; nothing is written until they do. If the person wants to share it, it is a
good first contribution upstream (CONTRIBUTING.md); the fixture is invented, so it is safe to
publish.
