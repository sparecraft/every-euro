# Budget rules

The envelope maths for one budget. The numbered examples are the acceptance tests for the
budget engine (M1) and must be implemented literally. Status: **v2, 2026-10-21**, after
three independent reviews (arithmetic, YNAB fidelity, implementability). Nothing is code yet.

The rules follow YNAB, because a household's YNAB budgets migrate with full history and the engine
must reproduce YNAB's stored numbers month by month. Where this document and YNAB's exported
data disagree during migration, YNAB's data wins and this document is corrected. Rules marked
**(verify)** are the ones most likely to need that; §16 lists the checks.

## 0. Engine contract

The engine is a pure function. Inputs: accounts, categories, transactions (with split lines),
assignments, targets, and `today` as a `YYYY-MM-DD` date already in Europe/Dublin. Nothing
else reads the clock. `current_month` is `today`'s month.

Outputs, for every month from `first_month` to `last_month`:
- per month: `income`, `assigned_total`, `activity_total`, `overspent`, `L`, `A`, `F`, `RTA`,
  and `over_assigned_months` (later months whose RTA is negative, for the warning);
- per category: `carry_in`, `assigned`, `activity`, `available`, and `target` =
  `{needed, underfunded, progress, state}` or null;
- per account: `balance_native`, `balance_budget`, `cleared_balance` (through `today`) and
  `working_balance`.

`first_month` = the earliest of: the earliest non-deleted transaction, the earliest non-zero
assignment, `current_month`. `last_month` = the latest of: `current_month + 1`, the latest
transaction, the latest non-zero assignment. Empty months in between are computed and carry
forward. Sums written "over all k > m" run over every stored row, not only the computed range.

Some examples describe the **write path** (rows the app creates when reconciling, updating an
off-budget balance, converting currency, or closing an account). Their engine assertions are
the balances, income and RTA that follow from the created rows.

## 1. Conventions

- A budget has one currency (EUR for all three). All maths uses integer cents.
- Signs follow YNAB: inflows positive, outflows negative.
- A **month** is a calendar month, written `2027-02`. A transaction belongs to the month of
  its date. Dates are calendar dates; there is no time of day. A transaction may not be
  dated after `today`; the import layer holds back any bank row with a later date.
- Accounts are **on-budget** or **off-budget** (tracking: investments, mortgage, IOUs),
  fixed at creation. Each account has a currency (§12).
- Categories live in groups; groups affect no number. Two system buckets exist in every
  budget and cannot be assigned to: **Inflow: Ready to Assign** (income) and
  **Uncategorised**. "Inflow: Ready to Assign" has no `available` and is never in Σ available.
- A transaction has: account, date, payee, `amount` (account currency), `amount_budget`
  (budget currency, §12), category or transfer partner, cleared state (`uncleared`,
  `cleared`, `reconciled`), approved flag, memo, and optional split lines. A split's lines
  carry the categories and transfer partners; the parent carries none.
- **Uncategorised** means: non-split transactions and split lines in on-budget accounts with
  no category and no on-budget transfer partner. Split parents never count. Off-budget rows
  never count, whatever a source system labels them.
- **Rounding**: divisions round half away from zero to the cent. Percentages are floored
  toward −∞ and clamped to [0, 100]; a percentage with a zero denominator is 100.
- Deleted rows are soft-deleted and excluded from every computation. Deleting a transfer
  deletes both sides, except a side the bank or a CSV import confirmed: that one stays as a
  plain row (§5, "Ending a transfer").
- The **approved** flag never changes any number. Unapproved and uncleared (pending) rows
  count exactly like approved cleared ones.
- Validation the engine assumes: split lines sum to the parent; an assignment's category is
  a real category; at most one target per category; a transfer never joins an account to
  itself; a row in an off-budget account has no category.

## 2. Ready to Assign

For a budget and month `m`:
- `income(m)` = Σ amounts (split lines individually, any sign) of rows in on-budget accounts
  categorised Inflow: Ready to Assign. Starting balances (§7) and reconciliation adjustments
  (§8) on on-budget accounts are income because that is their category.
- `assigned(c, m)` = the stored amount assigned to category `c` in month `m`; may be
  negative; default 0. `assigned_total(m)` sums it over all categories.
- `overspent(m)` = Σ over categories, Uncategorised included, of `max(0, −available(c, m))`.
- Running leftover `L(m)` = Σ_{k ≤ m} income(k) − Σ_{k ≤ m} assigned_total(k) − Σ_{k < m} overspent(k).
- Later assignments `A(m)` = Σ_{k > m} assigned_total(k), over every stored assignment,
  negative ones included. Later income and later overspending are **not** netted.
- Future claim `F(m)` = `min(max(0, L(m)), max(0, A(m)))`. It does not depend on `today`.
- **Ready to Assign** `RTA(m) = L(m) − F(m)`. Verified on 2026-10-22: YNAB's screen shows exactly
  this for a real plan's September and October 2026; the API's month `to_be_budgeted` is `L(m)`
  (§16 check 1).

Consequences. Overspending in a month reduces the *next* month's RTA, never its own.
Money assigned in later months consumes this month's leftover first, so a fully assigned
past month shows 0 and the current month shows what is left after everything assigned ahead.
If `L(m)` is negative, RTA is that negative number. Over-assigning the future shows up only
in the latest month where `L` goes negative; the app warns in the current month whenever any
later month has a negative RTA. Every month is recomputed from current data on every change;
there is no closed month. (A shared plan's September and October 2026 both read 0 in YNAB, which
only this rule reproduces; YNAB's Test plan August 2023 also matches it to the cent.)

**Invariant** (asserted in every test that states balances): Σ on-budget account balances
in budget currency through `m` = `L(m) + Σ_c available(c, m)`, Uncategorised included.

**Fixture A** (used by most examples; each example adds only what it lists):
- Accounts, EUR, opened 2027-01-01 with no balance unless stated: Current, Savings, Cash
  (on-budget); Brokerage (off-budget); Mortgage (off-budget, only where stated).
- Categories: Groceries, Rent, Eating Out, Fun, Investing, Housing, Vacation, Food Delivery,
  Car Insurance, Household Plan. No targets unless stated.
- Rows, all in Current, all cleared: 2027-01-01 Starting Balance +2,000.00 (Inflow: RTA);
  2027-01-02 Landlord −900.00 Rent; 2027-01-05 SuperValu −45.50 Groceries; 2027-01-20
  Restaurant −80.00 Eating Out; 2027-02-01 Salary +2,100.00 (Inflow: RTA).
- Assignments: Jan Groceries 300.00, Rent 900.00, Eating Out 50.00; Feb Groceries 300.00,
  Rent 900.00, Fun 100.00.
- `today` = 2027-02-15.

**Example 1 — single month.** Standalone, today 2027-01-31: 2027-01-01 Current starting
balance +2,000.00; assign Jan Groceries 300.00, Rent 900.00.
Expected Jan: income 2,000.00; assigned 1,200.00; L = RTA = 800.00; Groceries available
300.00; Rent 900.00.

**Example 2 — spending moves available, not RTA.** Example 1 plus 2027-01-02 Landlord −900.00
Rent and 2027-01-05 SuperValu −45.50 Groceries.
Expected Jan: Groceries activity −45.50, available 254.50; Rent 0.00; RTA 800.00; Current
1,054.50 = 800.00 + 254.50 + 0.00.

**Example 3 — leftover carries; a past month shows what later months left.** Example 2 plus
2027-02-01 Salary +2,100.00 and Feb assignments Groceries 300.00, Rent 900.00, Fun 100.00;
today 2027-02-15.
Expected Feb: Groceries 554.50; Rent 900.00; Fun 100.00; L(Feb) = RTA(Feb) = 4,100 − 2,500 =
1,600.00. Jan: L(Jan) 800.00, A(Jan) 1,300.00, F 800.00, RTA(Jan) 0.00.

**Example 4 — overspending (this is Fixture A).** Jan Eating Out available −30.00.
Expected: L(Jan) 750.00; RTA(Jan) 0.00 (A 1,300.00). Feb: Eating Out carry-in 0, available
0.00; L(Feb) = RTA(Feb) = 4,100 − 2,550 − 30 = 1,520.00; Current 3,074.50 = 1,520.00 +
(554.50 + 900.00 + 100.00 + 0.00).

**Example 5 — current-month overspending is deferred.** Fixture A plus 2027-02-10 Pizza
−20.00 Eating Out. Expected: Feb Eating Out −20.00; RTA(Feb) 1,520.00; RTA(Mar) = L(Mar) = 1,500.00.

**Example 6 — assigning ahead.** Fixture A plus Mar Rent 900.00.
Expected: A(Feb) 900.00; RTA(Feb) 620.00; RTA(Mar) = L(Mar) = 4,100 − 3,450 − 30 = 620.00;
RTA(Jan) = max(0, 750 − 2,200) = 0.00.

**Example 7 — later income does not offset later assignments (verify).** Standalone, today
2027-02-15: 2027-01-01 Current starting balance +1,000.00; nothing assigned in Jan; Feb
income 120.00 (2027-02-01 Salary) and assignments totalling 960.00 (Rent).
Expected: RTA(Jan) = 1,000 − min(1,000, 960) = 40.00, not 160.00; RTA(Feb) = L(Feb) = 160.00.

**Example 8 — over-assigned future.** Example 6 plus Mar Groceries 700.00.
Expected: A(Feb) 1,600.00; F(Feb) 1,520.00; RTA(Feb) 0.00; RTA(Mar) = L(Mar) = −80.00;
`over_assigned_months` for Feb = [2027-03]. The UI shows the warning in February and the red
number in March.

**Example 9 — reduced and negative assignments; nothing is clamped.** (a) Fixture A with Feb
Fun changed to 40.00: Fun 40.00; RTA(Feb) 1,580.00. (b) Fixture A with Feb Rent changed to
−100.00: Rent available −100.00 (overspent); assigned_total(Feb) 300.00; RTA(Feb) 2,520.00;
L(Mar) 2,420.00.

**Example 10 — move money between categories.** Fixture A with Feb Groceries 200.00 and
Eating Out 100.00. Expected: Groceries 454.50; Eating Out 100.00; RTA(Feb) 1,520.00.

## 3. Category available and rollover

- `activity(c, m)` = Σ amounts of rows and split lines dated in `m`, in on-budget accounts,
  categorised to `c`. Transfers between two on-budget accounts have no category and no
  activity. The on-budget side of a transfer to or from an off-budget account is categorised
  and counts (§5). `activity_total(m)` sums all categories and Uncategorised, not income.
- `carry_in(c, m)` = `max(0, available(c, m−1))`; 0 in `first_month`.
- `available(c, m)` = `carry_in(c, m) + assigned(c, m) + activity(c, m)`.
- Negative available is **cash overspending**: it resets to 0 next month and is charged to
  next month's RTA (§2). Credit-card overspending (carried as a negative in YNAB) is out of
  scope: no budget has a credit card.
- Uncategorised is computed exactly like a category with `assigned` fixed at 0. Its negative
  balance is charged to next month like any overspending (a real plan's October→November 2026
  figures in YNAB confirm this to the cent). A positive Uncategorised balance carries forward
  **(verify)**.
- Hidden categories compute exactly like visible ones.

**Example 11 — refund.** Fixture A plus 2027-02-12 SuperValu refund +12.00 Groceries.
Expected: Groceries activity +12.00, available 566.50; RTA unchanged.

**Example 12 — uncategorised.** Fixture A plus 2027-02-15 Unknown Merchant −25.00, no
category. Expected: Uncategorised Feb −25.00; RTA(Feb) 1,520.00; L(Mar) 1,495.00. After the
row is categorised as Fun: Fun 75.00; Uncategorised 0.00; L(Mar) 1,520.00.

**Example 13 — editing a past month recomputes everything.** Fixture A with the Restaurant
row re-dated to 2027-02-20. Expected: Jan Eating Out 50.00; L(Jan) 750.00; RTA(Jan) 0.00;
Feb Eating Out = 50 + 0 − 80 = −30.00; L(Feb) = RTA(Feb) = 1,550.00; L(Mar) 1,520.00.

## 4. Income

Income is any row categorised Inflow: Ready to Assign in an on-budget account, in the month
of its date, with its sign: an outflow categorised there is negative income. An inflow
categorised to an ordinary category is a refund (Example 11). An inflow with no category is
Uncategorised (Example 12). Money arriving from the other budget is plain income (§11).
Examples 1, 3 and 21 cover income; Example 27 covers rent.

## 5. Transfers

- A transfer is one record with two sides and **one shared date** (when the bank delivers two
  legs on different days, the outflow leg's date wins and the other date goes in the memo).
  Each side has its own account, `amount`, `amount_budget`, cleared state and memo. Both
  accounts belong to the same budget; matching (bank-sync.md) may only pair accounts of one
  budget. Editing a same-currency amount changes both sides; cross-currency sides are
  independent in native amount and `amount_budget` follows §12.
- On-budget ↔ on-budget: no category, no activity, RTA unchanged, not Uncategorised.
- On-budget ↔ off-budget: the on-budget side must have a category (an outflow is an expense;
  an inflow is a refund to a category or income). The off-budget side has none.
- Off-budget ↔ off-budget: no category, no budget effect. Off-budget accounts have balances
  only; nothing in them touches RTA or any category.
- **Ending a transfer (2026-10-25).** A person ends a transfer from one of its sides (in the
  app: by giving that side an ordinary payee, bank-sync.md §7). That side becomes a plain row:
  between two on-budget accounts it is Uncategorised until it gets a category; the on-budget
  side of an off-budget transfer keeps its category. The **other side** goes too when only the
  transfer made it (typed by hand, entered by a schedule, or migrated from YNAB where YNAB had
  made it for the transfer: no import id) and it is not reconciled; a side the bank or a CSV
  import confirmed (booked or still pending, a typed or scheduled side the bank's payment
  joined, bank-sync.md §4, or a YNAB row YNAB had imported from the bank) stays, as a plain row, because that money really moved. A side the transfer re-dated gets
  its own date back (§5's memo note "(dated …)"); every other side keeps the date it has, so
  a date the person gave a row survives. While the other side is in a closed account the
  transfer cannot end (§10). Deleting a side ends the transfer the same way and then deletes
  that side. A split's transfer line ends the same way (§6, Example 52).

**Example 14 — on-budget to on-budget.** Fixture A plus 2027-02-03 transfer Current →
Savings 500.00. Expected: Current 2,574.50; Savings 500.00; no activity; Uncategorised 0.00;
RTA(Feb) 1,520.00; Σ on-budget cash 3,074.50 = 1,520.00 + 1,554.50.

**Example 15 — on-budget to off-budget.** Fixture A plus Feb Investing 200.00 and 2027-02-05
transfer Current → Brokerage 200.00 categorised Investing.
Expected: Investing activity −200.00, available 0.00; RTA(Feb) 1,320.00; Brokerage 200.00;
Σ on-budget cash 2,874.50 = 1,320.00 + 1,554.50.

**Example 16 — off-budget to on-budget.** Example 15 plus 2027-02-20 transfer Brokerage →
Current 50.00 categorised Inflow: RTA. Expected: income(Feb) 2,150.00; RTA(Feb) 1,370.00;
Brokerage 150.00. Categorised Investing instead: Investing 50.00 and RTA(Feb) 1,320.00.

**Example 17 — loan payment.** Fixture A plus Mortgage opened 2027-01-01 with starting
balance −150,000.00 (off-budget, no category), Feb Housing 800.00, and 2027-02-01 transfer
Current → Mortgage 800.00 categorised Housing.
Expected: Housing activity −800.00, available 0.00; RTA(Feb) 720.00; Mortgage −149,200.00.
Interest is not modelled; a liability moves only by transfers and adjustments (§9).

**Example 18 — deleting a transfer removes both sides.** Example 14, then delete the
transfer. Expected: Fixture A numbers again (Current 3,074.50, Savings 0.00).

**Example 51 — ending a transfer the bank confirmed on one side.** Example 14, where the
Current side came from the bank and the Savings side was typed by hand; then the person ends
the transfer from the Current side and categorises it Fun (it was a payment, not a transfer).
Expected: the Savings side is deleted; Savings 0.00; Current 2,574.50; Fun activity −500.00,
available −400.00; Uncategorised 0.00; RTA(Feb) 1,520.00 (overspending comes off March, §2);
Σ on-budget cash 2,574.50 = 1,520.00 + 1,054.50. Ended from the Savings side instead, both
sides stay as plain Uncategorised rows (the side being ended is the person's to categorise,
and the other is the bank's): Current 2,574.50, Savings 500.00.

## 6. Splits

- A split has two or more lines whose amounts sum to the parent's. Each line has a category,
  or an on-budget transfer partner, or (for an off-budget partner) both. The parent has none.
- Activity and income come from the lines. A transfer line follows §5.
- **A transfer line ends like a transfer (2026-10-26).** A saved transfer line that is removed
  (the split is saved without it, or undone), loses its account or goes to another account
  ends its transfer as §5 "Ending a transfer" says: the other side goes when only the transfer
  made it, and stays as a plain row when the bank or a CSV import confirmed it or it is
  reconciled. While that side is in a closed account the split cannot be saved that way (§10).
  A line moved to another account gets a new other side there, typed by hand. A kept line that
  still goes to the same account keeps its other side, whoever made it, and that side follows
  the line's amount and the split's date.

**Example 19 — split across categories.** Fixture A plus 2027-02-08 Dunnes −60.00 split into
Groceries −45.00 and Fun −15.00. Expected: Groceries 509.50; Fun 85.00; Uncategorised 0.00.

**Example 20 — split with transfer lines.** Fixture A plus 2027-02-09 Current −100.00 split
into Eating Out −30.00 and a transfer line −70.00 to Cash (Cash side +70.00).
Expected: Eating Out activity −30.00, available −30.00; Cash 70.00; the transfer line has no
activity; Uncategorised 0.00; Σ on-budget cash 3,044.50 = 1,520.00 + 1,524.50.
Variant: the −70.00 line goes to Brokerage and must carry a category, Investing. Expected:
Investing activity −70.00, available −70.00; Brokerage 70.00; Σ on-budget cash 2,974.50 =
1,520.00 + 1,454.50.

**Example 52 — removing a transfer line the bank confirmed on the other side.** Example 20,
then the person saves the split as Eating Out −30.00 and Fun −70.00 (the 70.00 was spent, not
taken out). Where the Cash side was typed by hand: it is deleted; Cash 0.00; Current 2,974.50;
Fun activity −70.00, available 30.00; Uncategorised 0.00; RTA(Feb) 1,520.00; Σ on-budget cash
2,974.50 = 1,520.00 + 1,454.50. Where the line went to Savings and the bank sent the Savings
side (+70.00): that side stays as a plain row, Uncategorised activity +70.00, available 70.00
(it needs a category); Savings 70.00; Current 2,974.50; RTA(Feb) 1,520.00; Σ on-budget cash
3,044.50 = 1,520.00 + 1,524.50. A reconciled Cash side stays the same way.

## 7. Starting balances

- Creating an account with an opening balance creates a row dated the opening date, payee
  "Starting Balance", `cleared`. It may be edited or re-dated later.
- On-budget: categorised Inflow: Ready to Assign, so it is income (negative for an
  overdrawn start). Off-budget: no category, no budget effect.
- The engine accepts rows dated before the starting balance. The import layer either stops
  at the starting-balance date or offers to re-base the starting balance.
- A starting balance is the balance after every row dated before it, and of no row dated on
  or after it. Re-basing therefore takes out only the imported rows dated before it (and moves
  it back to the opening date); a row dated on or after it adds to the balance, re-based or
  not. A migrated account's starting balance is YNAB's first row, years before any bank row,
  so it counts none of them (2026-10-24: a re-base had taken a year of bank rows out of a 2022
  starting balance).

**Example 21 — overdrawn start.** Standalone, today 2027-01-31: 2027-01-01 Current starting
balance −150.00. Expected Jan: income −150.00; RTA −150.00.

**Example 22 — off-budget start.** Standalone, today 2027-01-31: Brokerage starting balance
+5,000.00. Expected: Brokerage 5,000.00; income 0; RTA 0.

## 8. Reconciliation (write path)

- `cleared_balance(account, today)` = Σ of that account's `cleared` and `reconciled` rows
  dated on or before `today`. `working_balance` adds the uncleared rows.
- Reconcile = enter the bank's current balance. If it differs from the cleared balance, the
  app creates a "Reconciliation Balance Adjustment" dated `today`, `reconciled`, categorised
  Inflow: RTA (on-budget) or with no category (off-budget). Then every `cleared` row of that
  account dated on or before `today` becomes `reconciled`. Uncleared rows and the other
  side of any transfer are untouched.
- Reconciled rows may still be edited or deleted, with a warning; the audit log records it.
  Bank-imported booked rows arrive `cleared`; pending ones `uncleared`.

**Example 23.** Fixture A, all rows cleared, plus 2027-02-14 Coffee −10.00 Fun, uncleared;
today 2027-02-28. Current cleared balance 3,074.50; working balance 3,064.50; the bank shows
3,070.50. Expected: adjustment 2027-02-28 −4.00 Inflow: RTA, reconciled; every other
cleared Current row reconciled; Coffee still uncleared; income(Feb) 2,096.00; RTA(Feb)
1,516.00; Fun 90.00; cleared balance 3,070.50; working balance 3,060.50.

## 9. Off-budget balance updates (write path)

Setting an off-budget account's balance directly (by hand or from a broker API) records the
difference as an adjustment row with no category.

**Example 24.** Example 15 (Brokerage 200.00), today 2027-02-15, user enters 215.30.
Expected: adjustment 2027-02-15 +15.30, no category; Brokerage 215.30; no budget change.

## 10. Accounts and categories lifecycle

- Closing an account requires a zero balance in both native and budget currency (§12).
  Closed accounts are hidden from pickers; history stays.
- On- or off-budget is chosen at creation and never flipped; the migration path is close
  and recreate.
- Hidden categories keep their balances and keep computing. Deleting a category first
  reassigns every row, line and assignment in every month to a category the user picks,
  then soft-deletes; the engine ignores deleted categories and asserts they are empty.

**Example 25 — hidden, then deleted.** Fixture A, Fun hidden on 2027-02-10: Fun Feb
available 100.00, still in Σ available; RTA unchanged. Fun deleted with Groceries chosen:
Groceries Feb assigned 400.00, available 654.50; RTA(Feb) 1,520.00; Fun absent.

## 11. Cross-budget flows

Budgets are independent. Money that moves between two budgets is an ordinary expense in one
and ordinary income in the other; nothing links the two rows. Transfer matching never pairs
accounts from different budgets, even when both bank accounts sync through one connection.

**Example 26 — Household contribution.** Budget W = Fixture A plus Feb Household Plan 750.00
and 2027-02-01 Current −750.00 payee "Household", category Household Plan. Budget H: Joint
Revolut (on-budget) with starting balance +500.00 on 2027-01-01, nothing assigned, plus
2027-02-01 Joint Revolut +750.00 payee "Alice", Inflow: RTA.
Expected W: Household Plan activity −750.00, available 0.00; RTA(Feb) 770.00.
Expected H: income(Feb) 750.00; RTA(Feb) 1,250.00. The matcher must leave both rows alone.

**Example 27 — rent.** Budget S: BOI (on-budget) starting balance +3,000.00 on 2027-01-01;
Feb Rent 500.00; 2027-02-01 BOI −500.00 payee "Alice", category Rent. Budget W = Fixture A
plus 2027-02-01 Current +500.00 payee "Bob", Inflow: RTA.
Expected S: Rent activity −500.00, available 0.00; RTA(Feb) 2,500.00.
Expected W: income(Feb) 2,600.00; RTA(Feb) 2,020.00.

## 12. Foreign-currency accounts

In scope because a member's USD e-money account may be on-budget; the owner chooses at creation.

- Every row stores `amount` in the account currency and `amount_budget` in budget currency.
  For EUR accounts they are equal. All budget maths uses `amount_budget`.
- **Rates** are ECB reference rates, units of the account currency per 1 EUR, stored as
  integers scaled by 10⁶ in a table keyed by currency and date. The rate for a date is the
  latest published rate on or before it (ECB publishes on TARGET working days only). It is
  an error to have none. `amount_budget = round(amount × 10⁶ / rate)`, half away from zero.
- Conversion happens on the write path; the row stores `rate` and
  `amount_budget_overridden`. The user may override `amount_budget` (for example to match
  the bank's own conversion).
- A transfer's `amount_budget` is computed **once**: from the EUR side if there is one,
  otherwise from the outflow side at its rate on the transfer date. The other side stores
  the negation, so every transfer nets to zero in the budget. An override applies to both
  sides. The derived side stores the implied rate.
- An account shows `balance_native` (Σ amount), `balance_budget` (Σ amount_budget, at
  historical rates) and, for information only, an indicative value `balance_native ÷
  today's rate` with the unrealised difference `indicative − balance_budget`. "Today's rate"
  is an app input, not an engine input. The §2 invariant uses `balance_budget`.
- Closing a foreign account (or an explicit "realise FX" action) writes an "FX Adjustment"
  row: native 0, `amount_budget = −balance_budget`, Inflow: RTA on-budget or no category
  off-budget. Reconciliation compares native balances.

**Fixture B** (standalone, today 2027-02-15): accounts USD Pocket (USD, on-budget), Current
(EUR, on-budget, no balance), categories Fun, Investing. Rate rows for USD: 2026-12-31
1.0500; 2027-02-03 1.0800; 2027-02-10 1.0800. Today's rate 1.0800.

**Example 28 — starting balance and spending in USD.** 2027-01-01 USD Pocket starting balance
+2,000.00 USD. 2027-01-01 is a TARGET holiday, so the 2026-12-31 rate applies: amount_budget
+1,904.76, income. 2027-02-03 purchase −54.00 USD, Fun: rate 1.0800, amount_budget −50.00;
Fun activity −50.00, available −50.00.

**Example 29 — cross-currency transfer.** Example 28 plus 2027-02-10 transfer USD Pocket
−1,080.00 USD → Current +1,000.00 EUR. Expected: amount_budget −1,000.00 and +1,000.00,
taken from the EUR side; implied rate 1.0800 stored on the USD side; no activity; RTA
unchanged (1,904.76).

**Example 30 — balances and the invariant.** After Example 29: USD Pocket native 866.00 USD;
balance_budget 1,904.76 − 50.00 − 1,000.00 = 854.76; indicative 866 ÷ 1.0800 = 801.85;
unrealised −52.91 (shown, not in the budget). Σ balance_budget = 854.76 + 1,000.00 =
1,854.76 = L(Feb) 1,904.76 + Fun −50.00.

**Example 31 — neither side EUR.** Example 28 plus a GBP Pocket (GBP, on-budget) and a
2027-02-10 transfer USD Pocket −100.00 USD → GBP Pocket +73.50 GBP. Expected: computed from
the outflow side, 100 ÷ 1.0800 = 92.59; amount_budget −92.59 and +92.59; nets to zero.

**Example 32 — closing a foreign account (write path).** After Example 30, 2027-02-20
transfer USD Pocket −866.00 USD → Current +801.85 EUR (the bank's conversion): USD Pocket
native 0.00, balance_budget 52.91. Closing writes an FX Adjustment 2027-02-20 with native 0
and amount_budget −52.91, Inflow: RTA: income(Feb) −52.91; balance_budget 0.00; then closed.

**Example 33 — off-budget USD account.** A USD account that is off-budget stores the same
fields; nothing in §12 touches RTA or any category; net worth shows native and indicative.

## 13. Targets

A target belongs to a category and describes what to assign. Targets never move money; they
compute `needed`, `underfunded`, `progress` and `state` for every month from the target's
`created_month` on (earlier months have none), always with the target's current parameters.
Our types and the YNAB goals they migrate from:

| Our type | Parameters | YNAB source |
|---|---|---|
| `spending_monthly` | amount `T`; mode `set_aside` or `refill` | NEED, `goal_cadence` 1, frequency 1; `goal_needs_whole_amount` true = set_aside, false or null = refill (null on goals older than YNAB's choice, which YNAB computes as refill). MF and DEBT map to set_aside. |
| `spending_weekly` | `T` per week; ISO weekday `d` (1 = Monday … 7 = Sunday); mode | NEED, cadence 2, frequency 1; `goal_day` 0 = Sunday maps to 7 |
| `spending_by_date` | `T`; anchor due month `D`; repeat `yearly` or `once`; mode | NEED with `goal_target_date`; cadence 13 frequency 1 = yearly, cadence 0 = once |
| `balance` | target balance `B` | TB |
| `balance_by_date` | `B`; due month `D` | TBD |

Stored fields: `category_id` (unique), `type`, `amount`, `mode`, `weekday`, `due_month`
(anchor, never mutated), `repeat`, `created_month`, `linked_account_id` (debt payment,
display only). Unsupported: any other cadence, or frequency > 1 (every 2 months, every 2
years). Migration lists those for manual fix-up, and YNAB's snoozed goals too (they migrate
without the snooze); the engine treats a target with missing required fields as absent.

Shared definitions for month `m`:
- `months_left(m, D)` = months from `m` through `D` inclusive, minimum 1.
- For `spending_by_date`: the effective due month `D_eff(m)` is the anchor advanced by whole
  years until `D_eff ≥ m` (`yearly`), or the anchor itself (`once`). The first **cycle** runs
  from `created_month` through `D_eff`, however far ahead the due month is, so money assigned
  in the early months of a target created more than a year ahead counts; each later `yearly`
  cycle starts the month after the previous due month. (Decided 2026-10-22; the M1a engine
  implements this reading.)
- `underfunded(m)` = `max(0, needed(m) − assigned(c, m))`, except for `spending_monthly` and
  `spending_weekly`: `max(0, T_m − funded − assigned(c, m))`, `funded` as in their per-type
  lines. YNAB compares what the month holds for the target with `T_m`, so a refill target whose
  carry-in exceeds `T_m` is underfunded only once money moved out takes it below (Example 35;
  real YNAB data, 2026-10-22).
- `progress` is floored and clamped to [0, 100].
- States: `spending_monthly`, `spending_weekly`, `spending_by_date yearly`: **funded** when
  underfunded is 0, else **underfunded**. `spending_by_date once`: the same through `D`;
  after `D` it asks for nothing (`needed` and `underfunded` 0, as YNAB reports every month after
  the due month): **complete** if progress is 100, else **overdue**, and the app shows the
  shortfall `T − funded − assigned`. `balance`: **complete** when available ≥ B, else **on_track**. `balance_by_date`:
  **complete** when available ≥ B; otherwise funded/underfunded through `D` and **overdue**
  after it with `needed` = the remainder.
- For spending targets, inflows to the category (refunds) never count toward the target in
  the period they land; for refill targets what remains counts from the next period, once that
  period is the current month (Future months, below). Spending never raises `needed` for a
  spending target within its period.

Per type:
- `spending_monthly`: `needed = T` (set_aside) or `max(0, T − carry_in)` (refill, with
  `carry_in` counted as 0 in a month after `current_month`: Future months, below).
  progress = `assigned / T` (set_aside) or `(carry_in + assigned) / T` (refill).
- `spending_weekly`: `T_m = T × (occurrences of weekday d in m)`; then as monthly with `T_m`.
- `spending_by_date`: `funded(m)` = Σ assigned in the cycle before `m`, plus, for `refill`
  only, `carry_in(c, first month of the cycle)`. `needed = max(0, (T − funded) /
  months_left(m, D_eff))`; progress = `(funded + assigned(m)) / T`. YNAB tracks money
  assigned across the period, not what is left. `once` + `refill` is **(verify)**: YNAB's
  wording suggests it may be balance-based.
- `balance`: `needed = 0`; progress = `available / B`.
- `balance_by_date`: `base(m) = available(c, m) − assigned(c, m)` (the balance before this
  month's assignment, so spending this month does raise the ask) **(verify)**;
  `needed = max(0, (B − base) / months_left)`; progress = `available / B`.

**Future months** (decided 2026-10-27: a target is a commitment, so the months ahead
should have money ready for it too; YNAB's screens do the same). In a month `m` after
`current_month`, a `spending_monthly` or `spending_weekly` target in mode `refill` does not count
carry-in: `funded` = 0, `needed` = `T_m`, `underfunded` = `max(0, T_m − assigned(c, m))`,
progress = `assigned(c, m) / T_m`, and the state is funded or underfunded as usual. The money
carried into a future month is what the months before it hold for their own spending, so
counting it showed a refill target funded months ahead with nothing assigned (a real January
2027, seen in October 2026). The current month and every earlier month are unchanged; once a
month becomes the current month its carry-in counts again. Unchanged in every month: `set_aside`
(which never counts carry-in), `spending_by_date`, `balance` and `balance_by_date` (their money
stays toward one goal, so it keeps counting), the snooze, and `available` itself (the engine
never projects spending). YNAB's API reports future months with the carry-in counted (its
`goal_under_funded`); §16 check 7 compares no month after `current_month`, so the parity report
is unaffected. The consequence: in a future month every monthly or weekly refill target asks for
its full amount until that month has it assigned, and the month's underfunded total and status
strip, the Underfunded list and its Assign all, the category's detail and Claude's queries of
`category_months()` all show that ask (Example 53).

**Snooze** (decided 2026-10-23). A person may snooze a category's target for one month at a
time: one row per category and month (`target_snoozes`), for the current month or a later
one, gone again when un-snoozed. In a snoozed month the target asks for nothing: `underfunded`
is 0 and the state is **snoozed**, so that month leaves it out of every underfunded figure: the
month's total and its status strip, the Underfunded list and its Assign all, the category's
detail and Claude's queries of `category_months()`. Everything else is as without the snooze:
`needed`, `funded`, `progress`, `target_amount`, the due month and months left, and the
category's money. A snooze moves no money and changes nothing any other month reads, so the
next month is computed exactly as if this one had never been snoozed, and un-snoozing restores
the month as it was. The app shows a muted "Snoozed" chip where the row would say "€X more
needed". A snooze belongs to its target: a category without one has nothing to snooze, and
removing the target removes its snoozes. YNAB's snoozes (`goal_snoozed_at`) are not migrated.

**On the budget screen** (decided 2026-11-01, after YNAB's progress bars). Every
category's row shows what the month spent from it, `spent(c, m) = max(0, −activity(c, m))` (net
of refunds, as §17's outflow), as a bar and in words; the app computes no other number for it.
- With a spending target (`spending_monthly`, `spending_weekly`, `spending_by_date`) the bar is
  the target's `T_m` (or `T`): the part the month has funded (`progress`) in the state's colour,
  what was spent of it in a lighter shade of that colour from the left, the rest an empty track.
  A weekly target's bar has one section per week (`T_m / T`). The words: "Funded. Spent €X of
  €T_m" once something is spent, "€X more needed this month" (or "in <month>") while
  underfunded, else the state's own (Funded, Snoozed, Overdue, Complete).
- With a balance target the bar is `progress` alone (available against `B`) and the words the state's.
- Without a target the bar is what the month had, `spent + available`: spent lighter, what is
  left solid; an empty track when it had and spent nothing. The words: "Spent €X of €Y" once
  something is spent, nothing before.
- Overspent (available < 0), whatever the target: the overspending is red at the end of what was
  spent, and the words say "Overspent €X." first.

**Example 34 — monthly set-aside.** Fixture A, Groceries `spending_monthly` 300.00 set_aside,
created 2027-01. Feb: carry-in 254.50, assigned 300.00 → needed 300.00, underfunded 0,
progress 100, funded. With Feb assigned 200.00: underfunded 100.00, progress 66.

**Example 35 — monthly refill.** Fixture A, Fun `spending_monthly` 100.00 refill, created
2027-01. Feb: carry-in 0, assigned 100.00 → needed 100.00, funded. Add 2027-02-20 spending
−35.00 Fun and view March (today 2027-03-15): carry-in 65.00, needed 35.00; nothing assigned
→ underfunded 35.00, progress 65. In April (today 2027-04-15), with March assigned 100.00 and April
−80.00: carry-in 165.00, needed 0, underfunded 15.00 (100 − 165 + 80), progress 85, underfunded.

**Example 36 — weekly.** Fixture A, Food Delivery `spending_weekly` 50.00 on Fridays (d = 5),
refill, created 2027-01; Feb assigned 110.00. Feb 2027 has 4 Fridays → T_m 200.00; carry-in
0 → underfunded 90.00, progress 55. Jan 2027 has 5 Fridays → T_m 250.00. With a Feb carry-in
of 150.00 instead: needed 50.00, funded.

**Example 37 — yearly by date, refill.** Standalone, today 2027-02-15. Car Insurance
`spending_by_date` 1,500.00, anchor 2027-06, yearly, refill, created 2026-07. carry_in(2026-07)
200.00; assigned 100.00 in each of Jul 2026–Jan 2027; Feb assigned 120.00.
Expected Feb: D_eff 2027-06; months_left 5; funded 900.00; needed 120.00; underfunded 0;
progress 68. A −300.00 spend in December leaves needed at 120.00.

**Example 38 — the cycle rolls.** Example 37 plus assigned 120.00 in each of Mar–Jun 2027 and
2027-06-15 premium −1,490.00; today 2027-07-15. Expected Jul: D_eff 2028-06; months_left 12;
cycle starts 2027-07 with carry_in 10.00; needed (1,500 − 10) / 12 = 124.17.

**Example 39 — yearly by date, set-aside.** Example 37 with set_aside: the 200.00 is ignored,
funded 700.00. Expected Feb: needed 160.00; with 160.00 assigned, progress 57.

**Example 40 — once.** Standalone, today 2027-02-15. Wedding `spending_by_date` 2,000.00,
anchor 2027-06, once, set_aside, created 2027-01; Jan assigned 400.00; Feb assigned 320.00.
Expected Feb: months_left 5; funded 400.00; needed 320.00; funded state; progress 36. In
July (today 2027-07-15) with 2,000.00 assigned in total: complete. With 1,800.00: overdue,
funded 1,800.00, progress 90; needed and underfunded 0 (nothing is asked after the due month),
shortfall 200.00.

**Example 41 — balance.** Fixture A, Vacation `balance` 3,000.00, created 2027-01; Jan
assigned 1,200.00. Expected Feb: available 1,200.00; needed 0; progress 40; on_track. At
3,000.00: complete.

**Example 42 — balance by date.** Fixture A, Vacation `balance_by_date` 3,000.00, due
2027-07, created 2027-01; Jan assigned 1,200.00; Feb assigned 120.00.
Expected Feb: base 1,200.00; months_left 6; needed 300.00; underfunded 180.00; progress 44.
With 2027-02-05 spending −100.00 Vacation: base 1,100.00; needed 316.67; underfunded 196.67;
progress 40. In August (today 2027-08-15) with available 2,900.00 and nothing assigned in
August: overdue, needed 100.00, progress 96.

**Example 43 — debt payment.** Example 17 plus Housing `spending_monthly` 800.00 set_aside
linked to Mortgage, created 2027-01. Feb assigned 800.00 → funded; the 800.00 transfer is
the activity. With 500.00: underfunded 300.00, progress 62. With −80.00: underfunded 880.00,
progress 0.

**Example 45 — snooze.** Fixture A, Fun `spending_monthly` 100.00 refill, created 2027-01,
plus 2027-02-20 Cinema −35.00 Fun; today 2027-03-15 (Example 35's March). Expected March:
carry-in 65.00, needed 35.00, underfunded 35.00, progress 65, underfunded. Snooze Fun for
March: needed 35.00, underfunded 0.00, progress 65, funded 65.00, snoozed; RTA(Mar) 1,520.00
as before; April, viewed in April (today 2027-04-15), as without the snooze: carry-in 65.00,
needed 35.00, underfunded 35.00, progress 65, underfunded. (Viewed from March, April is a future
month and asks for its full 100.00, snoozed March or not: Future months, Example 53.) Un-snoozed:
March underfunded 35.00 again. Snoozed again with 35.00 assigned in March: progress 100, still
snoozed; RTA(Mar) 1,485.00; April, viewed in April, carry-in 100.00, needed 0.00, funded.

**Example 53 — a refill target in the months ahead.** Fixture A plus a category Family with a
`spending_monthly` 270.00 refill target, created 2027-01; 2027-01-10 Dad −260.00 Family; Family
assigned 270.00 in January and 270.00 in February; today 2027-02-15. RTA(Feb) 980.00.
Expected:
- January (past): carry-in 0.00, assigned 270.00, activity −260.00, available 10.00; needed
  270.00, underfunded 0.00, progress 100, funded.
- February (current): carry-in 10.00, assigned 270.00, available 280.00; funded 10.00, needed
  260.00, underfunded 0.00, progress 100 (280 / 270, clamped), funded.
- March (next, nothing assigned): carry-in 280.00, available 280.00; the carry-in does not
  count: funded 0.00, needed 270.00, underfunded 270.00, progress 0, underfunded. (Before
  2026-10-27: needed 0.00, funded.)
- April (two ahead, nothing assigned): carry-in 280.00; funded 0.00, needed 270.00, underfunded
  270.00, progress 0, underfunded.
With March pre-assigned 270.00: March carry-in 280.00, assigned 270.00, available 550.00,
needed 270.00, underfunded 0.00, progress 100, funded; April carry-in 550.00, still needed
270.00, underfunded 270.00, progress 0; RTA(Feb) 710.00 (A(Feb) 270.00), RTA(Mar) 710.00.
Viewed in March (today 2027-03-15), March is the current month and its carry-in counts again:
funded 280.00, needed 0.00, underfunded 0.00, progress 100, funded; February, now past, is as
before (funded 10.00, needed 260.00); April, now the next month, needed 270.00, underfunded
270.00.

## 14. Rounding and arithmetic

**Example 44.** 24.16 ÷ 10 = 2.416 → 2.42. 2,000 ÷ 1.0500 = 1,904.7619 → 1,904.76.
0.25 ÷ 10 = 0.025 → 0.03 and −0.25 ÷ 10 = −0.025 → −0.03 (half away from zero). Progress
72.97 → 72; −10 / 500 → 0; 150 / 100 → 100; T = 0 → 100. All stored amounts are integer
cents and rates integer micro-units; no floats in the engine.

## 15. Out of scope for v1

Credit-card accounts and credit overspending; loan interest; age of money; cadences other
than monthly, weekly and yearly with frequency 1. (Target snooze moved into §13 on 2026-10-23.
Scheduled transactions arrived on 2026-10-23 without a rule here: an upcoming occurrence is not
a transaction and changes no number; once entered it is an ordinary row; data-model.md §4.)

## 16. Migration parity checks

The YNAB export (`GET /plans/{id}`) gives every month's `to_be_budgeted`, `income`,
`budgeted`, `activity` and per-category `budgeted`, `activity`, `balance`, plus goal fields.
The migration asserts, for every month of every plan:
1. `to_be_budgeted(m) = L(m)`: the API reports a month before later assignments are deducted;
   the screen shows `RTA = L − F` (§2), which the export does not carry. (2026-10-22: the API
   matched `L` in all 50 months of one real plan and all 11 of another.)
2. Per-category `balance` = our `available`; `budgeted` = our `assigned`; `activity` = ours.
   YNAB's month data also lists "Inflow: Ready to Assign" (activity = income, balance =
   cumulative income) and "Uncategorized" rows; map them, don't treat them as categories.
3. `month.budgeted` = Σ category `budgeted` and `month.activity` = Σ category `activity`
   excluding Inflow: RTA. A mismatch means a deleted category still carries history: recover
   it with a delta request and import it as a hidden category.
4. Every amount is a whole number of cents (milliunits divisible by 10).
5. For each month with Uncategorised activity, next month's Uncategorised `balance` and
   `to_be_budgeted` follow §3.
6. Loan accounts: Σ transactions = account balance; add one adjustment if YNAB's automatic
   interest made them differ.
7. Goal fields: `goal_under_funded` within ±1 cent of our `underfunded` and
   `goal_overall_funded` = our `funded + assigned(m)`, for months after each target's
   creation month and not in the future. For `balance` and `balance_by_date` targets compare
   `goal_overall_left` = `max(0, B − available)` instead: there YNAB's `goal_overall_funded`
   adds up the money assigned and is not reduced by spending from the category, while its
   `goal_overall_left` and `goal_percentage_complete` follow the balance, as our progress does
   (a real plan, 2026-10-26: all 33 months of its balance targets; the funded field differed
   only in the five months after a spend). Future months are never compared, so §13's Future
   months (YNAB's screens; its API counts the carry-in) cannot fail this check. Skip weekly
   targets' creation month (YNAB appears to count only occurrences after the creation date) and
   targets on the fix-up list.
Any failure is a bug in this document until proven otherwise.

## 17. Quick assign (write path)

Decided 2026-10-23, after YNAB's quick-budget options. Quick assign sets what is assigned to a
category in month `m` from that category's own last three months, for one category or for the
whole month at once. It writes ordinary assignments (§2): Ready to Assign takes the difference,
nothing is clamped, and an amount that over-assigns the month is written all the same; the month
then shows its negative RTA (Example 8). The modes from history never read targets: assigning
what a target asks is the Underfunded list's Assign all (§13). The one exception is Reduce
overfunding (below), which takes back what a category holds beyond its target.

For a category `c` and month `m`, with `m−1`, `m−2`, `m−3` the three calendar months before `m`
(a month before the budget's first month, or one with nothing in it, has assigned 0 and activity 0):
- `outflow(c, k)` = `max(0, −activity(c, k))`: what the month spent net of its refunds (§3); a
  month whose refunds outweigh its spending spent 0.
- **Assigned last month** = `assigned(c, m−1)`, whatever its sign.
- **Spent last month** = `outflow(c, m−1)`.
- **Average assigned** = `(assigned(c, m−1) + assigned(c, m−2) + assigned(c, m−3)) / 3`.
- **Average spent** = `(outflow(c, m−1) + outflow(c, m−2) + outflow(c, m−3)) / 3`, each month
  floored at 0 before the sum, so a month of refunds does not cancel another month's spending.
- **Reset to zero** = 0.

Divisions round half away from zero to the cent (§1, Example 44). The amount **replaces**
`assigned(c, m)`; it is not added to it.

**Reduce overfunding** (decided 2026-10-27, after YNAB's mode of that name; mode key
`reduce_overfunding`) is the one mode that reads targets, with §13's numbers for `m` as seen on
`today` (so Future months applies). It brings a category down to its target: whatever `m` holds
for the target beyond what the target asks, money carried in included, goes back to Ready to
Assign through `m`'s assignment. For a category `c` whose target applies in `m` (from its
`created_month` on) and is not snoozed in `m`, the **excess** is:
- `spending_monthly`, `spending_weekly`: `funded(c, m) + assigned(c, m) − T_m`, with §13's
  `funded`: a refill target's carry-in in the current month or an earlier one, so what earlier
  months left over comes back too; 0 for a set-aside target, which never counts carry-in, and 0
  for a refill target in a month after `current_month`, whose `T_m` that month's own assignment
  must hold (§13 Future months), so a pre-assignment up to `T_m` is never taken back.
- `spending_by_date`: `funded(m) + assigned(c, m) − T`: only what goes beyond the whole goal.
  Assigning more than the month's share is saving early, not overfunding.
- `balance`, `balance_by_date`: `available(c, m) − B`.

What goes back is `take = max(0, min(excess, available(c, k) for every month k from m on))`:
never more than the category still has in `m` or in any later month, since money taken from `m`
is missing from every month it would have carried into, so it never leaves the category overspent
then or later (a month that has already spent beyond its target gives back only what is left, and
available ends at 0; a later month that has already spent what `m` carried in keeps it). In a
month after `current_month` `take` is also at most `max(0, assigned(c, m))`: a future month's
assignment never goes below zero, as YNAB warns that a negative assigned amount in a future month
misbehaves. The new amount is `assigned(c, m) − take`: never an increase, so Ready to Assign only
gains. In the current month or an earlier one it may be negative, as YNAB's own Reduce
overfunding leaves it (its help: a negative assigned amount "in the present (or past) month" is
fine; §2 allows one, Example 9): a category that carried in more than its target asks gives the
surplus back through a negative assignment, and a category with nothing assigned in `m` can give
back too. A category with no target in `m` or with its target snoozed in `m` keeps its amount.
Scope, the result, the preview, the Undo and the months accepted are the other modes' (below).

Until 2026-11-01 `take` was at most `assigned(c, m)` and a category with nothing assigned kept its
amount, so a refill target that had carried in several months of its amount gave back only this
month's assignment and still held the rest; decided 2026-11-01: it should reduce to the target
(Example 56).

Scope. One category: any live category the person picks, a hidden one included; never Inflow:
Ready to Assign or Uncategorised, which take no assignment (§1). The whole month: every live
category of the budget except Inflow: Ready to Assign, hidden categories and the categories of
hidden groups; deleted categories are never touched. A category whose amount equals what it
already has is left alone (nothing written). Every category in scope changes in one transaction,
or none does. The result names each changed category with `before` and `after`; `total_before`
and `total_after` are Σ `assigned(c, m)` over the categories in scope, before and after.
Afterwards RTA(m) is §2's with the new amounts: `L(m)` falls by `total_after − total_before`,
`A(m)` is unchanged, so RTA(m) = `L′ − min(max(0, L′), max(0, A(m)))`.

The app previews every mode before anything is written (`total_after`, how many categories
change, RTA(m) afterwards, warning when that is negative) and offers an Undo that puts every
changed category back to its `before`. Reduce overfunding's preview also lists each category it
changes, `before` → `after`, and what returns to Ready to Assign; when nothing in the month is
overfunded the mode is shown but off, with the reason. A category's quick amounts tapped one at
a time follow the "+" of the Underfunded list: an increase Ready to Assign cannot cover goes
through "Cover €X from…" rather than over-assigning silently. Reduce overfunding is among them
only while that category has an excess.

**Example 46 — one category, every mode.** Fixture A plus 2027-02-06 Tesco −80.00 Groceries and
2027-02-12 SuperValu refund +12.00 Groceries; today 2027-03-15; nothing assigned in March.
Groceries: assigned Jan 300.00, Feb 300.00, Dec 2026 nothing (before the budget); activity Jan
−45.50, Feb −68.00. March's amounts: assigned last month 300.00; spent last month 68.00 (the
refund nets); average assigned (300.00 + 300.00 + 0) / 3 = 200.00; average spent (68.00 + 45.50
+ 0) / 3 = 37.8333 → 37.83. Before: Groceries carry-in 486.50, RTA(Mar) 1,520.00. Applied in
turn to Groceries in March:
- assigned last month: assigned 300.00, available 786.50, RTA(Mar) 1,220.00; changed Groceries
  0.00 → 300.00, totals 0.00 → 300.00. The same mode again changes nothing (changed is empty).
- spent last month: 68.00, available 554.50, RTA(Mar) 1,452.00.
- average assigned: 200.00, available 686.50, RTA(Mar) 1,320.00.
- average spent: 37.83, available 524.33, RTA(Mar) 1,482.17.
- reset to zero: 0.00, available 486.50, RTA(Mar) 1,520.00; changed Groceries 37.83 → 0.00.

**Example 47 — refunds outweigh spending.** Fixture A plus 2027-02-10 Restaurant refund +15.00
Eating Out; today 2027-03-15. Eating Out: assigned Jan 50.00, Feb nothing; activity Jan −80.00,
Feb +15.00 (Feb available 15.00). March's amounts: assigned last month 0.00; spent last month
0.00 (an inflow is no spending); average assigned 50.00 / 3 = 16.67; average spent (0 + 80.00 +
0) / 3 = 26.67, the refund month counting 0, not −15.00 (which would give 21.67). Spent last
month on Eating Out changes nothing (changed empty, totals 0.00 → 0.00); average spent then:
assigned 26.67, available 41.67 (carry-in 15.00), RTA(Mar) 1,493.33.

**Example 48 — a category new this month.** Fixture A plus a category Gifts added in March with
40.00 assigned to it in March; today 2027-03-15; RTA(Mar) 1,480.00. Gifts has no history, so
every amount is 0.00. Assigned last month on Gifts replaces the 40.00 with 0.00 (quick assign
sets, it does not add): changed Gifts 40.00 → 0.00, totals 40.00 → 0.00, RTA(Mar) 1,520.00.
Average spent on it then changes nothing.

**Example 49 — a three-month average over a month with nothing assigned (whole month).**
Fixture A plus 2027-03-02 Landlord −900.00 Rent; nothing assigned in March or April; today
2027-04-15; RTA(Apr) 1,520.00. Average assigned for the whole of April averages January,
February and March, March counting 0 for every category: Groceries (300.00 + 300.00 + 0) / 3 =
200.00, Rent (900.00 + 900.00 + 0) / 3 = 600.00, Eating Out 50.00 / 3 = 16.67, Fun 100.00 / 3 =
33.33; the six others 0.00, not written. Changed 4 categories, totals 0.00 → 850.00; RTA(Apr)
670.00 (and RTA(Mar) 670.00, A(Mar) being 850.00). Then average spent for the whole month:
Groceries 45.50 / 3 = 15.17, Rent (900.00 + 0 + 900.00) / 3 = 600.00 (already so: not written),
Eating Out 80.00 / 3 = 26.67, Fun 0.00; changed Groceries, Eating Out and Fun, totals 850.00 →
641.84; RTA(Apr) 878.16.

**Example 50 — the whole month over-assigns; hidden categories keep theirs.** Fixture A plus Feb
Vacation 400.00 and Mar Fun 25.00, with Fun hidden; today 2027-03-15. Before: L(Feb) 1,120.00,
RTA(Feb) 1,095.00 (A(Feb) 25.00), RTA(Mar) 1,095.00. Assigned last month for the whole of March:
Groceries 300.00, Rent 900.00, Vacation 400.00; Fun is hidden and keeps its 25.00 (February had
100.00); the others 0.00. Changed 3, totals 0.00 → 1,600.00. The month is over-assigned and
written anyway: assigned_total(Mar) 1,625.00; RTA(Mar) = L(Mar) = −505.00; RTA(Feb) 0.00 with
`over_assigned_months` [2027-03, 2027-04] (April, the month after today's, carries March's L).
Reset to zero for the whole month then: Groceries, Rent and Vacation 0.00 (changed 3, totals
1,600.00 → 0.00), Fun still 25.00, RTA(Mar) 1,095.00.

**Example 54 — reduce overfunding after a month that spent less.** Example 53: January spent
260.00 of Family's 270.00, so February (the current month, today 2027-02-15) carries in 10.00
and with its 270.00 assigned holds 280.00 for a 270.00 refill target that needs 260.00;
RTA(Feb) 980.00. Reduce overfunding's preview for February: Family 270.00 → 260.00, changed 1,
totals 1,570.00 → 1,560.00 (Groceries 300.00, Rent 900.00 and Fun 100.00 have no target and keep
theirs), RTA(Feb) afterwards 990.00. Applied to the whole of February: changed Family 270.00 →
260.00, totals 1,570.00 → 1,560.00; Family available 270.00, needed 260.00, underfunded 0.00,
progress 100, funded; RTA(Feb) 990.00, 10.00 more. The same again changes nothing, and the
preview then shows the mode off (changed 0).
Then March pre-assigned 270.00 (RTA(Feb) 720.00): March is a future month, where the target
needs its whole 270.00 (§13 Future months), so reduce overfunding on Family in March changes
nothing (totals 270.00 → 270.00), although March's carry-in of 270.00 and its 270.00 assigned
make 540.00 available. When March comes (today 2027-03-15) its carry-in counts: had February
spent nothing from Family, the 270.00 carried in would cover March (needed 0.00) and reduce
overfunding would take back all 270.00 (preview: Family 270.00 → 0.00, RTA(Mar) afterwards
990.00). With 2027-02-20 Dad −270.00 Family, March carries in 0.00, needs 270.00 and has 270.00
assigned: reduce overfunding for the whole of March changes nothing (totals 270.00 → 270.00);
RTA(Mar) 720.00.

**Example 55 — reduce overfunding across the target types; hidden and snoozed categories keep
theirs.** Fixture A plus targets created 2027-01: Groceries `spending_monthly` 250.00 set_aside;
Fun `spending_monthly` 60.00 set_aside; Eating Out `spending_monthly` 20.00 set_aside; Car
Insurance `spending_by_date` 1,200.00, due 2027-06, yearly, set_aside; Vacation
`spending_by_date` 500.00, due 2027-04, once, set_aside; Investing `balance` 300.00. Assigned in
January: Car Insurance 100.00, Vacation 200.00, Investing 350.00; in February: Car Insurance
300.00, Vacation 400.00, Investing 100.00, Eating Out 50.00. Fun's target is snoozed for February
and Eating Out is hidden; today 2027-02-15. Before: L(Jan) 100.00, RTA(Feb) 20.00. February:
- Groceries: assigned 300.00 against a set-aside 250.00 (its carry-in of 254.50 does not
  count): excess 50.00 → 250.00; available 504.50.
- Car Insurance: funded 100.00, months left 5, needed (1,200 − 100) / 5 = 220.00. The 300.00
  assigned is ahead of the month's share, but 100.00 + 300.00 is short of the 1,200.00 goal:
  excess 0, untouched (progress 33).
- Vacation: funded 200.00 plus 400.00 assigned is 600.00 against a 500.00 goal: excess 100.00 →
  300.00; needed (500 − 200) / 3 = 100.00, underfunded 0.00, progress 100, funded.
- Investing: available 450.00 against a 300.00 balance: excess 150.00, more than the 100.00
  assigned, so −50.00 (February is the current month); available 300.00, complete. (Before
  2026-11-01: 0.00, leaving 350.00.)
- Fun (60.00 set aside, 100.00 assigned) is snoozed, and Rent (900.00) has no target: untouched.
  Eating Out (20.00 set aside, 50.00 assigned, excess 30.00) is hidden.
Reduce overfunding for the whole of February: changed Groceries 300.00 → 250.00, Vacation 400.00
→ 300.00, Investing 100.00 → −50.00 (preview: changed 3, nonzero 6, totals 2,100.00 → 1,800.00,
RTA afterwards 320.00); RTA(Feb) 320.00. Then on Eating Out alone (a hidden category may be
chosen on its own): 50.00 → 20.00, available 20.00, RTA(Feb) 350.00.

**Example 56 — reduce overfunding brings a category down to its target.** Fixture A plus targets
created 2027-01: Fun `spending_monthly` 100.00 refill; Investing `balance` 200.00. Assigned in
January: Fun 350.00, Investing 300.00 (nothing spent from either); in March: Investing 50.00.
Today 2027-02-15. Before: L(Jan) 100.00, RTA(Jan) 0.00; L(Feb) 870.00, A(Feb) 50.00, RTA(Feb)
820.00. February:
- Fun: carry-in 350.00, assigned 100.00, available 450.00 for a 100.00 refill target (funded
  350.00, needed 0.00, funded): excess 350.00 + 100.00 − 100.00 = 350.00, all of it available, so
  100.00 → −250.00, which leaves 100.00, the target. (Before 2026-11-01: 0.00, leaving 350.00.)
- Investing: nothing assigned, available 300.00 against a 200.00 balance: excess 100.00, so 0.00 →
  −100.00, which leaves 200.00.
- Groceries and Rent have no target: untouched.
March is a future month: Investing carries in 300.00 and has 50.00 assigned (available 350.00),
excess 150.00, but a future month's assignment never goes below zero, so 50.00 → 0.00, not
−100.00 (preview for March: changed 1, totals 50.00 → 0.00, RTA afterwards 870.00); Fun asks for
its whole 100.00 there and has nothing assigned: untouched.
Reduce overfunding for the whole of February: changed Fun 100.00 → −250.00, Investing 0.00 →
−100.00 (preview: changed 2, nonzero 4, totals 1,300.00 → 850.00, RTA afterwards 1,270.00);
RTA(Feb) 1,270.00; Fun available 100.00, underfunded 0.00, progress 100, funded; Investing
available 200.00, complete; RTA(Mar) 1,270.00. The same again changes nothing.
Then Fun is set back to 100.00 in February (RTA(Feb) 920.00) and 2027-02-10 Cinema −180.00 Fun is
added: available 270.00, more spent than the target's 100.00. Reduce overfunding on Fun alone:
excess 350.00, but only 270.00 is left, so 100.00 → −170.00 and available 0.00, never overspent;
underfunded 0.00, funded; RTA(Feb) 1,190.00.
Separately, from the start of this example: with 2027-03-05 Cinema −400.00 Fun and today 2027-03-15,
February is a past month and March has spent 400.00 of the 450.00 February carried in (March
available 50.00). Reduce overfunding on Fun in February: excess 350.00, February has 450.00, but
March only 50.00, so 100.00 → 50.00, February available 400.00 and March 0.00, not −300.00.
