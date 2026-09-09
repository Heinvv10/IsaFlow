# K-059 — fix
**Trigger.** `dunningCronService.ts` selected overdue invoices with `ci.status NOT IN ('cancelled','paid')` and never mentioned `ci.deleted_at`. `customer_invoices_status_check` allows `draft` and `pending_approval`, so an unapproved draft and a soft-deleted invoice were both emailed to the customer as overdue debt.
**Before / after.** Before: a deny-list of two statuses. After: an allow-list of the four issued statuses (`approved`, `sent`, `partially_paid`, `overdue` — the status check minus `draft`, `pending_approval`, `paid`, `cancelled`) plus `ci.deleted_at IS NULL`. Every other gate (ladder, cool-off, dispute, weekday, min-outstanding, per-company scope) is untouched.
**Files.** `src/modules/accounting/services/ar/dunningCronService.ts` (+2/-1).
**Tests.** `tests/integration/k059-dunning-chases-non-debts.int.test.ts` — 3 tests, real Postgres: the defect case (draft / pending_approval / soft-deleted not chased, `sent` chased); allow-list completeness (`approved`, `partially_paid`, `overdue` still chased, `paid` and `cancelled` never); a second company whose soft-deleted invoice is skipped while its issued one is chased. RED before the change: 2 of 3 fail (`green.log`).
**Migration / rollback.** None. Rollback is reverting the one commit.
**Historical-data impact.** No ledger effect — dunning is email. Every `dunning_sends` row whose invoice was a draft, unapproved or soft-deleted at send time is a chaser a customer should never have received (POPIA and reputational). Read-only detection, not run against production:
```sql
SELECT ds.company_id, ds.id, ds.customer_invoice_id, ds.sent_at, ci.status, ci.deleted_at
FROM dunning_sends ds
JOIN customer_invoices ci ON ci.id = ds.customer_invoice_id AND ci.company_id = ds.company_id
WHERE ci.deleted_at IS NOT NULL OR ci.status IN ('draft', 'pending_approval')
ORDER BY ds.sent_at DESC;
```
**Limits.** If a company ever issues invoices under a status outside the four allow-listed ones they stop being chased. The status check constraint has no such value today.
