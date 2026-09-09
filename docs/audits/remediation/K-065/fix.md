# K-065 — fix: lock the payment row and predicate the status flip

**Trigger.** Two overlapping requests process the same `approved` supplier
payment. `processSupplierPayment` read it with a plain SELECT
(`getSupplierPaymentById`), decided on `status !== 'approved'`, and flipped the
row with a WHERE naming only `id` and `company_id`. Under READ COMMITTED the
second reader could not see the first's uncommitted write and did not block on
the row, so both posted.

**Before.** Two `auto_supplier_payment` journals for one payment, the payable
debited 230 for a 115 payment, `amount_paid` on the bill at 230, and the second
UPDATE overwriting the first's `gl_journal_entry_id` — orphaning that journal
where no reversal can reach it.

**After.** `lockSupplierPaymentForUpdate` (the existing `core/paymentLock.ts`
helper, 5s `lock_timeout`) is taken BEFORE the read, so the second caller blocks
until the first commits, re-reads `'processed'` and refuses. The flip carries
`AND status = 'approved'` and a zero-row result now throws instead of returning
`rows[0]!`. The body moved into `processSupplierPaymentInner` behind
`withSavepoint('process_supplier_payment')` — the routes map a service error to
400 and `withAuth` COMMITs on <5xx, so a refusal after the journal is posted had
to be rollback-able. Same shape and same remedy as `approveSupplierInvoice`.

**Files.** `src/modules/accounting/services/ap/supplierPaymentWorkflowService.ts`
(+ its unit test's `@/lib/neon` mock, which needed `withSavepoint`).

**Tests.** `tests/integration/k065-supplier-payment-double-process.int.test.ts` —
3 tests, real PostgreSQL: the two-pool-client interleave (one journal, payable
115, `amount_paid` 115, journal balanced and equal to the bill), a sequential
retry of an already-processed payment, and a wrong-tenant call. Plus
`tests/unit/services/supplierPaymentWorkflowService.test.ts` (2). Mutation check:
removing the lock and the predicate turns the interleave test RED again.

**Migration / rollback.** None. Revert the commit to roll back.

**Historical-data impact.** Payments processed twice left two journals, the
payable debited twice and `amount_paid` overstated. Read-only probe (NOT run):

```sql
SELECT sp.company_id, sp.id, sp.payment_number, count(je.id) AS journals
FROM supplier_payments sp
JOIN gl_journal_entries je
  ON je.company_id = sp.company_id
 AND je.source = 'auto_supplier_payment'
 AND je.description = 'Supplier payment ' || sp.payment_number
GROUP BY sp.company_id, sp.id, sp.payment_number
HAVING count(je.id) > 1;
```

**Limits.** `approveSupplierPayment` has the same unguarded shape and is left
alone: it posts nothing, so a double approve writes the same status twice and
moves no money. The status predicate is unreachable while the lock holds — it
exists so a future caller that skips the lock still cannot overwrite a winner.
