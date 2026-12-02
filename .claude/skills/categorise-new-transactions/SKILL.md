---
name: categorise-new-transactions
description: Work through one Every Euro budget's review list in the database. Groups the unapproved and uncategorised rows by payee, proposes categories from the budget's own history, applies the ones the person accepts with set_category and approve, and offers a payee rule for repeats. Use when the person asks to categorise, approve or clear new transactions, go through the review list, or tidy up after a bank sync or a CSV import.
---

# Categorise new transactions

Read `docs/db-guide.md` §1, §2 and §5 first if this session has not. Placeholders like
`:'budget_id'` are replaced with quoted values from earlier queries (db-guide §2.6).

Scope: one budget at a time, and only a budget the first query below returns: the person's own
or a shared one they belong to. Never look for, ask for or guess another member's private budget. Reads go to
`every-euro`; anything that calls a function goes to `every-euro-write` (db-guide §2.7), and
nothing is written before the person says yes.

## Steps

1. **Pick the budget.** If the person did not name one, list them and ask:

   ```sql
   select id, name from public.budgets where not is_staging order by name;
   ```

2. **Let the rules go first (optional).** Ask "Run your payee rules over the waiting rows
   first?" On a yes:

   ```sql
   -- every-euro-write, after the person agreed
   select public.apply_rules(:'budget_id') as rows_changed;
   ```

3. **What is waiting, by payee.** The clean payee name, else the bank's text:

   ```sql
   select coalesce(r.payee_name, r.bank_payee_raw) as payee, count(distinct r.transaction_id) as rows,
          sum(r.amount_budget) filter (where r.item = 'unapproved') as total,
          min(r.date) as first_date, max(r.date) as last_date,
          string_agg(distinct r.item || coalesce(':' || r.detail, ''), ', ') as items,
          max(r.category_name) as current_category, max(r.rule) as why
   from public.v_review r
   where r.budget_id = :'budget_id' and r.transaction_id is not null
     and r.item in ('unapproved', 'uncategorised', 'needs_review')
   group by 1
   order by rows desc, payee
   limit 100;
   ```

   `why` may be a signal the import already applied (db-guide §3 `v_review`): `history`,
   `amount_band`, `refund` or `mcc`, with `r.confidence`; an uncategorised row history could not
   decide carries `r.suggestions`, its top two categories. Start the proposal from those, and
   say how sure they were. A person's change away from a signal is recorded as a correction.

   Then the rows themselves, for the ids (`line_id` is set for an uncategorised split line):

   ```sql
   select r.transaction_id, r.line_id, r.date, r.account_name, coalesce(r.payee_name, r.bank_payee_raw) as payee,
          r.amount_budget, r.category_name, r.detail, r.on_budget, r.transfer_id is not null as in_transfer
   from public.v_review r
   where r.budget_id = :'budget_id' and r.transaction_id is not null
     and r.item in ('unapproved', 'uncategorised', 'needs_review')
   order by payee, r.date
   limit 200;
   ```

4. **History for those payees.** What the budget did with them over the last year, and what it
   learned or was told:

   ```sql
   select v.payee_name, v.category_id, v.category_name, count(*) as times, max(v.date) as last_used
   from public.v_transactions v
   where v.budget_id = :'budget_id' and v.approved and v.role in ('activity', 'income')
     and v.date >= (:'today'::date - interval '12 months')
     and v.payee_id in (select r.payee_id from public.v_review rv join public.transactions r on r.id = rv.transaction_id
                        where rv.budget_id = :'budget_id' and rv.item in ('unapproved', 'uncategorised'))
   group by v.payee_name, v.category_id, v.category_name
   order by v.payee_name, times desc
   limit 200;
   ```

   ```sql
   select p.name as payee, c.name as learned_category, p.consistent_count,
          (select string_agg(a.match_kind || ' "' || a.pattern || '"' || case when a.auto_approve then ' (auto)' else '' end, '; ')
           from public.payee_aliases a where a.budget_id = p.budget_id and a.payee_id = p.id) as rules
   from public.payees p
   left join public.categories c on c.id = p.default_category_id
   where p.budget_id = :'budget_id'
     and p.id in (select t.payee_id from public.v_review rv join public.transactions t on t.id = rv.transaction_id
                  where rv.budget_id = :'budget_id' and rv.item in ('unapproved', 'uncategorised'))
   order by p.name
   limit 200;
   ```

   And the category ids to propose from:

   ```sql
   select c.id, g.name as category_group, c.name, c.is_inflow, c.hidden
   from public.categories c left join public.category_groups g on g.id = c.group_id
   where c.budget_id = :'budget_id' and c.deleted_at is null
   order by c.is_inflow desc, g.sort_order, c.sort_order, c.name
   limit 200;
   ```

5. **Propose**, per payee, with the reason:
   - a learned default with `consistent_count` of 2 or more, or a rule: propose it ("learned
     from 4 approvals", "rule exact TESCO STORES 3297");
   - otherwise the category used most for that payee in the last year, when it has 2 or more
     uses and at least two thirds of them ("8 of 9 times Groceries");
   - otherwise say you don't know and ask. Never guess for a payee the budget has not seen.
   - Positive amounts: in a shared budget, a member's money arriving is a contribution: Inflow:
     Ready to Assign. A refund goes to the category of what was refunded. Ask when unsure.
   - Leave alone, and say why: off-budget rows and split parents (no category; a split line
     takes one by its `line_id`), transfers between two on-budget accounts, and every
     `needs_review` other than `transfer_ambiguous` (`bank_reverted`, `bank_amount_changed`,
     `possible_duplicate`: a person answers those on the Review page).
   - `transfer_ambiguous`: look for the other side and propose a link, or "not a transfer"
     (approving it says so):

     ```sql
     select id, date, account_name, payee_name, amount, amount_budget
     from public.transfer_candidates(:'txn_id')
     union all
     select id, date, account_name, payee_name, amount, amount_budget
     from public.fx_transfer_candidates(:'txn_id');
     ```

6. **Apply what the person accepted** (they may change any line first). One statement per
   category, then one approval for every accepted row, then any links:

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
   select public.link_transfer(:'txn_id', :'other_txn_id') as transfer_id;
   ```

   Approve only rows the person accepted; an approved categorised row teaches its payee's
   default, so a wrong approval teaches the wrong thing.

7. **Offer rules for repeats.** For a payee with two or more rows in this batch, or three or
   more in 90 days, offer "Always call `<bank text>` *Payee* in *Category*?" Use `exact` on the
   bank's text when it never varies, `prefix` on its stable start when it carries a reference
   (check with `select public.normalise_payee(...)` and the rows' `bank_payee_raw`). Auto-approve
   only when the person asks for it. On a yes:

   ```sql
   -- every-euro-write, after the person agreed
   select public.add_payee_alias(:'budget_id', :'pattern', 'exact', :'payee', :'category_id', false) as rule_id;
   ```

8. **Check.** What is left, and what this session wrote:

   ```sql
   select item, coalesce(detail, '') as detail, count(*) as items
   from public.v_review
   where budget_id = :'budget_id'
   group by item, detail
   order by item, detail;
   ```

   ```sql
   select count(*) filter (where table_name in ('transactions', 'transaction_lines') and new ? 'category_id') as categorised,
          count(*) filter (where table_name = 'transactions' and new ? 'approved') as approved,
          count(*) filter (where table_name = 'payee_aliases' and action = 'insert') as rules_added
   from public.v_audit
   where budget_id = :'budget_id' and actor = 'claude:' || session_user and at > now() - interval '1 hour';
   ```

## What to show the person

- **Before writing:** one table, payee by payee: rows, total, proposed category, why (rule,
  learned, "8 of 9 times", or "?"), and a short list of the rows you will not touch and why.
  Ask for a yes, or for changes.
- **After writing:** the counts: categorised, approved, transfers linked, rules added (with
  their patterns); what is still on the review list by reason, and where in the app each is
  answered (Review page: Same payment / Separate payment, Dismiss as reverted, Seen; held rows
  and unmapped feeds: see `csv-import-help` and Settings → Bank connections).
