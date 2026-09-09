# K-062 — fix
**Trigger.** `customer-statement.ts` filtered invoices by `client_id` only. `customer_invoices.customer_id` is NOT NULL while `client_id` is nullable, and `core/migrationImportService.ts` inserts AR opening-balance invoices with `customer_id` and no `client_id`. Those debts were missing from the statement and from its headline totals.
**Before / after.** Before: `WHERE client_id = $customerId` in both the detail query and the `total_invoiced` subquery. After: `WHERE COALESCE(client_id, customer_id) = $customerId` in those two predicates, the repo's standard shape. The payment and credit-note predicates are unchanged — `customer_payments` and `credit_notes` have only `client_id`, so the claim's payments half was a false positive.
**Files.** `pages/api/accounting/customer-statement.ts` (+2/-2).
**Tests.** `tests/integration/k062-customer-statement-client-id-only.int.test.ts` — 3 tests, real Postgres: both invoice shapes appear and `totalInvoiced` foots to 1000; the cancelled and out-of-date-range legacy invoices stay out (widening the customer predicate must not defeat the status or date gates); a second company sees only its own legacy invoice, and the first company's customer returns 404 from the other tenant. RED before the change: 3 of 3 fail.
**Migration / rollback.** None. Rollback is reverting the one commit.
**Historical-data impact.** No stored value is wrong — the statement is a read, and the balance was understated only in the rendered document. Customers with importer-created opening balances were sent statements showing less than they owe. Read-only exposure count, not run against production:
```sql
SELECT company_id, COUNT(*) AS legacy_invoices,
       SUM(total_amount - COALESCE(amount_paid, 0)) AS understated_by
FROM customer_invoices
WHERE client_id IS NULL AND deleted_at IS NULL AND status <> 'cancelled'
GROUP BY company_id
ORDER BY understated_by DESC;
```
**Limits.** The statement still includes soft-deleted invoices — the query has no `deleted_at` predicate. Separate finding, not fixed here.
