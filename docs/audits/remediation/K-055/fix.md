# K-055 — fix

**Trigger.** Two draft write-offs against one invoice, each for the full
balance, approved in sequence. `createWriteOff` compared the new amount only to
`total_amount - amount_paid`, and a draft does not move `amount_paid`, so the
second draft saw the same balance the first did. `approveWriteOff` re-read the
invoice only for its VAT split and compared nothing, then credited AR and added
the amount to `amount_paid` unconditionally.

**Before → after.** Before: a R1,150 invoice reached `amount_paid` 2,300 and AR
was credited 2,300 for a debt owed once. After, two independent gates:
- creation subtracts what other DRAFT write-offs and DRAFT receipt allocations
  already claim, mirroring `createCustomerPayment`'s pending-allocation defence;
- approval re-reads `total_amount` / `amount_paid` inside a `FOR UPDATE` that
  locks the write-off AND its invoice, and refuses when the amount exceeds the
  balance as it stands now. The terminal UPDATE also carries `AND status =
  'draft'`, as `cancelWriteOff` already did.

Approval deliberately validates against the ACTUAL balance and does not subtract
other pending drafts: doing that would refuse the FIRST approval whenever a
second draft exists. Pending drafts are advisory and belong at creation; the
hard invariant at approval is that a debt owed once cannot be relieved twice.

**Files.** `src/modules/accounting/services/ar/writeOffService.ts`;
new `src/modules/accounting/services/ar/writeOffLock.ts`
(`lockWriteOffForApproval`, mirroring `creditNoteLock.ts` / `core/paymentLock.ts`,
5s `lock_timeout`).

**Tests.** `tests/integration/k055-writeoff-approval-not-revalidated.int.test.ts`
— 4 against real PostgreSQL: the validator's claim (second approval refused,
`amount_paid` 1,150, AR credited 1,150, journals balanced, rejected draft
untouched), the creation gate, a legitimate partial 400 + 750 that must still
succeed, and a cross-tenant approval that writes nothing. The main test now
inserts the second draft with raw SQL, because the creation gate makes it
unreachable through the service — that is also the shape of the rows already in
the database. Every call runs in an ALS transaction that COMMITs even on a
throw, mirroring `withAuth`, so a guard that fired after a write would be seen.

**Migration / rollback.** None. Revert the commit to roll back.

**Historical-data impact.** Over-relieved receivables and overstated bad-debt
expense. Read-only detectors (NOT run):

```sql
SELECT company_id, invoice_id, count(*) AS approved_write_offs, sum(amount)
FROM customer_write_offs WHERE status = 'approved'
GROUP BY company_id, invoice_id HAVING count(*) > 1;

SELECT wo.company_id, wo.invoice_id, sum(wo.amount) AS written_off, ci.total_amount
FROM customer_write_offs wo JOIN customer_invoices ci ON ci.id = wo.invoice_id
WHERE wo.status = 'approved'
GROUP BY wo.company_id, wo.invoice_id, ci.total_amount
HAVING sum(wo.amount) > ci.total_amount + 0.01;
```

**Limits.** Correcting history reverses a surplus write-off journal and reduces
`amount_paid`, which moves a closed period's bad-debt expense and, where VAT was
recovered under §22(3), a submitted VAT201. Not attempted here. Draft write-offs
that already over-claim stay in the table; they are now refused at approval
rather than cleaned up.
