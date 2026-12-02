# Querying Every Euro from Claude Code

How a Claude Code session reads the database and makes the few changes it may make, and how
each person sets up the connection. Status: **M5, 2026-10-22.** Readers: every member's agent
session (start here before any query), and each member when they set up (§8). The
project skills in `.claude/skills/` build on this file. Every SQL block here and in the skills
runs in CI as `claude_m1` on synthetic data (`engine/tests/claude-docs.test.ts`), so a
block that stops working fails the build.

## 1. Who you are in the database

- You are logged in as one Postgres role: `claude_m1` in member 1's sessions, `claude_m2` in
  member 2's, up to `claude_m4` (`select session_user` says which). The database knows the
  person from that role (`profiles.claude_role`), never from anything a query sets.
- Row-level security shows you the budgets that person belongs to: their own and the shared
  ones, and nothing of another member's private budget (not its rows, totals, payees or audit entries)
  unless that member made them a member of it (data-model.md §3, "Privacy outcome"). Only
  the budgets the first query below lists exist for you: never try to read another, never ask
  for its id, never guess one. If the person asks about another member's budget, say it is
  not visible to this session.
- Everything is read only, except fourteen audited functions (§5): eight for rows, payees, rules
  and transfers, and six for categories and groups (2026-10-25). Assignments, amounts, dates,
  accounts, deleting rows, splits, imports, reconciliation and memberships are the app's.
- Limits on the role: statements stop after 30 s, an idle open transaction after 60 s, and at
  most 2 connections (the two MCP servers of §8). Supabase's free plan allows 5 GB of egress a
  month for everything, the app and the bank sync included (§9).

The first query of a session:

```sql
select id, name, currency, first_month, is_staging
from public.budgets
order by is_staging, name;
```

`is_staging` budgets are YNAB migration test loads ("(staging)" in the app): leave them out of
analysis unless the person asks for them.

## 2. How to query

1. **Start from `v_transactions`**, or from the view made for the question (§3), always with
   `budget_id = :'budget_id'`, a date range, named columns and a `limit` (read at most a few
   hundred rows; aggregate in SQL rather than reading rows to count them).
2. **Never `select *` without a `limit`**, and never `select *` from `v_transactions` at all:
   its `lines` and `source_ref` columns are JSON and add up.
3. **Money is `bigint` cents.** `amount` is in the account's currency, `amount_budget` in the
   budget's (EUR). Outflows are negative. Show euros to the person with two decimals
   (`-4550` is −€45.50); sum `amount_budget` when accounts mix currencies.
4. **Dates are `date`, Europe/Dublin, no time of day.** A month is its first day
   (`'2026-10-01'`). Today is `(now() at time zone 'Europe/Dublin')::date`; the engine functions
   take it explicitly as `p_today`.
5. **Categories.** Uncategorised is `category_id is null`, not a row. "Inflow: Ready to Assign"
   is the category with `is_inflow`. A split parent carries no category (its `lines` do); a
   transfer between two on-budget accounts has none (`role = 'transfer'`).
6. **Placeholders** in this guide and the skills are psql-style: replace `:'budget_id'`,
   `:'month'`, `:'today'`, `:'txn_id'` and the like with a quoted literal
   (`'1b9d6bcd-…'`, `'2026-10-01'`). Ids come from earlier queries, never from memory.
7. **Which server** (§8): plain `select`s on views and tables go to `every-euro` (read only,
   no permission prompt). A statement that calls an Every Euro function, the read functions of
   §4 included, goes to `every-euro-write` unless §8.4's check showed that `every-euro` runs
   them; the writers of §5 always go to `every-euro-write`, which asks the person each time.

A typical first look at a month:

```sql
select date, account_name, payee_name, category_name, role, amount_budget, approved, memo
from public.v_transactions
where budget_id = :'budget_id' and date >= :'month' and date < (:'month'::date + interval '1 month')
order by date desc, created_at desc
limit 100;
```

## 3. Views

All views are `security_invoker`, so you see what the person sees; each carries `budget_id`
and `budget_name`. Filter on `budget_id` first.

**`v_transactions`**: the register, one row per live transaction: account, payee, category,
`role` (income, activity, uncategorised, transfer, off_budget; null for a split), the transfer
partner account, split `lines` as JSON, the bank's raw fields (`bank_payee_raw`, `bank_memo`,
`bank_date`, `bank_status`), `import_source`, `needs_review`, `version`, `source_ref` and
`auto_approved` (approved by a payee rule rather than a person).
- What did we spend at Tesco since August?
- Which rows from the bank this week are still unapproved?
- Which rows did the rules approve on their own this month?

```sql
select date, payee_name, category_name, amount_budget, auto_approved, source_ref ->> 'rule' as rule
from public.v_transactions
where budget_id = :'budget_id' and date >= :'month' and approved
order by date desc
limit 50;
```

**`v_budget_lines`**: what the engine counts: every live non-split transaction and every split
line, with `month`, `role` and the transfer partner. Filter by `budget_id` and `month` (any
other filter still computes the whole budget first).
- How much of October's activity sits in split lines?
- Which lines are uncategorised once splits are opened up?
- What did each category spend in a month, splits included?

```sql
select category_name, sum(amount_budget) as activity, count(*) as lines
from public.v_budget_lines
where budget_id = :'budget_id' and month = :'month' and role = 'activity'
group by category_name
order by activity
limit 50;
```

**`v_review`**: the review list (bank-sync.md §12), one row per item: `unapproved`,
`uncategorised`, `needs_review` (`detail`: transfer_ambiguous, possible_duplicate,
bank_reverted, bank_amount_changed), `pending_stale`, `held_row` (`ref_id` is the bank row,
`detail` the reason), `unmapped_bank_account` (no budget), `alert`, and `payee_merge`
(2026-10-24: two payees that look alike, with no transaction: `payee_name` would join `detail`,
`payee_id`, `other_payee_id` and `similarity` say which and how close; merging or keeping them
apart is the person's, in the app, never Claude's). A transaction can appear under several
items. `category_name` is the suggested category and `rule` says why: a rule's pattern, the
learned default, or (2026-10-24, bank-sync.md §6 "Categories from history") a signal: `refund`
(the purchase it reverses), `amount_band` (the payee's amounts for that category), `history`
(the payee's recent approved rows) or `mcc` (the bank's merchant code), with `confidence` (0 to
1). When history could not decide, the row has no category and `suggestions` holds the top two
`[{category_id, confidence}]`: offer them to the person, then `set_category()` on their word.
- What is waiting for us on the review list?
- Which uncategorised rows have a suggested category already?
- Are there bank rows held back, and why?

```sql
select item, count(*) as items, count(distinct transaction_id) as transactions
from public.v_review
where budget_id = :'budget_id'
group by item
order by item;
```

The look-alike payees, and the bank texts each one already answers to:

```sql
select r.payee_name as payee, r.detail as looks_like, r.similarity, r.date as proposed,
       (select string_agg(k.key, ', ' order by k.key) from public.payee_keys k
        where k.payee_id = r.payee_id and k.kind = 'name') as its_texts
from public.v_review r
where r.budget_id = :'budget_id' and r.item = 'payee_merge'
order by r.similarity desc, r.payee_name
limit 20;
```

What history suggested for the waiting rows, least sure first:

```sql
select r.date, r.payee_name, r.amount_budget, r.category_name, r.rule, r.confidence,
       (select string_agg(c.name || ' ' || (s ->> 'confidence'), ', ')
        from jsonb_array_elements(r.suggestions) s
        join public.categories c on c.id = (s ->> 'category_id')::uuid) as could_be
from public.v_review r
where r.budget_id = :'budget_id' and r.item in ('unapproved', 'uncategorised')
order by r.confidence nulls first, r.date
limit 50;
```

**`v_uncategorised`**: rows and split lines in on-budget accounts with no category and no
on-budget transfer partner: what `set_category()` fixes (`line_id` set for a split line).
- How many rows are uncategorised in October?
- Which payees leave the most rows uncategorised?
- Is any uncategorised row older than a month?

**`v_unapproved`**: live transactions not yet approved, with names and `needs_review`.
Approval changes no number.
- How many rows still need approval?
- Are the unapproved rows all from the bank feed, or typed in?
- What is the oldest unapproved row?

**`v_month_summary`**: last night's `budget_months()` for 13 months back and 2 ahead: income,
assigned, activity, overspent, `l`, `a`, `f`, `rta`, `over_assigned_months`, `refreshed_at`.
Cheap; for today's numbers call `budget_months()`.
- What was Ready to Assign at the end of each month this year?
- In which months did we overspend?
- How did income compare with assigned over the last six months?

```sql
select month, income, assigned_total, activity_total, overspent, rta, refreshed_at
from public.v_month_summary
where budget_id = :'budget_id' and month between :'from' and :'to'
order by month;
```

**`v_category_trends`**: assigned and activity per category per month (no rollover; available
is `category_months()`), with `group_name` and `hidden`.
- How has Groceries spending moved over the last year?
- Which categories get assigned money but never spend it?
- What did Eating Out average per month this year?

```sql
select month, category_name, assigned, activity
from public.v_category_trends
where budget_id = :'budget_id' and month between :'from' and :'to'
order by category_name, month
limit 200;
```

**`v_payee_monthly`**: per payee and month in on-budget accounts: `transactions`, `outflow`,
`inflow`, `net` (budget currency; on-budget transfers left out).
- Who are our ten biggest payees this year?
- Did the electricity bill go up after the summer?
- How many times a month do we order food?

```sql
select payee_name, sum(outflow) as outflow, sum(transactions) as transactions
from public.v_payee_monthly
where budget_id = :'budget_id' and month between :'from' and :'to'
group by payee_name
order by outflow
limit 10;
```

**`v_contributions`**: money arriving in Ready to Assign per month and payee (rows and split
lines categorised Inflow: Ready to Assign, kind normal: starting balances and adjustments
excluded): `transactions`, `total`, `first_date`, `last_date`. In a shared budget these are the
members' contributions, under the payee names their transfers carry (budget-rules.md
Example 26).
- Did every contribution to Household arrive this month?
- Has a contribution changed size compared with the last three months?
- What income arrived in the personal budget in October, by source?

```sql
select month, payee_name, transactions, total, first_date, last_date
from public.v_contributions
where budget_id = :'budget_id' and month between (:'month'::date - interval '3 months')::date and :'month'
order by payee_name, month;
```

**`v_net_worth`**: every account's balance: native, budget currency at historical rates, and
for a foreign account the indicative value at the latest ECB rate with the unrealised
difference (information only, never in the budget).
- What is our net worth across on- and off-budget accounts?
- What is the USD account worth at today's rate?
- How much of the total sits in off-budget investments?

**`v_net_worth_monthly`** (2026-10-23): each account's balance at the end of every month,
`balance_native` and `balance_budget` (budget currency at historical rates, as `v_net_worth`),
from its first transaction to the current month, carried through empty months; closed accounts
included and marked `closed`. Sum it per month for net worth; positive balances are assets,
negative ones debts.
- How did our net worth move over the last twelve months?
- When did the car loan drop below €10,000?
- How much of the change this year came from the off-budget investments?

```sql
select month, sum(balance_budget) filter (where balance_budget > 0) as assets,
       sum(balance_budget) filter (where balance_budget < 0) as debts,
       sum(balance_budget) as net_worth
from public.v_net_worth_monthly
where budget_id = :'budget_id' and month between :'from' and :'to'
group by month
order by month;
```

**`v_scheduled`** (2026-10-23): the scheduled transactions, one row per schedule, with the
account, payee, the other account of a transfer and the category by name; `amount` signed in the
account's currency (`account_currency`), `frequency`, `next_date` (the next occurrence),
`day_of_month` (the day a monthly one aims for), `paused`. An upcoming occurrence is not a
transaction: it is in no budget number until the nightly run enters it (`import_source =
'scheduled'` on the row, `source_ref ->> 'scheduled_id'`). Claude reads them and changes none.
- Which bills come out in the next two weeks?
- What does Household pay by standing order each month?
- Which schedules are paused?

```sql
select next_date, payee_name, transfer_account_name, category_name, account_name, amount, frequency, paused
from public.v_scheduled
where budget_id = :'budget_id' and next_date <= (:'today'::date + 14)
order by next_date
limit 50;
```

**`v_audit`**: who changed what: `actor` (`user:<id>`, `claude:<role>`, `service:<job>`,
`db:<role>`) with `actor_name`, `table_name`, `action`, `row_key`, and only the changed keys in
`old` and `new` on an update; rows with the same `xact` were one request.
- Who moved money out of Groceries last week?
- What did Claude change today?
- Who approved this row, and when?

```sql
select at, actor, actor_name, table_name, action, row_key, new
from public.v_audit
where budget_id = :'budget_id' and actor like 'claude:%' and at > now() - interval '7 days'
order by at desc
limit 50;
```

## 4. Functions you can call that only read

**`budget_months(p_budget, p_from, p_to, p_today)`** → per month `income`, `assigned_total`,
`activity_total`, `overspent`, `l`, `a`, `f`, `rta`, `over_assigned_months` (budget-rules.md
§2). The three-argument form uses today in Dublin.
- What is Ready to Assign right now?
- Is a later month over-assigned?
- How much did we overspend last month, carried into this one?

```sql
select month, income, assigned_total, activity_total, overspent, rta, over_assigned_months
from public.budget_months(:'budget_id', :'month', :'month', :'today');
```

**`category_months(p_budget, p_from, p_to, p_today)`** → per category (null = Uncategorised)
and month: `carry_in`, `assigned`, `activity`, `available`, and with a target `needed`,
`underfunded`, `progress`, `state` (funded, underfunded, on_track, complete, overdue, or
snoozed: the person snoozed the target for that month, so it asks for nothing and `underfunded`
is 0), `target_amount`, `funded`, `due_month`, `months_left` (budget-rules.md §3, §13). Sum
`underfunded` for what the month's targets still want; a snoozed one is already left out. In a
month after today's, a monthly or weekly refill target ignores what is carried in and asks for
its whole amount until that month has it assigned (§13 Future months), so next month's
underfunded total includes every such target the person has not pre-assigned.
- Which categories are overspent this month?
- Which targets are underfunded, and by how much?
- How much is available in Vacation?

```sql
select c.name as category, g.name as category_group, m.assigned, m.activity, m.available, m.underfunded, m.state
from public.category_months(:'budget_id', :'month', :'month', :'today') m
left join public.categories c on c.id = m.category_id
left join public.category_groups g on g.id = c.group_id
where m.month = :'month'
order by m.available
limit 100;
```

**`account_balances(p_budget, p_as_of)`** → per account `balance_native`, `balance_budget`,
`cleared_balance` and `working_balance` through `p_as_of` (account currency).
- What is the cleared balance of the joint account?
- How much is uncleared in the current account?
- What did each account hold at the end of September?

```sql
select account_name, on_budget, currency, closed, cleared_balance, working_balance, balance_budget
from public.account_balances(:'budget_id', :'today')
order by on_budget desc, account_name;
```

**`rules_health(p_budget, p_today)`** → jsonb for the month of `p_today`: `auto_approved`,
`imported`, `needs_human` (transactions on the review list) with `unapproved`,
`uncategorised`, `needs_review`, `pending_stale`, and `payees_without_default` (the five payees
of the last 90 days' imports with no learned category and no rule); 2026-10-24: `suggested`
(this month's imported rows by signal, how many were approved, how many carry suggestions, how
many a person corrected).
- How many rows needed a person this month?
- Which payees would a rule help most?
- How much did the rules approve on their own?

```sql
select public.rules_health(:'budget_id', :'today');
```

**`sync_health(p_budget)`** → jsonb: `duplicates` ((account, date, amount) groups with more than
one live row, with sources and ids; two coffees on a day show too), `two_bank_ids` (rows two
Enable Banking references point to), and their counts. At most 100 of each.
- Did the bank sync create duplicates?
- Is a row claimed by two bank references?
- Are the duplicates CSV-then-bank, or bank-only?

```sql
select s.h -> 'duplicate_count' as duplicates, s.h -> 'two_bank_id_count' as two_bank_ids,
       s.h -> 'duplicates' -> 0 as latest_group
from public.sync_health(:'budget_id') as s(h);
```

**`v_connection_health(p_today)`** (a function despite its name) → per bank feed you may see:
`owner_name`, `aspsp_name`, `status`, `valid_until`, `days_to_expiry`, `last_success_at`,
`last_error_code`, `feed_name`, `iban_masked`, `currency`, `last_booked_date`, the bank balance
(`balance_amount`, `balance_type`, `balance_date`), the linked `account_id`, `account_name`,
`budget_id`, `budget_name`, `waiting_rows` and `open_alerts`. Your own connections' feeds, and
another member's only where linked into a budget you share.
- When does the bank access need renewing?
- Did last night's sync succeed for every feed?
- What balance does the bank report for the joint account?

```sql
select aspsp_name, feed_name, budget_name, account_name, status, days_to_expiry, last_success_at,
       last_error_code, balance_amount, balance_type, balance_date, waiting_rows, open_alerts
from public.v_connection_health(:'today')
order by aspsp_name, feed_name;
```

**`transfer_candidates(p_txn)`** → booked rows in other accounts of the same budget and
currency, opposite amount, bank date within ±3 days, not yet in a transfer; closest first.
- Is this €200 out of the current account the top-up into Revolut?
- Which row is the other side of this ambiguous transfer?
- Does this payment have a twin in the savings account?

**`transfer_partners(p_txn [, p_amount, p_date])`** (2026-10-25) → wider than `transfer_candidates`:
the rows the app's "Transfer to/from" payee offers. Any live plain row in another open account
of the budget, same currency, opposite amount, ±4 days, pending and hand-typed rows included,
with its category, `pending` and `from_bank` (a bank feed or CSV row, pending too, or a YNAB
row YNAB had from the bank); it works for a row typed by hand too. `p_amount` and `p_date` ask
about another amount or date than the row's.
- Is there anything at all in Revolut this €150 could be the other side of?
- Which side of this pair came from the bank?
- Is the other side still pending?

**`fx_transfer_candidates(p_txn)`** → the same for a cross-currency transfer: other open
accounts of the budget in another currency, opposite way, ±3 days, closest budget-currency
value first, at most 20.
- Which USD row is the other side of this EUR transfer?
- Did the conversion to dollars land on the same day?
- Is there any dollar inflow matching this outflow?

```sql
select id, date, account_name, payee_name, amount, amount_budget
from public.transfer_candidates(:'txn_id')
union all
select id, date, account_name, payee_name, amount, amount_budget
from public.fx_transfer_candidates(:'txn_id');
```

**`normalise_payee(p_raw)`** → the clean form of a raw bank payee (bank prefixes, card
fragments, dates and references dropped) that pending rows and twin matching compare. Pure: try
it on any text. Since 2026-10-24 an imported row finds or names its payee another way
(bank-sync.md §5 "Payee identity": the other side's account, learned keys, likeness), with the
private `payee_key()`; the row's `source_ref ->> 'payee_match'` says how, and `payee_keys`
(§6) holds what was learned.
- What would the bank text look like without its prefixes and references?
- Would a prefix rule catch both spellings?
- Do two bank texts clean up to the same words?

```sql
select public.normalise_payee(:'raw') as payee;
```

## 5. Writing: Claude's functions

Claude changes data only through these, on `every-euro-write`. Each is `security definer`,
checks that every row belongs to one of the person's budgets, and is recorded in the audit log
as `claude:<role>` (`v_audit`, §3). The routine:

1. Read, then **propose** the changes to the person as a short table (row, payee, amount,
   from → to, why), and wait for a yes. Never write on your own initiative.
2. Write in as few statements as possible (one per kind of change), on `every-euro-write`.
3. Check: re-read the rows, and `v_audit` for `actor = 'claude:' || session_user`.
4. Report what changed, in counts, and what still needs a person in the app.

| Function | Effect | Example requests |
|---|---|---|
| `set_category(p_row, p_category)` | categorise a transaction or a split line (`line_id`); null clears; refused off-budget, on split parents and on-budget transfers. A change away from a signal's category is recorded as a correction (`category_corrections`), which history then weighs three times | "Put the Tesco rows under Groceries"; "Uncategorise that refund"; "Categorise the second line of the Amazon split as Household" |
| `set_payee(p_txn, p_name)` | rename a row's payee, creating the payee if new; the bank account and text the row came with then land on the new payee next time (2026-10-24) | "Call these 'Dublin Bus'"; "Merge 'TESCO STORES' into Tesco on these rows"; "Clear the payee on the transfer fee" |
| `set_memo(p_txn, p_memo)` | set or clear the memo | "Note 'birthday present' on the Arnotts row"; "Clear the memos the import left"; "Mark the deposit 'refundable'" |
| `approve(p_ids)` | accept rows as they are; teaches the payee's default category. **Claude's approval clears only `transfer_ambiguous`** (saying "not a transfer"); `bank_reverted`, `bank_amount_changed` and `possible_duplicate` stay for a person | "Approve everything you categorised"; "These five are fine, approve them"; "That one is not a transfer, approve it" |
| `add_payee_alias(p_budget, p_pattern, p_kind, p_payee, p_category, p_auto_approve)` | a rule on the raw bank payee (`exact`, `prefix`, `regex`): payee, optional category, optional approval at import; replaces a rule with the same kind and pattern | "Always call 'TESCO STORES 3297' Tesco, Groceries"; "Rule: anything starting 'SPOTIFY' is Subscriptions, auto-approve"; "Make a rule for the Luas top-ups" |
| `apply_rules(p_budget)` | re-runs the rules over unapproved imported rows: rules set payee, category and approval; otherwise an uncategorised row takes what history suggests (2026-10-24) or the payee's learned default, and a row its history backs at 0.9 or more is approved. Returns rows changed | "Apply the new rule to what is waiting"; "Run the rules again"; "Let the rules do the obvious first" |
| `link_transfer(p_a, p_b)` | link two plain rows of one budget as a transfer (equal and opposite in one currency; opposite signs across currencies); clears `transfer_ambiguous` | "Link the €200 out of AIB with the €200 into Revolut"; "These two are the savings transfer"; "Pair the EUR outflow with the USD inflow" |
| `unlink_transfer(p_transfer)` | undo a transfer: both sides become plain rows (on-budget sides Uncategorised). Both stay: a side only the transfer made (no bank reference, not from a CSV, `import_source` `manual`, `scheduled` or `ynab`) is money that never moved, so tell the person to delete it in the app, or to end the transfer there instead (choosing an ordinary payee removes such a side, bank-sync.md §7) | "That was not a transfer, it was rent"; "Unlink the wrong pair"; "Split these two apart again" |

Examples (each id from an earlier read):

```sql
-- every-euro-write, after the person agreed
select public.set_category(x.id, :'category_id')
from unnest(array[:'txn_id']::uuid[]) as x(id);
```

```sql
-- every-euro-write, after the person agreed
select public.approve(array[:'txn_id']::uuid[]) as approved;
```

```sql
-- every-euro-write, after the person agreed
select public.add_payee_alias(:'budget_id', :'pattern', 'exact', :'payee', :'category_id', false) as rule_id;
```

```sql
-- every-euro-write, after the person agreed
select public.apply_rules(:'budget_id') as rows_changed;
```

```sql
-- every-euro-write, after the person agreed
select public.link_transfer(:'txn_id', :'other_txn_id') as transfer_id;
```

```sql
-- every-euro-write, after the person agreed
select public.set_payee(:'txn_id', :'payee') as payee_id;
select public.set_memo(:'txn_id', 'checked with the receipt');
select public.unlink_transfer(:'transfer_id');
```

### 5.1 Categories and groups (2026-10-25)

What the person changes on the budget screen's category list, through the writers behind it and
two that add (migration `20261025100000`): new groups and categories, names, order, groups,
hiding, and merging one into another. The routine above holds. A restructure is many changes: propose them all in one
table (today's name, new name, group, hidden, merged into), and after the yes write them in this
order: new groups and categories, renames and moves, hides, merges last. A rename keeps the
category's id, so its rows, assignments, target and history stay with it; prefer it to a new
category plus a merge when the person means the same thing under a new name.

| Function | Effect | Example requests |
|---|---|---|
| `add_category_group(p_budget, p_name, p_sort_order)` | a new group; the name trimmed, 1–100 characters, not a live group's of the budget in any case (23505); null order puts it last. Returns the id | "Add a group for the car"; "Start a 'Giving' group"; "A group for the house move, at the bottom" |
| `add_category(p_group, p_name, p_sort_order)` | a new spending category in a live group of the budget; the name not a live category's of the budget in any case, hidden ones included (23505: show that one again instead); null order puts it last in the group. Returns the id | "Add Car insurance under Car"; "A new category for the gym"; "Create 'Gifts' in Giving" |
| `update_category_group(p_group, p_name, p_sort_order, p_hidden)` | rename, reorder, hide or show a group; a null argument keeps that field | "Call Everyday 'Daily spending'"; "Hide the Wedding group"; "Put Bills first" |
| `update_category(p_category, p_name, p_group, p_sort_order, p_hidden)` | rename, move to another live group of the budget, reorder, hide or show a category; null keeps a field; never Inflow: Ready to Assign | "Rename Eating Out to Restaurants"; "Move Netflix to Subscriptions"; "Hide the old Phone category" |
| `delete_category_group(p_group, p_move_to)` | deletes a group; one that still holds categories needs `p_move_to`, another live group of the budget, which takes them (after its own, in order). Changes no number | "Fold Fun Money into Everyday"; "Remove the empty Travel 2025 group"; "Merge the two bills groups" |
| `delete_category(p_category, p_move_to)` | **a merge** (budget-rules.md §10): every live row and split line of the category moves to `p_move_to` (a live spending category of the budget), each month's assignment is added to that one's (Ready to Assign does not change), payee defaults and rules follow, the category's target is removed, and the category is deleted. An empty category needs no `p_move_to`. Returns the counts moved | "Merge Coffee into Eating out"; "Fold Phone into Bills"; "Delete Holiday 2024, its rows go to Travel" |

**A merge cannot be undone.** Nothing but the audit log records which rows, lines and
assignments came from the merged category, and no function puts them back. So before proposing
a merge, read what it would move with the query below and show it to the person as its own table
(category, merged into, rows, split lines, months assigned, total assigned, payee defaults,
rules, target removed), say that it cannot be undone, and wait for a yes to that table. When the
person wants the old history kept apart, propose hiding the category instead. A group's merge
moves only categories and changes no number; a new group can take them back.

Inflow: Ready to Assign is never renamed, hidden, moved, deleted or merged into: the functions
refuse (22023, 23514), and `add_category` never makes a second one.

```sql
-- what merging :'category_id' would move (read only)
select c.name,
       (select count(*) from public.transactions t
        where t.category_id = c.id and t.deleted_at is null)::int as rows,
       (select count(*) from public.transaction_lines l join public.transactions t on t.id = l.transaction_id
        where l.category_id = c.id and t.deleted_at is null)::int as split_lines,
       (select count(*) from public.assignments a where a.category_id = c.id and a.amount <> 0)::int as months_assigned,
       (select coalesce(sum(a.amount), 0) from public.assignments a where a.category_id = c.id)::bigint as assigned_total,
       (select count(*) from public.payees p where p.default_category_id = c.id)::int as payee_defaults,
       (select count(*) from public.payee_aliases r where r.category_id = c.id)::int as rules,
       exists (select 1 from public.targets g where g.category_id = c.id) as target_removed
from public.categories c
where c.budget_id = :'budget_id' and c.id = :'category_id' and c.deleted_at is null;
```

```sql
-- every-euro-write, after the person agreed
select public.add_category_group(:'budget_id', 'Car') as group_id;
select public.add_category(:'group_id', 'Car insurance') as category_id;
```

```sql
-- every-euro-write, after the person agreed
select public.update_category(:'category_id', p_name => 'Rent and bills');
select public.update_category(:'category_id', p_group => :'other_group_id');
select public.update_category(:'category_id', p_hidden => true);
select public.update_category_group(:'group_id', p_name => 'Daily spending', p_hidden => false);
```

```sql
-- every-euro-write, after the person agreed
-- merges, last, each after its own table of what moves: they cannot be undone
select public.delete_category(:'category_id', :'move_to') as moved;
select public.delete_category_group(:'other_group_id', :'group_id') as moved;
```

Check afterwards as above: `v_audit` for the request shows every row it wrote (`categories`,
`category_groups`, and for a merge `transactions`, `transaction_lines`, `assignments`, `payees`,
`payee_aliases`, `targets`) under `claude:` and the role.

### 5.2 Not Claude's

Not Claude's, and where the person does it instead: money between categories (budget screen;
a merge carries a category's assignments with it and moves no other money),
amounts, dates and accounts of rows, new rows, splits and hand-made transfers (register),
deleting rows, dismissing a stale pending row, PTSB's "same payment / separate payment", "Not a
transfer" without approving, deleting a rule (Rules page), imports (Import CSV), reconciling
(Reconcile sheet), bank connections and memberships. A refused call says `permission denied
for function …`: tell the person what to do in the app.

## 6. Tables

Read a table when no view answers the question; the same filter-and-limit rules apply.

| Table | What it holds | Three questions it answers |
|---|---|---|
| `budgets` | the budgets you see; `is_staging` marks YNAB test loads; `auto_approve_from_history` (2026-10-24) whether history may approve rows | Which budgets can I see? What currency is Household in? Does history approve rows in Household? |
| `budget_members` | who belongs to each budget you see (bootstrap SQL only) | Who shares Household? Am I the only member of my budget? Did the bootstrap run? |
| `profiles` | display names of you and your co-members, `claude_role` | Whose user id is this in `v_audit`? Which Claude role is mine? What name does the app show? |
| `accounts` | accounts, on- or off-budget for life, currency, `opened_on`, `closed_at` | Which accounts are on-budget? Which are closed? When was the joint account opened? |
| `category_groups` | groups of categories (no effect on numbers) | Which groups are hidden? How is the budget screen ordered? Which group holds Rent? |
| `categories` | categories; `is_inflow` is Inflow: Ready to Assign; hidden and deleted ones | What is the Groceries category's id? Which categories are hidden? Which one is Inflow? |
| `payees` | clean payee names with the learned `default_category_id` and `consistent_count`; `key` is the name's match key (2026-10-24) | What category does Tesco default to? How many confirmations does it have? Which payees have no default? |
| `payee_keys` | what imports learned (2026-10-24): `counterparty` keys (a hash prefix of the other side's account, never the account) and `name` keys (a bank text's match key), each pointing at one payee, with `source` (bank, import, match, merge, ynab) and `last_seen_at` | Which bank texts land on Tesco? Did the YNAB aliases load? Which keys were learned this week? |
| `payee_merges` | look-alike payee pairs (2026-10-24): `open` (on `v_review`) or `apart` (a person said they differ), with `similarity` | Which payees may be the same? Which pairs did we keep apart? How close was the closest pair? |
| `payee_aliases` | the rules: pattern, kind, priority, payee, category, `auto_approve`, `hits`, `created_by` | Which rules auto-approve? Which rule never fires? Did Claude create any rule? |
| `category_corrections` | a person's (or their Claude's) change away from what a signal suggested (2026-10-24): row, payee, `signal`, `from_category`, `to_category`, `created_by`, `at`; one per row | Which payees does history get wrong? Which category do we keep moving rows away from? Who corrected this row? |
| `mcc_categories` | the merchant category codes and the category name each maps to (2026-10-24; the same for every budget) | What does code 5812 map to? Which codes are known? Why did this row land in Eating Out? |
| `transactions` | the register's raw rows (prefer `v_transactions`); `counterparty_key` (2026-10-24) on bank rows | Which rows came from a CSV? Which bank reference does this row carry? When was it last seen at the bank? |
| `transaction_lines` | split lines: amount, category or transfer, memo | How is this split divided? Which split lines are uncategorised? Which split pays into savings? |
| `transfers` | the parent of each transfer's two sides, with its date | When was this transfer dated? How many transfers this month? Which rows share this transfer? |
| `assignments` | money assigned per category and month, `updated_by` | What did we assign to Rent in October? Who changed the Groceries assignment? Which months have no assignment yet? |
| `targets` | at most one target per category: type, amount, mode, due month | Which categories have targets? When is the car insurance due? Which targets refill? |
| `target_snoozes` | the months a person snoozed a category's target (that month it asks for nothing), with `created_by` | Which targets are snoozed this month? Who snoozed Groceries? Was anything snoozed last month? |
| `scheduled_transactions` | the schedules behind `v_scheduled` (2026-10-23): account, amount, payee or transfer account, category, frequency, next date, paused | When was the rent schedule last changed? Who paused it? Which schedules does one account carry? |
| `month_summary_cache` | the nightly copy behind `v_month_summary` | When was the summary refreshed? Is the cache missing a month? What did last night's run compute? |
| `fx_rates` | ECB rates, currency units per EUR × 10⁶, working days | What was the USD rate on 1 October? How old is the latest rate? Which rate priced this row? |
| `bank_connections` | your own connections: bank, status, `valid_until`, last success and error (no session or nonce) | When does the PTSB access end? Which connection failed last? Is a connection still pending? |
| `bank_accounts` | the accounts your connections expose, the mapping to an account, the bank balance | Which bank account feeds the joint account? Is any feed unmapped? What balance did the bank last report? |
| `sync_runs` | every sync and job run of your connections: status, counts, error | Did this morning's sync run? How many rows did the last run import? Which runs failed this week? |
| `import_batches` | each CSV upload or bank page: account, status, counts | When did we last upload a PTSB statement? How many rows did it add? Was the upload committed? |
| `bank_rows` | rows not (yet) in the register: unmapped, future-dated, before opening, possible duplicates; `dismissed` ones a person marked as already in the budget (they stay so the bank cannot bring them back) | Which rows wait for a mapping? Why is this row held? How many rows wait in total? |
| `broker_links` | off-budget accounts whose balance comes from a broker (M6) | Which accounts sync a broker balance? When did it last update? Did it fail? |
| `alerts` | your in-app alerts, open or resolved | What alerts are open? When was the consent alert raised? Was the sync failure resolved? |
| `audit_log` | the raw audit rows (prefer `v_audit`) | How many changes did the import make? Which rows changed in one request? What did a deleted row hold? |
| `heartbeat` | keep-alive pings; not readable by Claude | — |

## 7. Functions that are not Claude's

| Function | What it does | Who |
|---|---|---|
| `assign` | sets money assigned to a category in a month, version-checked | the app's budget screen |
| `set_target`, `delete_target`, `snooze_target` | a category's target, and the months it is snoozed | the app's budget screen |
| `add_transaction`, `update_transaction`, `delete_transaction` | the register: a row by hand, the whole editable state, a soft delete | the app's register |
| `save_transfer`, `save_split` | a transfer or a split in one request | the app's register |
| `open_account`, `close_account`, `reconcile_account`, `set_offbudget_balance` | account life, reconciliation, off-budget balances | the app's account sheets |
| `import_rows` | the import pipeline, with a dry run | the app's Import CSV, the bank sync |
| `dismiss_pending`, `resolve_possible_duplicate`, `clear_review_flag` | a person's answers on the review list | the app's Review page |
| `delete_payee_alias` | removes a rule | the app's Rules page |
| `merge_payees`, `keep_payees_apart`, `rebuild_payee_keys` | look-alike payees (2026-10-24): one becomes the other, or the pair is kept apart; the backlog's keys and proposals | the app (bank-sync.md §5 "Payee identity"); Claude reads `payee_keys` and `payee_merges` |
| `suggest_for_backlog` | gives the rows waiting from before what history suggests now (2026-10-24) | the app, or the instance owner as `postgres` once after the migrations; Claude reads `v_review` and `category_corrections` |
| `save_scheduled`, `delete_scheduled`, `enter_scheduled_now`, `skip_scheduled_once` | scheduled transactions: a schedule's whole state, its removal, Enter now and Skip this one | the app's Scheduled page, add form and registers |
| `map_bank_account`, `apply_held_rows`, `bank_account_summary`, `disconnect_connection` | linking and ending bank feeds | the app's Bank connections |
| `clear_must_change_password` | the first-login flag | the app's sign-in |
| `eb_*`, `reap_stale_runs`, `run_alerts_check` | the bank sync's and the jobs' steps | Edge Functions and pg_cron (service role) |
| `private.run_scheduled` | enters the scheduled transactions due (2026-10-23) | pg_cron at 00:10 Dublin time |
| `heartbeat` | the keep-alive ping | the Cloudflare Worker's cron and the GitHub schedule (anon) |

## 8. Setting up the MCP servers (each person, on their own computer)

Two servers per person, both [crystaldba/postgres-mcp](https://github.com/crystaldba/postgres-mcp)
pinned to **0.3.0** (`docs/research.md` §3), both logging in as that person's own role:

- `every-euro`: `--access-mode=restricted`. Each statement runs in a read-only transaction, and
  the server checks the SQL before it runs it. For analysis; `.claude/settings.json` allows its
  tools without a prompt.
- `every-euro-write`: `--access-mode=unrestricted`. The role's grants are the only guard: it can
  still change nothing but what §5 lists. `.claude/settings.json` makes Claude Code ask before
  every call, so the person sees each statement.

Both are added at local scope from the project folder: they live in `~/.claude.json` under this
project's entry, never in the repo, and start only in Claude Code sessions opened in this
project, so sessions elsewhere use none of the role's connections. The password never enters the
config: the server's start command reads it with `scripts/claude-role-secret.sh` into
`PGPASSWORD` as it starts. That script reads the macOS login keychain on a Mac, and on Linux or
WSL the file `~/.config/every-euro/claude-<role>.pass` (mode 600); `EVERY_EURO_SECRET_STORE=file`
makes a Mac use the file too. Other coding agents (Codex, Cursor, Gemini) take the same command,
arguments and environment in their own MCP configuration.

### 8.1 Once, before the servers

1. Your role has a password (SETUP.md "Add-on 3"): `scripts/claude-role-password.sh <your role>`
   stored it (keychain or file, as above) and the instance owner ran the printed `alter role`
   line as `postgres`. Your role is `claude_m<your member slot>`; `select claude_role from
   public.profiles` as the owner, or the bootstrap's summary, says which.
2. uv: `curl -LsSf https://astral.sh/uv/install.sh | sh` (installs to `~/.local/bin` on macOS,
   Linux and WSL) or `brew install uv`; `command -v uvx`. §8.2 uses the absolute path, because
   Claude Code starts servers without your shell's PATH; with Homebrew, put
   `/opt/homebrew/bin/uvx` in `UVX` instead.
3. The Supabase CA certificate at `~/.config/every-euro/supabase-ca.crt`: the instance owner
   downloads it from Project Settings → Database → SSL Configuration and shares it with each
   member. It is public, not a secret.
4. The session pooler host: the dashboard's Connect panel → Session pooler (port 5432), shaped like
   `aws-0-<region>.pooler.supabase.com`. The user name is `<role>.<project-ref>`; §8.2 reads
   the project ref from `instance.json`.
5. The overrides file. postgres-mcp 0.3.0 no longer installs as published (found 2026-10-25,
   `docs/research.md` §3): it pins pglast 7.2.0, which PyPI has deleted, and its `mcp[cli]>=1.5.0`
   now resolves to mcp 2.x, which removed `mcp.server.fastmcp`, so the server crashes on import.
   Two overrides fix both, and §8.2 passes the file to uvx:

   ```bash
   mkdir -p ~/.config/every-euro
   printf '%s\n' 'pglast==7.21' 'mcp[cli]>=1.5.0,<2' > ~/.config/every-euro/postgres-mcp-overrides.txt
   ```

### 8.2 The two servers

Run these in your own terminal from the project folder, with your role and pooler host (replace
`aws-0-REGION` with the host from step 4). Each adds one server at local scope, for this project
only.

```bash
ROLE=claude_m1
HOST=aws-0-REGION.pooler.supabase.com
REF="$(node scripts/instance.ts --get supabaseUrl | sed -E 's#^https://([^.]+)\.supabase\.co$#\1#')"
CFG="$HOME/.config/every-euro"
UVX="$HOME/.local/bin/uvx"
URI="postgresql://$ROLE.$REF@$HOST:5432/postgres?sslmode=verify-full&sslrootcert=$CFG/supabase-ca.crt"
for mode in restricted unrestricted; do
  name=every-euro; [ "$mode" = unrestricted ] && name=every-euro-write
  claude mcp add-json --scope local "$name" "$(cat <<JSON
{"type": "stdio", "command": "/bin/sh",
 "args": ["-c", "PGPASSWORD=\"\$('$PWD/scripts/claude-role-secret.sh' $ROLE)\" || exit 1; export PGPASSWORD; exec '$UVX' --overrides '$CFG/postgres-mcp-overrides.txt' --from postgres-mcp==0.3.0 postgres-mcp --access-mode=$mode"],
 "env": {"DATABASE_URI": "$URI"}}
JSON
)"
done
```

What lands in `~/.claude.json` under the project's `mcpServers` (no password anywhere; the
paths are yours):

```json
"every-euro": {
  "type": "stdio",
  "command": "/bin/sh",
  "args": ["-c", "PGPASSWORD=\"$('/home/you/every-euro/scripts/claude-role-secret.sh' claude_m1)\" || exit 1; export PGPASSWORD; exec '/home/you/.local/bin/uvx' --overrides '/home/you/.config/every-euro/postgres-mcp-overrides.txt' --from postgres-mcp==0.3.0 postgres-mcp --access-mode=restricted"],
  "env": {"DATABASE_URI": "postgresql://claude_m1.<project-ref>@aws-0-REGION.pooler.supabase.com:5432/postgres?sslmode=verify-full&sslrootcert=/home/you/.config/every-euro/supabase-ca.crt"}
}
```

### 8.3 Check

Restart Claude Code in the project; `/mcp` lists both servers as connected. Then ask Claude to
run on `every-euro`:

```sql
select session_user as role, (select count(*) from public.budgets) as budgets;
```

Each role sees exactly the budgets its person belongs to: their own and the shared ones (plus
any staging budgets of theirs). A writer called through `every-euro` must be refused (a
read-only transaction, or restricted mode's own check).

### 8.4 One check of restricted mode

Restricted mode checks each statement before it runs it; it may refuse calls to functions it
does not know, which includes Every Euro's own read functions. Run once on `every-euro`:

```sql
select public.normalise_payee('CARD PAYMENT TO TESCO STORES 3297') as payee;
```

If it answers `Tesco Stores` (or similar), the read functions of §4 may run on `every-euro`;
note it in your memory. If it refuses the statement, they go to `every-euro-write`, which asks
each time (they still only read). The writers of §5 always fail on `every-euro`.

Result (2026-10-25, checked on a live project): restricted mode refuses this statement. So every call
to an Every Euro function, the engine and the read functions included, goes through
`every-euro-write`; plain selects on the views work on `every-euro`. Restricted mode also
refused `update`, `drop` and `select public.set_category(...)`, as it should.

### 8.5 Rotating and removing

- New password: `scripts/claude-role-password.sh <role> --rotate`, then the instance owner runs
  the new `alter role` line; restart Claude Code. The old password stops working at once.
- Pause a role: the instance owner as `postgres`, `alter role <role> nologin;` (and `login` to
  resume).
- "too many connections for role": the role allows 6 (migration 20261025110000). Each server is
  a connection pool (postgres-mcp 0.3.0 hard-codes 1 to 5) that opens one or two connections as
  it starts, so two servers take two to four. A second Claude Code session in the project starts
  two more pools: close other sessions that have the servers running, or run `/mcp` →
  reconnect.
- "password authentication failed": the stored password and the database disagree; rotate.
- "a signed-in user is required" on every call: the role has no profile
  (`profiles.claude_role`); the instance owner re-runs `node scripts/setup.ts bootstrap`.

## 9. Egress and credits

Supabase's free plan has 5 GB of egress a month for the app, the bank sync and both Claude
sessions together; the hosting is not touched by database queries. So: filter on
`budget_id` and dates, name columns, `limit` every row query, aggregate in SQL, never
`select *` without a limit and never from `v_transactions`, and don't re-read what you already
have in the conversation. The `monthly-review` skill reminds the person to check Cloudflare
and Supabase usage in the dashboards; Claude cannot see either.

## 10. Project skills

In `.claude/skills/`, each ending with what to show the person:

- `categorise-new-transactions`: one budget's review list, grouped by payee, categories proposed
  from history, applied with `set_category` and `approve`, rules offered for repeats.
- `monthly-review`: a month of one budget: the summary, overspent and underfunded categories,
  uncategorised rows, a shared budget's contributions, sync and connection health, three moves to make.
- `reconcile-help`: an account against the bank's balance, the uncleared rows, the adjustment.
- `csv-import-help`: which adapter reads a file, what the dry run's counts mean, held rows.
