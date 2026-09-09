# K-050 — close readiness compared a current sub-ledger to an as-at GL

**Trigger.** Any readiness run over a period settled since. The GL side was bounded by `je.entry_date <= endDate`; the sub-ledger side read `ci.status`/`ci.amount_paid` (AR) and `si.status`/the generated `si.balance` (AP) as they stand today. An invoice raised inside the period and settled after it left the sub-ledger sum while its GL leg stayed in the window, so `ar_ties`/`ap_ties` reported a variance equal to every post-period settlement; over R100 it escalated to `fail`.

**After.** Both sides are as at period end. The amount is rewound with the shared helper the aging reports and the AR/AP subledger already use (`services/shared/agingRewind.ts`: `rewindAmount`, `effectivePaidExpr`), spliced as `LEFT JOIN LATERAL ... unpaid`. The current-status predicate becomes `status NOT IN ('draft','pending_approval','cancelled')` — what never reached the GL, and what the GL has had reversed. `paid` (and AP `disputed`) rejoin the population: they were excluded only by settlement the rewind undoes. Reason strings now say "as at period end".

**Files.** `src/modules/accounting/services/gl/closeReadinessChecks/{ar,ap}SubLedgerCheck.ts`. Read-side only.

**Tests.** `tests/integration/k050-close-readiness-as-at-subledger.int.test.ts` 7/7 on real Postgres — one tenant per scenario: AR receipt after period end, receipt ON period end (boundary; both sides drop it), AP payment after period end, a genuine R2,500 mis-tie that still fails, a credit note approved after period end, a credit note in force at period end and cancelled since, and cross-tenant asserted directly. `tests/unit/services/gl/periodCloseReadinessService.test.ts` 53/53; its `sql` mock gains `unsafe` and stubs `agingRewind`, whose nested `sql` fragment would otherwise eat the queued responses. Mutation checks (reverted production files; `>` → `>=` on the rewind boundary) and full-suite totals in `green.log`.

**Migration / rollback.** None. Revert the two files.

**Historical impact.** No stored row is wrong. Every past-period run overstated the AR/AP variance by settlement dated after period end, so a close blocked or re-opened on that reading was blocked on a phantom. Read-only, one company and period end:

```sql
SELECT COALESCE(SUM(ci.total_amount - COALESCE(ci.amount_paid,0)),0) AS reported_before,
       COALESCE(SUM(ci.total_amount),0)                              AS gross_at_date
FROM customer_invoices ci
WHERE ci.company_id = $1 AND ci.invoice_date <= $2::date AND ci.status = 'paid';
```

**Limits.** (1) `agingRewind` is anchored, not rebuilt: undated settlement (bank-match-confirm, Paystack, the Sage importers) stays in the baseline, so a systematic overstatement becomes a possible small understatement; its four documented limitations apply unchanged. (2) An invoice CANCELLED after period end is still excluded — neither invoice table carries `cancelled_at` and the reversal cannot be linked back (`source_document_id` FKs `captured_documents`). With the original period closed the reversal is dated today and a residual variance remains; with it open the reversal is dated back into the period and both sides agree. A `cancelled_at` column would fix it; no migration was authorised here. (3) Composes with K-053 (`deleted_at IS NULL`): that branch narrows the same population by soft-deletion, this one rewinds the amount and the status window. Different predicates in the same WHERE clause — expect a textual merge conflict, not a semantic one.
