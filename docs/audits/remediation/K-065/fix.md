# K-065 — fix (AP mirror, done on the K-054 branch)

**Why here.** K-054's brief required the AP mirror unless a K-065 branch already
existed. It did not: no `fix-K-065` worktree and no `*k065*` branch at the time
of writing, only the validator's evidence. The defect is the same shape and the
same remedy, so it ships with K-054 rather than waiting.

**Trigger.** Two overlapping requests to process one APPROVED supplier payment.
`processSupplierPayment` read it with `getSupplierPaymentById` (a plain SELECT),
checked `status !== 'approved'`, and flipped the row with no status predicate.
Both requests posted an `auto_supplier_payment` journal and both added the
allocation to `supplier_invoices.amount_paid`.

**Before → after.** Before: two journals, the payable debited 230 for a 115
payment, `amount_paid` 230 on the bill. After: `lockSupplierPaymentForUpdate`
(existing `core/paymentLock.ts` helper) before the guard and before any write,
and `AND status = 'approved'` on the terminal UPDATE with a throw on zero rows.
`approveSupplierPayment` gets the identical treatment against `'draft'`.

**Files.** `src/modules/accounting/services/ap/supplierPaymentWorkflowService.ts`.

**Tests.** `tests/integration/k065-supplier-payment-double-process.int.test.ts`
(1, the validator's RED, unchanged) plus the AP case in
`tests/integration/k054-payment-status-guard-cases.int.test.ts` (second approval
and second processing both refused, one journal, bill paid once). Mutation check
in `green.log`.

**Migration / rollback.** None. Revert the commit to roll back.

**Historical-data impact.** Read-only detectors (NOT run):

```sql
SELECT sp.id, sp.payment_number, count(je.id) AS journals
FROM supplier_payments sp
JOIN gl_journal_entries je ON je.company_id = sp.company_id
 AND je.description = 'Supplier payment ' || sp.payment_number
GROUP BY sp.id, sp.payment_number HAVING count(je.id) > 1;

SELECT si.company_id, si.id, si.invoice_number, si.total_amount, si.amount_paid
FROM supplier_invoices si WHERE si.amount_paid > si.total_amount + 0.01;
```

**Limits.** The AP bulk action's failure mode changes from "both succeed" to
"second waits then refuses". Nothing here repairs existing rows.
