-- 717: credit_notes.cancelled_applied_amount — what a cancelled note had applied
--
-- cancelCreditNote un-applies `applied_amount` from the linked invoice and
-- then zeroes it, so a cancelled note carries no record of what it took off
-- the invoice while it was live. The ageing's point-in-time rewind
-- (shared/agingRewind) needs exactly that figure: for every as-at date on
-- which the note was still in force it has to put the credit back, and with
-- the column zeroed it put back 0 — past ageing read the note as never having
-- existed while the GL still carried it (R-074).
--
-- A SEPARATE column, not an un-zeroed applied_amount: applied_amount is read
-- as "credit consumed by the linked invoice" by the MCP credit-note tools and
-- is reachable from the natural-language query surface, neither of which is
-- bound to filter on status. This column is written only on cancel and read
-- only by the rewind.
--
-- No backfill: rows cancelled before this migration were already zeroed and
-- nothing records their applied figure. They stay at 0.

ALTER TABLE credit_notes
  ADD COLUMN IF NOT EXISTS cancelled_applied_amount NUMERIC(15,2) NOT NULL DEFAULT 0;
