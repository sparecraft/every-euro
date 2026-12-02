---
name: reconcile-help
description: Help reconcile one Every Euro account against the bank. Compares the account's cleared or working balance with the balance the bank feed reports, lists the uncleared and pending rows, looks for the rows that explain a difference, and says what adjustment the app's Reconcile sheet would write. Use when the person asks why an account does not match the bank, wants to reconcile, or sees a difference in the Reconcile sheet.
---

# Reconcile help

Read `docs/db-guide.md` §1–§4 first if this session has not. Placeholders like `:'budget_id'`,
`:'account_id'`, `:'today'` (today in Dublin) and `:'through'` are replaced with quoted values
(db-guide §2.6).

Scope: an account of the person's own budget or of a shared one, from the queries below. Never
look for, ask for or guess another member's private budget. This skill only reads (function calls go to
`every-euro-write` unless db-guide §8.4 showed `every-euro` runs them). Claude cannot reconcile:
`reconcile_account()` is the app's, in the register's Reconcile sheet (budget-rules.md §8).

## Steps

1. **Budget and account.** Ask if not given:

   ```sql
   select a.id, b.name as budget, a.name, a.kind, a.currency, a.on_budget
   from public.accounts a join public.budgets b on b.id = a.budget_id
   where not b.is_staging and a.closed_at is null
   order by b.name, a.on_budget desc, a.name;
   ```

2. **The bank's balance**, when a feed is linked (the person may give one from their banking
   app instead):

   ```sql
   select aspsp_name, feed_name, balance_amount, balance_type, balance_date, last_success_at, status
   from public.v_connection_health(:'today')
   where account_id = :'account_id';
   ```

   Which Every Euro balance to compare it with (as the Reconcile sheet does, bank-sync.md §12):
   - a booked type, `CLBD` or `ITBD`: the **cleared** balance through `balance_date`;
   - `OPBD` or `PRCD` (opening, previous closing): the cleared balance through the day before;
   - an available or expected type (`CLAV`, `ITAV`, `FWAV`, `XPCD`), which counts the bank's
     pending payments: the **working** balance (uncleared rows included) through `balance_date`.
   `:'through'` is that date (never after today).

3. **Every Euro's balance on that date:**

   ```sql
   select account_name, currency, cleared_balance, working_balance
   from public.account_balances(:'budget_id', :'through')
   where account_id = :'account_id';
   ```

   The difference is bank − Every Euro, in the account's currency.

4. **The rows that might explain it:** uncleared and pending rows, newest first, and recent
   cleared rows since the bank's date:

   ```sql
   select id, date, bank_date, payee_name, amount, cleared, bank_status, import_source, approved
   from public.v_transactions
   where budget_id = :'budget_id' and account_id = :'account_id'
     and (cleared = 'uncleared' or bank_status = 'pending' or date > :'through')
   order by date desc
   limit 100;
   ```

   And possible duplicates in the account:

   ```sql
   select d -> 'date' as date, d -> 'amount' as amount, d -> 'count' as rows, d -> 'sources' as sources
   from public.sync_health(:'budget_id') as s(h), jsonb_array_elements(s.h -> 'duplicates') as d
   where d ->> 'account_id' = :'account_id'
   limit 20;
   ```

5. **Explain the difference.** In order of likelihood:
   - rows that cleared at the bank but not here (their sum equals the difference): the person
     marks them cleared in the register;
   - a pending row the bank dropped or settled for another amount (`pending_stale`,
     `bank_amount_changed` on the review list);
   - a duplicate (step 4's groups, after checking the rows really are one payment);
   - a missing row (a fee, interest, a card payment the feed has not delivered yet): compare with
     the bank's list for the days around `balance_date`;
   - for a foreign-currency account, the difference is in that currency; the budget-currency
     value follows the rates (budget-rules.md §12).
   Name the rows (date, payee, amount) that would close the gap; never assume.

6. **The adjustment.** What remains after the person has fixed what they agree with is what the
   Reconcile sheet writes: in the account's register, Reconcile → "Use the bank balance" fills in
   today's cleared balance plus the difference, and "Reconcile to this balance" writes a
   reconciliation adjustment for exactly that amount (Inflow: Ready to Assign on-budget, no
   category off-budget) and marks the cleared rows reconciled. A row can be marked cleared in the
   register by its cleared toggle first. For an off-budget account, "Update value" writes a
   Manual Balance Adjustment instead (budget-rules.md §9).

## What to show the person

A three-line comparison (the bank's balance with its type and date; Every Euro's cleared or
working balance through the same date; the difference), the rows that could explain it (a short
table: date, payee, amount, why), and the adjustment the Reconcile sheet would write if nothing
else is fixed, with the exact taps in the app. Amounts in the account's currency.
