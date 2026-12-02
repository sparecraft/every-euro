---
name: monthly-review
description: A month's review of one Every Euro budget from the database. Covers the budget summary (income, assigned, activity, overspent, Ready to Assign), overspent and underfunded categories, uncategorised rows, for a shared budget whether each member's contributions arrived, bank sync and connection health, a reminder to check Cloudflare and Supabase usage, and three suggested moves. Use when the person asks for a monthly review, a month-end check, "how did we do in October", or whether the contributions to a shared budget came in.
---

# Monthly review

Read `docs/db-guide.md` §1–§4 first if this session has not. Placeholders like `:'budget_id'`,
`:'month'` (first of the month), `:'from'` (three months before it) and `:'today'` (today in
Dublin) are replaced with quoted values (db-guide §2.6).

Scope: one budget, the person's own or a shared one, from the first query below. Never look for,
ask for or guess another member's private budget. This skill only reads: the function calls go to
`every-euro-write` unless db-guide §8.4's check showed `every-euro` runs them (db-guide §2.7),
and it writes nothing. Moves are suggestions the person makes in the app.

## Steps

1. **Budget and month.** Ask if not given. Default month: the one just ended during the first
   week of a month, else the current one.

   ```sql
   select id, name, currency from public.budgets where not is_staging order by name;
   ```

2. **The summary**, this month and the one before (live numbers):

   ```sql
   select month, income, assigned_total, activity_total, overspent, rta, over_assigned_months
   from public.budget_months(:'budget_id', (:'month'::date - interval '1 month')::date, :'month', :'today')
   order by month;
   ```

   Overspending in a month lowers the *next* month's Ready to Assign, never its own
   (budget-rules.md §2); a non-empty `over_assigned_months` means a later month is
   over-assigned.

3. **Categories**: overspent, underfunded targets and the biggest spending:

   ```sql
   select coalesce(c.name, 'Uncategorised') as category, g.name as category_group, m.assigned, m.activity,
          m.available, m.underfunded, m.state
   from public.category_months(:'budget_id', :'month', :'month', :'today') m
   left join public.categories c on c.id = m.category_id
   left join public.category_groups g on g.id = c.group_id
   where m.month = :'month' and (m.available < 0 or m.underfunded > 0 or m.activity < 0)
   order by m.available, m.activity
   limit 60;
   ```

   And against the three months before, from the views (cheap):

   ```sql
   select category_name, month, activity
   from public.v_category_trends
   where budget_id = :'budget_id' and month between :'from' and :'month' and activity <> 0
   order by category_name, month
   limit 200;
   ```

4. **What is not done yet:** uncategorised rows of the month and the review list:

   ```sql
   select count(*) as rows, coalesce(sum(amount_budget), 0) as total
   from public.v_uncategorised
   where budget_id = :'budget_id' and month = :'month';
   ```

   ```sql
   select public.rules_health(:'budget_id', :'today') as rules;
   ```

5. **A shared budget: did every contribution arrive?** Skip for a budget with one member. Who the members
   are, then the inflows to Ready to Assign by payee for this month and the three before:

   ```sql
   select p.display_name
   from public.budget_members m join public.profiles p on p.user_id = m.user_id
   where m.budget_id = :'budget_id'
   order by p.display_name;
   ```

   ```sql
   select payee_name, month, transactions, total, first_date, last_date
   from public.v_contributions
   where budget_id = :'budget_id' and month between :'from' and :'month'
   order by payee_name, month;
   ```

   A contributor is a payee with an inflow in at least two of the three earlier months, usually
   named after a member. For each: arrived this month (date and amount), arrived with a
   different amount than usual, or missing. Before the month is over, "missing" means "not yet":
   give the date it came in the earlier months. Never conclude from rows of a personal budget.

6. **Bank sync and connections:**

   ```sql
   select s.h -> 'duplicate_count' as duplicates, s.h -> 'two_bank_id_count' as two_bank_ids
   from public.sync_health(:'budget_id') as s(h);
   ```

   ```sql
   select aspsp_name, feed_name, account_name, status, days_to_expiry, last_success_at, last_error_code,
          waiting_rows, open_alerts
   from public.v_connection_health(:'today')
   where budget_id = :'budget_id' or budget_id is null
   order by aspsp_name, feed_name;
   ```

   Flag: a status other than `active`, `days_to_expiry` of 14 or less (Settings → Bank
   connections → Renew access), `last_success_at` more than a day old, an error code, waiting
   rows, open alerts, any duplicate group (look at its `sources` before calling it a duplicate:
   two coffees on a day are two rows).

7. **Usage, checked by the person.** Claude cannot see either dashboard; ask the person to look
   and, if they like, tell you the numbers:
   - Cloudflare → Workers & Pages → your Worker → Metrics: requests that ran the Worker (of
     100,000 a day; serving the app's files is free and unlimited) and the cron's last runs.
   - Supabase → your project → Usage: Edge Function invocations (of 500,000), egress (of
     5 GB), database size (of 500 MB).

8. **Three moves.** From steps 2–6, the three that matter most, each concrete and doable in the
   app, for example:
   - cover an overspent category: "Move €45.50 to Groceries from Fun (available €80.00)" or from
     Ready to Assign when it is positive; for a past month the overspending already came out of
     this month's Ready to Assign, so cover the current month;
   - fund the most underfunded target: "Assign €120.00 to Car Insurance (due March)";
   - one clean-up: a rule for a payee in `payees_without_default` (offer the
     `categorise-new-transactions` skill), renewing a connection close to expiry, or asking
     about a missing contribution.
   Never more than three; never a move between budgets.

## What to show the person

A short report, in this order: the summary line (income, assigned, activity, overspent, Ready to
Assign, in euros); overspent categories and underfunded targets (a small table); uncategorised
rows and the review list count; for a shared budget, one line per contributor (arrived, different, or
not yet); sync and connection status, only what needs attention; the usage reminder; the three
moves as a numbered list. Amounts in euros with two decimals; no row-level detail unless asked.
