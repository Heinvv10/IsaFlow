# K-054 — fix

**Trigger.** Two overlapping confirmations of one customer receipt.
`confirmCustomerPayment` read the payment with a plain SELECT
(`getCustomerPaymentById`), decided on `status !== 'draft'`, and flipped the row
with no status predicate. Under READ COMMITTED the second reader cannot see the
first's uncommitted write and did not block on it, so both posted a DR Bank /
CR AR journal and both added the allocation to `customer_invoices.amount_paid`.

**Before → after.** Before: R1,150 received, invoice credited R2,300, bank
debited twice, two `auto_payment` journals. After: `lockCustomerPaymentForUpdate`
(the existing `core/paymentLock.ts` helper, 5s `lock_timeout`) is taken BEFORE
the status guard and before any write, so the second request waits, re-reads the
settled status and refuses; the terminal UPDATE also carries `AND status =
'draft'` and throws on zero rows. `cancelCustomerPayment` gets the same shape
against `'confirmed'`. Locking before the first write matters: `withAuth`
COMMITs on a 4xx, so a refusal raised after the journal was posted would persist
the duplicate it rejects.

**Files.** `src/modules/accounting/services/ar/customerPaymentAllocationService.ts`
(confirm + cancel). No new helper — `lockCustomerPaymentForUpdate` already existed.
The file would have gone to 321 lines against a 300 limit, so its byte-identical
private `mapPaymentRow` is deleted and the copy in `customerPaymentService.ts` is
exported and imported instead (294 lines). That is a de-duplication forced by the
limit, not an opportunistic refactor.

**Tests.** `tests/integration/k054-confirm-payment-double-allocate.int.test.ts`
(1, the validator's RED, unchanged) and
`tests/integration/k054-payment-status-guard-cases.int.test.ts` (4: confirm
retry, double cancel, wrong tenant, AP approve/process retry). Real PostgreSQL.
Mutation check in `green.log`: reverting the service change puts the race proof
back to RED.

**Migration / rollback.** None. Revert the commit to roll back.

**Historical-data impact.** A double-confirm left two `auto_payment` journals
with the same description and `amount_paid` above what was received. Read-only
detectors (NOT run — production is out of scope here):

```sql
SELECT je.company_id, je.description, count(*) AS journals
FROM gl_journal_entries je
WHERE je.source = 'auto_payment' AND je.description LIKE 'Customer payment %'
  AND je.status = 'posted'
GROUP BY je.company_id, je.description HAVING count(*) > 1;

SELECT company_id, id, invoice_number, total_amount, amount_paid
FROM customer_invoices WHERE amount_paid > total_amount + 0.01;
```

Correcting rows means REVERSING one duplicate journal and reducing
`amount_paid` — never deleting the journal, which would move the bank GL.

**Limits.** The lock serialises confirmations of one receipt, so a UI that fires
two requests now surfaces an error where it previously succeeded twice. Nothing
here repairs existing rows.
