# CSV import adapters

Bank statements are parsed in the browser (AGENTS.md decision 9, docs/bank-sync.md §4): only
the normalised rows (`types.ts`) go to `import_rows()`, never the file. `index.ts` picks the
adapter by the header line and refuses files over 2 MB.

| File | Bank | Columns (by header name) |
|---|---|---|
| `revolut.ts` | Revolut | Started Date, Completed Date, Description, Amount, Fee, Currency, State (+ Type, Product) |
| `aib.ts` | AIB | Posted Transactions Date, Description1 (or Description), Description2/3, Debit Amount, Credit Amount, Posted Currency |
| `boi.ts` | Bank of Ireland | Date, Details, Debit, Credit |
| `ptsb.ts` | PTSB | Date, Description, Money in, Money out (dd Mon yy; malformed rows skipped and counted) |

`csv.ts` reads one record per line with quoted fields; `fields.ts` parses money into cents and
the banks' date formats. A booked row's identity in the database is its account, date, amount,
`payee_raw` and occurrence (docs/bank-sync.md §4, CSV rows), so changing how an adapter builds
`payee_raw` makes earlier uploads look new: change it only before real use, or not at all. Tests run on the synthetic files in `tests/fixtures/csv/`. Each adapter
must be checked against a fresh anonymised export (the add-csv-bank skill) before real use.
