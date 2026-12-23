# Tier 2 audit: RLS and tenant isolation (2026-12-23)

Scope: which `public` tables rely on application code alone to keep companies apart, and which code paths got that wrong.
All database figures come from read-only queries on `isaflow_dev` on 2026-12-23. Production was not queried.

## Summary

- Every table with a `company_id` is protected: all 287 have RLS enabled, FORCE RLS and at least one policy.
- 59 base tables have neither a `company_id` nor RLS. `app_user`, the role every company request runs as, can read 52 of them. 29 of those hold tenant data.
- For those 29 tables the only barrier is the SQL the application writes. Two code paths got it wrong; both are fixed in this branch.
- Recommended next step: parent-join RLS on the 29 tables. **Deferred: waiting on Hein's decision.** This branch contains no migration or policy.

## Evidence

Row counts as `app_user`, in a read-only transaction with no user claim and no `app.current_company_id`:

| Table | Rows visible |
|---|---|
| `customer_invoices` (has RLS, control) | 0 |
| `customer_invoice_items` | 13,288 (all rows, spanning 28 companies) |
| `supplier_invoice_items` | 3,877 |
| `gl_account_balances` | 17,555 |
| `user_sessions` | 622 |
| `admin_audit_log` | 82 |

A further 27 base tables have RLS but no `company_id`. They are outside the 59 and were not reviewed here.

## The 59 tables

| Class | Count | Tables |
|---|---|---|
| Tenant child data, readable by `app_user` | 29 | `account_reporting_group_members`, `analytics_events`, `analytics_sessions`, `asset_depreciation_schedule`, `asset_disposals`, `bank_feed_sync_log`, `customer_invoice_items`, `customer_payment_allocations`, `customer_quote_lines`, `customer_sales_order_items`, `delivery_note_lines`, `document_links`, `gl_account_balances`, `leave_balances`, `loan_rate_points`, `loan_schedule_rows`, `pay_package_components`, `payment_allocations`, `payroll_employee_components`, `payroll_loan_payments`, `payroll_loan_schedule`, `po_items`, `project_expenses`, `project_tasks`, `supplier_invoice_items`, `supplier_payment_allocations`, `supplier_purchase_order_items`, `supplier_statement_lines`, `webhook_deliveries` |
| User-scoped, admin or platform data, readable by `app_user` | 10 | `account_lockouts`, `admin_audit_log`, `admin_settings`, `paystack_webhook_events`, `rate_limit_counters`, `stitch_webhook_events`, `system_announcements`, `user_permissions`, `user_preferences`, `user_sessions` |
| Global reference, shared on purpose | 13 | `asset_categories`, `feature_flags`, `leave_types`, `merchant_categories`, `note_templates`, `occupational_levels`, `permission_modules`, `plan_features`, `plans`, `practice_default_categories`, `sars_code_releases`, `sars_source_codes`, `schema_migrations` |
| Not granted to `app_user` | 7 | `admin_impersonation_stash`, `app_definer_reviews`, `auth_email_verification_tokens`, `auth_password_reset_tokens`, `gl_journal_balance_queue`, `matview_refresh_state`, `password_reset_tokens` |

`app_user` also holds INSERT, UPDATE and DELETE on all 29 tenant tables, on all 10 user/admin tables, and on 8 of the 13 reference tables (all but `feature_flags`, `merchant_categories`, `plan_features`, `plans` and `schema_migrations`).

## Fixed in this branch

### 1. A loan could use another company's rate curve

`POST /api/accounting/loans` stored `curveId` from the request body unchecked. `loans.curve_id` is a plain foreign key, and foreign-key checks bypass RLS. `loan_rate_points` has no RLS, so the loan's schedule and rate sensitivity then used the other company's rates. The caller had to know the curve's UUID.

`createLoan` now calls `assertRateCurveUsable`, which accepts the company's own curve or a system curve (`is_system` with no `company_id`). Anything else is a 400 "Rate curve not found", the same answer whether the curve belongs to another company or does not exist. In practice a system curve is refused too, because row-level security hides it from the check (Open item 2).

`createLoan` is the only application path that sets `curve_id`: `updateLoan` does not write it, and there is no loan-creating MCP tool or import. On dev no loan has a curve, so there is nothing to repair there.

### 2. The natural-language query guard accepted predicates that scope nothing

`nlQueryScopeGuard` is the only barrier between model-written SQL and the child tables without RLS. It accepted a `company_id` predicate, or a join key, that did not refer to the table it appeared to scope:

- an unqualified `company_id` that binds to an outer query, a CTE or a derived table, because the child table has no such column;
- a quoted alias or column that differs from the real one only by case (`"C"` and `c`, `"COMPANY_ID"` and `company_id`);
- a table column list, such as `customer_invoices ci(id, ...)`, that renames an amount to the join key.

The guard now never treats a table without `company_id` as scoped by itself, compares aliases and columns with their case kept, and refuses table column lists. On a disposable database, four such queries through the API route are refused; against the previous guard the same four tests fail. Its list of tables without `company_id` matches the live schema (13 of 13). Joins to global reference tables and upper-case unquoted names still work.

## Open

1. **Parent-join RLS on the 29 tenant tables (Hein's decision).** Follow migration `497_rls_untenanted_child_tables.sql`: reads require membership of the parent's company, writes require the parent to belong to the active company. Before writing it:
   - 497 joins on the parent's `company_id`, so each table needs a confirmed parent. `leave_balances.employee_id` has no foreign key, `document_links` hangs off `procurement_documents`, which has no `company_id` itself, and `payroll_loan_payments` and `project_expenses` have more than one possible parent.
   - `loan_rate_points` must keep system-curve points readable.
   - Measure the cost on the large tables (`analytics_events`, `gl_account_balances`, `customer_invoice_items`) and check every path that reads them as `app_user`.
2. **System rate curves are invisible to companies (Hein's decision).**
   - Cause: the only policy on `loan_rate_curves` is `tenant_isolation` for `app_user`, `company_id IN (the user's companies)`. The one system curve (SA Prime) has a NULL `company_id`, so it never matches. `loan_rate_points` has no RLS, so the curve's points are readable while the curve is not.
   - Already the case before this branch: `listRateCurves` and `getRateCurveWithPoints` return nothing for a system curve in a company request, so the new-loan form could not offer it.
   - Changed by this branch: `POST /api/accounting/loans` with the system curve's id sent directly used to succeed, because the foreign-key check bypasses RLS. It is now a 400. There is no request path where it still works: the route is the only caller of the accounting `createLoan`, and `withAuth` sets `app_user` before the handler runs.
   - Why there is no workaround in the application: as `app_user`, a system curve and another company's curve look the same (no curve row, readable points), so accepting one would accept the other. The `migration_admin` login bypasses RLS and could tell them apart, but it is reserved for a short list of credential, billing and similar statements. Adding this read would widen that list, and the form would still not offer the curve.
   - Fix: a SELECT-only policy that lets `app_user` read rows with `is_system = true AND company_id IS NULL`. The list, the points and `assertRateCurveUsable` then work with no code change. Before adding it, stop `app_user` writing the system curve's points: `loan_rate_points` has no RLS and `app_user` holds INSERT, UPDATE and DELETE, so today only the ownership check in `upsertRatePoints` protects them.
3. **User and admin tables.** Review whether `app_user` needs its grants on the 10 tables, `user_sessions` and `admin_audit_log` first.
4. **Reference tables.** Review whether `app_user` needs write access to the 8 shared tables it can change for every company.
5. **A loan can store another company's `glAccountId` or `counterpartyId`. No data leak found; needs a decision.**
   - `createLoan` (`loanService.ts:110-121`) and `updateLoan` (`loanService.ts:188` and `:205`) write both from the request body unchecked. Neither column has a foreign key, so any UUID is stored, including one that matches nothing.
   - Reads return only the id the caller sent (`mapLoanRow`, `loanService.ts:35-36`). No query joins `loans.counterparty_id` to anything, and none joins `loans.gl_account_id` to `gl_accounts` to return a code or name. The three-way budget only compares the ids with the company's own accounts (`openingBalances.ts:128-136`), and the edit and delete checks count only the company's own journals (`loanService.ts:169-176` and `:218-225`).
   - Posting is refused. The loan payment, period journal and reclassification all go through `createJournalEntry`, where `assertJournalLinesOwned` (`journalLineOwnership.ts`) refuses an account outside the company before anything is written. The composite key `gl_journal_lines_account_company_fk` refuses it again in the database.
   - What remains is data integrity: a loan with a wrong account cannot be posted until the account is corrected.
   - Decision needed: whether to validate both on create and update. The account check is simple (`accountsBelongToCompany`). `counterpartyId` first needs a rule, because the design (`PRD-03`) allows either a supplier or a customer and the table does not record which.
6. **Production.** Repeat the counts there read-only, and check for loans whose curve belongs to another company.
