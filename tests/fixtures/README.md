# Fixtures

Synthetic only: per-bank CSV samples (headers plus invented rows), a synthetic YNAB export, Mock ASPSP recordings. Never real exports.

## ynab/

`synthetic-plan.json` is what `scripts/migrate-ynab fetch` writes (format
`every-euro.ynab-export.v1`): `plan` is shaped exactly like the API's PlanDetail (accounts,
payees, category_groups, categories, months with per-category budgeted, activity, balance and
goal fields, transactions, subtransactions; amounts in milliunits), `delta` holds what the delta
request adds (one deleted group and category, "Old Stuff" / "Old Gym", with no history), and
`today` is 2027-02-28. Every YNAB-side number was derived by hand from `docs/budget-rules.md`,
never from our engine, so a clean parity report means the engine reproduces the rules.

It is Fixture A (§2) plus, from the examples: the transfer Current → Savings 500.00 (Ex 14), the
split Dunnes −60.00 (Ex 19), the split with a transfer line to Cash (Ex 20), Investing 200.00 and
the transfer to the off-budget Brokerage (Ex 15) with a Brokerage starting balance (Ex 22), the
Mortgage loan and its Housing payment (Ex 17), the Unknown Merchant row in YNAB's
"Uncategorized" (Ex 12), the Coffee row and the reconciliation adjustment −4.00 (Ex 23), Fun
hidden (Ex 25), and three targets: Groceries monthly set-aside (Ex 34), Car Insurance yearly
refill with its 2026 assignments (Ex 37) and Vacation balance with Jan 1,200.00 (Ex 41). Two
additions of its own: a Savings starting balance +3,000.00 on 2026-06-01, so the months before
January show later assignments consuming the leftover (§2 F), and a Food Delivery goal every 2
months, which goes to the fix-up list. The Mortgage's YNAB balance is −149,350.00, 150.00 of
interest below its transactions, so the load adds one balance adjustment (§16 check 6). Old
Savings is closed at zero. One deleted transaction is in the file and must be skipped.
Eight rows carry the bank's payee text as YNAB keeps it (`import_payee_name_original` and
`import_payee_name`, invented) for `migrate-ynab aliases`: five teach a name key (the landlord's
transfer text, SuperValu, the payroll, Dunnes, the unknown merchant), one key names two payees
(the coffee shop's and the restaurant's text clean to the same key) and is left out, and the rest
are already the payee's own key.

The month numbers that follow (euros; §2 and §3 by hand):

| Month | Income | Assigned | Overspent | L = to_be_budgeted | A | RTA |
|---|---|---|---|---|---|---|
| 2026-06 | 3,000.00 | 200.00 | 0 | 2,800.00 | 5,570.00 | 0.00 |
| 2026-07 … 12 | 0 | 100.00 each | 0 | 2,700.00 … 2,200.00 | 5,470.00 … 4,970.00 | 0.00 |
| 2027-01 | 2,000.00 | 2,550.00 | 30.00 (Eating Out) | 1,650.00 | 2,420.00 | 0.00 |
| 2027-02 | 2,096.00 | 2,420.00 | 55.00 (Eating Out 30, Uncategorised 25) | 1,296.00 | 0 | 1,296.00 |
| 2027-03 | 0 | 0 | 0 | 1,241.00 | 0 | 1,241.00 |

YNAB's API reports a month's `to_be_budgeted` before later assignments are deducted, which is
L; its screen shows RTA (rules §2 and §16 check 1, checked against a real plan on 2026-10-22).

February's 1,296.00 is Example 4's 1,520.00 − 200 (Ex 15) − 800 (Ex 17) − 4 (Ex 23) − 120 (Car
Insurance) − 1,200 (Vacation, January) − 900 (Car Insurance before February) + 3,000 (the 2026
starting balance); March is 1,296.00 − 25 (Ex 12) − 30 (Ex 20). Category balances in February:
Groceries 509.50, Rent 900.00, Eating Out −30.00, Fun 75.00, Investing 0, Housing 0, Vacation
1,200.00, Car Insurance 1,020.00 (Ex 37: funded 900.00, needed 120.00, progress 68),
Uncategorised −25.00. The §2 invariant holds: on-budget balances 4,945.50 = L(Feb) 1,296.00 +
3,649.50. Car Insurance's `goal_under_funded` values carry YNAB-style fractions of a cent
(8.333 in July 2026: 1,300 ÷ 12 less the 100.00 assigned), which the report accepts within
±1 cent of ours (8.33).

`synthetic-plan-inconsistent.json` is the same file with three YNAB numbers moved: February's
`to_be_budgeted` +10.00, February's Groceries balance +10.00 and January's Car Insurance
`goal_under_funded` +5.00. The tests expect the report to fail with exactly those three lines.

## enable-banking/

Recorded-style responses of the Enable Banking API for the M3a tests (`tests/eb-client.test.ts`,
`tests/eb-flow.test.ts`), invented throughout: IBANs start `IE00`, check digits no real IBAN can
have; names, hashes and ids are made up. `aspsps.json` lists `Mock ASPSP` (180-day consent,
15552000 s) and `Mock Savings Bank` (90 days, 7776000 s, like PTSB). `sessions.json` has two
accounts, `Current Account` and the joint-looking `Joint Account (A & B)`; `sessions-reconsent.json`
is the same accounts (same `identification_hash`) under new uids. `balances.json` has CLAV, ITBD
and CLBD (CLBD 3,045.90 is chosen), `balances-joint.json` XPCD and CLAV (CLAV is chosen).
`transactions-current-{1,2,3}.json` are three pages chained by `continuation_key`: two PDNG rows
(one with a GBP `instructed_amount`), booked rows with `entry_reference`, STREAMFLIX on pages 1
and 2 with the same `entry_reference` and different `transaction_id` (Revolut-like), two same-day
ATM fees without `entry_reference` on pages 2 and 3, a credit older than 90 days and a cancelled
row. `transactions-joint.json` is one page; `transactions-current-later.json` is a later fetch in
which both pending rows have booked (the GBP one 1.3% higher). The current account's booked rows
sum to 1,710.90, so the opening balance offered is 1,335.00. `error-*.json` are the API's error
bodies for an expired session, the rate limit and an unknown session.

M3c (`tests/eb-connection-life.test.ts`): `sessions-reconsent-new-feed.json` is a renewal with the
two accounts under new uids plus a new IBAN-less `Savings Pocket` (its own `identification_hash`),
whose one page is `transactions-pocket.json` (two booked credits) and balance `balances-pocket.json`
(CLAV 250.00). `session-deleted.json` is the answer to `DELETE /sessions/{id}`, and
`error-session-does-not-exist.json` the answer for a session the bank no longer knows.
`aspsps-production.json` is shaped like `GET /aspsps` without a country: the Irish banks, Revolut
(listed under Lithuania, where Revolut Bank UAB is) and two banks of other countries; the app's
"Add connection" list is its Irish entries plus Revolut (`app/src/connections/banks.ts`, checked
against this file). The names are the ones we expect Enable Banking to use and are confirmed on
the first real connect: eb-auth-start refuses a name `GET /aspsps` does not list (`aspsp_unknown`).

## trading212/

Invented `GET /equity/account/summary` answers (research.md §7) for the broker-balances tests:
`account-summary.json` (EUR, totalValue 15,234.57), `account-summary-later.json` (15,301.005, which
rounds to 15,301.01), `account-summary-isa.json` (2,001.10), `account-summary-gbp.json` (a GBP
account, refused for an EUR link) and `error-rate-limit.json` (the body of a 429). Field names
follow the public API documentation; no number comes from a real account.
