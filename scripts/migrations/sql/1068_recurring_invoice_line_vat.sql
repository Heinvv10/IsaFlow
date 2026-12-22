-- 1068_recurring_invoice_line_vat.sql
-- Per-line VAT on recurring invoice templates (per-line VAT programme, item 4): a template line carries its own VAT
-- TYPE and the VAT it charges, as a customer invoice line (1008), a quote line (1024) and a sales order line (1064) do,
-- so the invoice each run mints is a per-line-VAT invoice with the template's types and mode.
--
-- WHAT.
--   recurring_invoices.amounts_are  TEXT NULL: 'exclusive' | 'inclusive', how the template lines' UNIT PRICES were
--                                   entered. NULL = a LEGACY template (one header tax_rate, untyped lines), which runs
--                                   EXACTLY as before this migration (recurringInvoiceRun's legacy arm) until someone
--                                   edits its lines and saves it. Set by every template the new code writes, including
--                                   one written for a company not registered for VAT (untyped lines, 'exclusive', rate 0).
--   recurring_invoices.line_items   (JSONB, unchanged column) a TYPED line object gains
--                                   vatType   the line's VAT type, ledger spelling (VatType, gl.types);
--                                   amount    the line's NET, as priced when the template was saved;
--                                   taxAmount the VAT the line charges, rounded on the line (shared/vatLineAmounts);
--                                   taxRate   the rate of its type on the date it was priced.
--                                   An untyped line stays { description, quantity, unitPrice }.
-- Why JSONB and not a lines table: every reader (the run, the edit page, mapRow, the 13-week cash forecast, the customer
-- merge) reads line_items, and a template is replaced whole on every edit; a table would move all of them for no gain.
--
-- The CHECKs bind only rows the new code wrote (amounts_are set): a legacy row's JSON was stored as the caller sent it
-- and is never re-read for these keys (the run classifies by amounts_are), so it is not judged. On a new row a line
-- carries vatType and taxAmount both or neither, and a vatType is one of the ledger's (1008 / 1024 / 1064's list).
-- Nothing is backfilled or re-taxed: a legacy template keeps its figures and its header rate.
--
-- Backwards compatible: a nullable column with no default, so the colour still serving old code keeps writing NULL
-- (its templates are legacy). Locks: ADD COLUMN takes ACCESS EXCLUSIVE on recurring_invoices for a catalogue-only
-- change; each CHECK is added NOT VALID, then VALIDATEd (the 1008 / 1024 / 1064 convention). Held to this file's COMMIT.
--
-- !!! ROLLBACK HAZARD: scripts/rollback-deploy.sh restores CODE ONLY. Code from before this migration does not read
-- !!! amounts_are or a line's vatType / taxAmount: once any template is TYPED, the old run mints it at ONE header rate
-- !!! (tax_rate = the template's highest line rate) on the lines' unit prices, so an EXEMPT or ZERO-RATED line is
-- !!! charged the standard rate, and an INCLUSIVE template is taxed again on its VAT-inclusive prices (overcharging by
-- !!! the VAT), every run, posted. Before rolling back past this migration check
-- !!!   SELECT count(*) FROM recurring_invoices WHERE amounts_are IS NOT NULL AND status IN ('active', 'paused');
-- !!! and if it is not 0, treat it as a human-gated incident (roll FORWARD instead, or pause every such template).
--
-- Rollback (code first, only while no template is typed): drop the three CHECKs and amounts_are.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

ALTER TABLE public.recurring_invoices ADD COLUMN IF NOT EXISTS amounts_are TEXT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'recurring_invoices_amounts_are_check'
                    AND conrelid = 'public.recurring_invoices'::regclass) THEN
    ALTER TABLE public.recurring_invoices ADD CONSTRAINT recurring_invoices_amounts_are_check
      CHECK (amounts_are IS NULL OR amounts_are IN ('exclusive', 'inclusive')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'recurring_invoices_line_vat_pair'
                    AND conrelid = 'public.recurring_invoices'::regclass) THEN
    ALTER TABLE public.recurring_invoices ADD CONSTRAINT recurring_invoices_line_vat_pair
      CHECK (amounts_are IS NULL OR NOT jsonb_path_exists(line_items,
        '$[*] ? ((exists(@.vatType) && !exists(@.taxAmount)) || (exists(@.taxAmount) && !exists(@.vatType)))')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'recurring_invoices_line_vat_type_check'
                    AND conrelid = 'public.recurring_invoices'::regclass) THEN
    ALTER TABLE public.recurring_invoices ADD CONSTRAINT recurring_invoices_line_vat_type_check
      CHECK (amounts_are IS NULL OR NOT jsonb_path_exists(line_items,
        '$[*] ? (exists(@.vatType) && !(@.vatType == "standard" || @.vatType == "zero_rated" || @.vatType == "exempt"
          || @.vatType == "capital_goods" || @.vatType == "export" || @.vatType == "imported" || @.vatType == "reverse_charge"
          || @.vatType == "bad_debt" || @.vatType == "no_vat"))')) NOT VALID;
  END IF;
END $$;
ALTER TABLE public.recurring_invoices VALIDATE CONSTRAINT recurring_invoices_amounts_are_check;
ALTER TABLE public.recurring_invoices VALIDATE CONSTRAINT recurring_invoices_line_vat_pair;
ALTER TABLE public.recurring_invoices VALIDATE CONSTRAINT recurring_invoices_line_vat_type_check;

COMMENT ON COLUMN public.recurring_invoices.amounts_are IS
  'exclusive | inclusive: how the template lines'' unit prices were entered. NULL: a legacy template (one header tax_rate, untyped lines) that runs as before migration 1068.';
