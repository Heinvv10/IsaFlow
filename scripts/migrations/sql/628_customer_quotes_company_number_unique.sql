-- 628 — one quote number per company, enforced.
--
-- K-060: `nextQuoteNumber()` selected the latest quote_number with NO company
-- predicate. The only thing narrowing it was the customer_quotes RLS policy
-- `tenant_isolation`, whose qual is `company_id IN (SELECT auth.user_companies())`
-- — every company the USER belongs to, not the company of the request. A user
-- in two companies numbered company A's quote from company B's sequence, and
-- with no unique key the resulting duplicate persisted silently instead of
-- raising. The service fix scopes the read; this index makes the remaining
-- max+1 race (two concurrent creates reading the same number) raise 23505 so
-- the retry can re-read, rather than writing two quotes with one number.
--
-- FAILS CLOSED. If any (company_id, quote_number) pair is already duplicated,
-- the DO block raises and nothing is applied — a half-applied migration that
-- created the index on some rows is not possible. Run the read-only probe in
-- docs/audits/remediation/K-060/fix.md as a deploy preflight and de-duplicate
-- first if it returns rows.

DO $$
DECLARE
  dup_pairs INTEGER;
BEGIN
  SELECT COUNT(*) INTO dup_pairs FROM (
    SELECT company_id, quote_number
      FROM customer_quotes
     GROUP BY company_id, quote_number
    HAVING COUNT(*) > 1
  ) d;

  IF dup_pairs > 0 THEN
    RAISE EXCEPTION
      'Migration 628 aborted: % duplicate (company_id, quote_number) pair(s) in customer_quotes. De-duplicate them first: SELECT company_id, quote_number, COUNT(*) FROM customer_quotes GROUP BY 1,2 HAVING COUNT(*) > 1;',
      dup_pairs;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_customer_quotes_company_quote_number
  ON customer_quotes (company_id, quote_number);
