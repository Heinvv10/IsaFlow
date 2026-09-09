# K-061 — fix
**Trigger.** `customer-merge.ts` step 3 ran `UPDATE customer_payments SET customer_id = ... WHERE customer_id = ...`. That table has `client_id` and no `customer_id`, so Postgres raised 42703, `withTransaction` rolled the whole merge back and the handler answered 500. The endpoint had never merged anything.
**Before / after.** Three defects in the one handler, fixed together because fixing step 3 alone would leave a merge half-done:
- Step 3 now writes `client_id` on `customer_payments`.
- Step 2 matched invoices on `customer_id` only. It now matches on `COALESCE(client_id, customer_id)` and moves both columns, leaving a NULL `client_id` NULL, so a merge cannot split a customer's invoices across the two columns.
- Step 7 is commented "soft-delete" but only set `is_active = false`, while step 1 gates on `deleted_at IS NULL`. It now stamps `deleted_at = NOW()`, so a merged-away customer cannot be merged a second time.
**Files.** `pages/api/accounting/customer-merge.ts` (+14/-7).
**Tests.** `tests/integration/k061-customer-merge-nonexistent-column.int.test.ts` — 3 tests, real Postgres: the merge returns 200 and the receipt, both invoice shapes and the survivor's statement all follow (statement totals foot to 1000, the merged-away customer's is empty); the source is soft-deleted and a repeat merge is refused 400; a cross-company merge is refused 400 with the other tenant's payment and customer untouched. RED before the change: 2 of 3 fail.
**Migration / rollback.** None. Rollback is reverting the one commit.
**Historical-data impact.** None. Every attempted merge rolled back whole, so nothing was ever written and no correction SQL is needed. How often users hit the 500 is in the request log, not the database. Users may have re-keyed duplicate customers by hand instead; that is a data-quality question, not a correction.
**Limits.** The merge still does not re-parent `credit_notes`, which also carry `client_id`. Outside this finding, not fixed here.
