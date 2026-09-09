# K-060 — quote numbering read across every company the user belongs to

**Trigger.** `nextQuoteNumber()` ran `SELECT quote_number FROM customer_quotes ORDER BY created_at DESC LIMIT 1` with no company predicate. Under `withAuth` every query runs as `app_user`, and the `customer_quotes` RLS policy admits `company_id IN (SELECT auth.user_companies())` — every company the USER belongs to, not the request's. No unique key existed, so the duplicate persisted silently.

**Before / after.** Company A empty, B at `QUO-00042`, one user in both → A's first quote was `QUO-00043`; now `QUO-00001`. The read is company-scoped and ordered by the numeric suffix (`QUO-00010` sorts below `QUO-00009` as text; a back-dated row is newest by `created_at` but lowest by number); non-`QUO-<digits>` numbers are ignored, not parsed to 0. A concurrent create loses on the unique index, catches 23505 inside its savepoint and re-reads — the retry shape `customerInvoiceCreateService` uses.

**Files.** `src/modules/accounting/services/ar/quoteService.ts` (scoped `nextQuoteNumber(companyId)`, savepoint retry on the header INSERT); `scripts/migrations/sql/628_customer_quotes_company_number_unique.sql`; `tests/unit/services/ar/quoteService.test.ts` (neon mock now exports `withSavepoint`).

**Tests.** `tests/integration/k060-quote-number-crosses-tenants.int.test.ts` (validator's, 1) + `tests/integration/k060-quote-number-sequence.int.test.ts` (3: numeric ordering with legacy numbers present, deterministic interleave, second company isolated) → 4 passed on real Postgres as `app_user`. Unit `quoteService.test.ts` 7 passed. Mutation checks and full-suite totals in `green.log`.

**Migration / rollback.** 628: index only, no DML, forward-only. Rollback `DROP INDEX IF EXISTS uq_customer_quotes_company_quote_number;`. Fails closed — a DO block raises and creates nothing if duplicates exist.

**Historical data.** Presentational only — quote numbers, no GL or subledger effect. Multi-company tenants may carry gaps and duplicates. Deploy preflight, read-only, NOT run (production out of scope):

```sql
-- must return zero rows before 628 is applied
SELECT company_id, quote_number, COUNT(*) AS copies
  FROM customer_quotes GROUP BY 1,2 HAVING COUNT(*) > 1 ORDER BY 1,2;
-- companies whose sequence has gaps (numbers taken by another company)
SELECT company_id, COUNT(*) AS quotes,
       MIN((substring(quote_number FROM 5))::BIGINT) AS lowest,
       MAX((substring(quote_number FROM 5))::BIGINT) AS highest,
       MAX((substring(quote_number FROM 5))::BIGINT) - MIN((substring(quote_number FROM 5))::BIGINT) + 1 - COUNT(*) AS missing
  FROM customer_quotes WHERE quote_number ~ '^QUO-[0-9]+$' GROUP BY 1
 HAVING MAX((substring(quote_number FROM 5))::BIGINT) - MIN((substring(quote_number FROM 5))::BIGINT) + 1 <> COUNT(*)
 ORDER BY missing DESC;
```

**Limits.** Existing quotes are not renumbered — a number a customer has seen must not change. A deleted quote's number is still reused (max+1, unchanged from before); that is not part of this defect.
