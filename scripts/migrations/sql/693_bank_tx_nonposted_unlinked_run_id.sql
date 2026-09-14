-- 693_bank_tx_nonposted_unlinked_run_id.sql
-- R-097: migration 675's CHECK bank_tx_nonposted_unlinked lists the accounting
-- link columns a non-posted feed row must carry NULL (status, matched_journal_
-- line_id, reconciliation_id, provisional_je_id, allocation_type) but omits
-- auto_post_run_id, so an INSERT of a 'pending' row can carry a real auto-post
-- run id. The trigger bank_tx_feed_state_guard (675) already refuses an UPDATE
-- that changes auto_post_run_id on a non-posted row; this closes the matching
-- INSERT gap the trigger never sees.
--
-- 675 is deployed and must not be edited: this migration drops and replaces
-- the CHECK under the constraint's original name (Postgres does not version
-- CHECK constraints, so replacing it in place is the only way to fix its
-- definition; the name stays put for anything that already refers to it by
-- name, e.g. error-message parsing).

DO $$
BEGIN
  -- Probe before touching the constraint: if a violating row already exists,
  -- VALIDATE below would fail anyway, but naming the rows here gives Hein
  -- something to act on instead of a bare constraint-violation error.
  IF EXISTS (
    SELECT 1 FROM bank_transactions
    WHERE feed_state <> 'posted' AND auto_post_run_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'R-097: % non-posted bank_transactions row(s) already carry an auto_post_run_id (ids: %)',
      (SELECT count(*) FROM bank_transactions WHERE feed_state <> 'posted' AND auto_post_run_id IS NOT NULL),
      (SELECT string_agg(id::text, ', ') FROM (
        SELECT id FROM bank_transactions
        WHERE feed_state <> 'posted' AND auto_post_run_id IS NOT NULL
        LIMIT 20
      ) ids);
  END IF;

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bank_tx_nonposted_unlinked' AND conrelid = 'bank_transactions'::regclass) THEN
    ALTER TABLE bank_transactions DROP CONSTRAINT bank_tx_nonposted_unlinked;
  END IF;

  ALTER TABLE bank_transactions ADD CONSTRAINT bank_tx_nonposted_unlinked
    CHECK (feed_state = 'posted'
           OR (status = 'imported' AND matched_journal_line_id IS NULL AND reconciliation_id IS NULL
               AND provisional_je_id IS NULL AND allocation_type IS NULL AND auto_post_run_id IS NULL))
    NOT VALID;
  ALTER TABLE bank_transactions VALIDATE CONSTRAINT bank_tx_nonposted_unlinked;
END
$$;
