-- 1074: a cancelled bill that a person typed frees its supplier invoice number (#1659).
--
-- WHY. A posted bill cannot be edited: it is cancelled and entered again. Migration 987's unique index covered cancelled
-- bills, so the replacement was refused under the number on the supplier's own document.
--
-- WHAT. The same index (name and key unchanged) no longer holds a bill that is cancelled AND has no external_ref. A bill
-- from another system keeps its number when cancelled, so a resend of the same source document is still refused.
-- status is nullable: IS NOT DISTINCT FROM keeps a row with no status in the index.
--
-- SAFE ON EXISTING DATA. The new index covers a subset of the rows 987's covered, with the same key, so CREATE cannot
-- fail. Code from before this migration runs unchanged on it, after a code rollback too.
--
-- Rollback (down SQL), only while no two bills share (supplier, number, source) among live and freed rows:
--   DROP INDEX IF EXISTS uq_supplier_invoices_supplier_number;
--   CREATE UNIQUE INDEX uq_supplier_invoices_supplier_number
--     ON supplier_invoices (company_id, supplier_id, invoice_number,
--       (COALESCE(external_system, '')), (COALESCE(external_ref, '')))
--     WHERE deleted_at IS NULL AND invoice_number <> '';

SET LOCAL lock_timeout = '5s';

DROP INDEX IF EXISTS uq_supplier_invoices_supplier_number;

CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_invoices_supplier_number
  ON supplier_invoices (
    company_id, supplier_id, invoice_number,
    (COALESCE(external_system, '')), (COALESCE(external_ref, ''))
  )
  WHERE deleted_at IS NULL AND invoice_number <> ''
    AND NOT (status IS NOT DISTINCT FROM 'cancelled' AND COALESCE(external_ref, '') = '');
