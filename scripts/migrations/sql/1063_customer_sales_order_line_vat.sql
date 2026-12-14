-- 1063_customer_sales_order_line_vat.sql
-- Per-line VAT on customer sales orders (per-line VAT programme), the columns migrations 1008 and 1024 gave customer
-- invoices and quotes: an order line carries its own VAT TYPE and the VAT it charges, so a quote converts to an order
-- with its types, mode and prices unchanged, and the order converts to an invoice whose lines carry the same types.
--
-- WHAT.
--   customer_sales_order_items.vat_type    TEXT NULL: the line's VAT type, in the ledger's spelling (VatType, gl.types).
--   customer_sales_order_items.tax_amount  NUMERIC(15,2) (already there, migration 247, DEFAULT 0, never written by any
--                                          code): the VAT the line charges, rounded on the line (shared/vatLineAmounts).
--                                          Its DEFAULT is dropped and the legacy zeros are cleared to NULL, so a legacy
--                                          line reads untyped and the pair CHECK holds. Both NULL or both set.
--   customer_sales_orders.amounts_are      TEXT NULL: 'exclusive' | 'inclusive', how the lines' UNIT PRICES were entered.
--                                          NULL reads as exclusive. A line's line_total is its NET on every order.
-- A line is TYPED when vat_type and tax_amount are set. NULL is a legacy document-rate order (or one written for a
-- company not registered for VAT), which reads and converts exactly as before: no figure is re-priced. The vat_type
-- CHECK is the ledger's full list, as 1008's and 1024's (tests/unit/services/ar/customerSalesOrderLineVatCheck.test.ts
-- pins it to VatType); what an order line may be WRITTEN with is narrower (shared/vatTypes DOCUMENT_LINE_VAT_TYPES).
--
-- unit_price is NOT widened: it is numeric(15,2), as customer_quote_lines.unit_price (migration 253) is, so an inclusive
-- quote's price converts to the order exactly as stored.
--
-- Backwards compatible: nullable columns with no default, so the colour still serving old code keeps writing NULL (the
-- dropped default is what lets an old-code INSERT, which names no tax_amount, pass the pair CHECK).
-- Locks: ADD COLUMN / DROP DEFAULT take ACCESS EXCLUSIVE on both tables for a catalogue-only change; the UPDATE rewrites
-- the legacy rows' tax_amount (0 -> NULL; no reader treats the two differently, no writer ever set it). Held to this
-- file's COMMIT. Each CHECK is added NOT VALID, then VALIDATEd (the 1008 / 1024 convention).
--
-- !!! ROLLBACK HAZARD: scripts/rollback-deploy.sh restores CODE ONLY. Code from before this migration does not read
-- !!! vat_type / tax_amount / amounts_are: once any order line is TYPED, the old code edits and invoices it as an untyped
-- !!! line (an EXEMPT line comes back as an untyped 0% line, another VAT201 field; an INCLUSIVE order's edit re-taxes its
-- !!! VAT-inclusive unit price on top, overcharging by the VAT). Before rolling back past this migration check
-- !!!   SELECT count(*) FROM customer_sales_order_items WHERE vat_type IS NOT NULL;
-- !!! and if it is not 0, treat it as a human-gated incident (roll FORWARD instead, or hold every typed draft order).
--
-- Rollback (code first, only while no line is typed): drop the three CHECKs, vat_type and amounts_are; restore
-- tax_amount's DEFAULT 0 (the cleared zeros may stay NULL: nothing reads them).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

ALTER TABLE public.customer_sales_order_items ADD COLUMN IF NOT EXISTS vat_type TEXT NULL;
ALTER TABLE public.customer_sales_order_items ADD COLUMN IF NOT EXISTS tax_amount NUMERIC(15,2) NULL;
ALTER TABLE public.customer_sales_order_items ALTER COLUMN tax_amount DROP DEFAULT;
ALTER TABLE public.customer_sales_orders ADD COLUMN IF NOT EXISTS amounts_are TEXT NULL;

UPDATE public.customer_sales_order_items SET tax_amount = NULL
 WHERE vat_type IS NULL AND tax_amount IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'customer_sales_order_items_vat_type_check'
                    AND conrelid = 'public.customer_sales_order_items'::regclass) THEN
    ALTER TABLE public.customer_sales_order_items ADD CONSTRAINT customer_sales_order_items_vat_type_check
      CHECK (vat_type IS NULL OR vat_type IN ('standard', 'zero_rated', 'exempt', 'capital_goods', 'export', 'imported',
                                              'reverse_charge', 'bad_debt', 'no_vat')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'customer_sales_order_items_vat_type_tax_amount_pair'
                    AND conrelid = 'public.customer_sales_order_items'::regclass) THEN
    ALTER TABLE public.customer_sales_order_items ADD CONSTRAINT customer_sales_order_items_vat_type_tax_amount_pair
      CHECK ((vat_type IS NULL) = (tax_amount IS NULL)) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'customer_sales_orders_amounts_are_check'
                    AND conrelid = 'public.customer_sales_orders'::regclass) THEN
    ALTER TABLE public.customer_sales_orders ADD CONSTRAINT customer_sales_orders_amounts_are_check
      CHECK (amounts_are IS NULL OR amounts_are IN ('exclusive', 'inclusive')) NOT VALID;
  END IF;
END $$;
ALTER TABLE public.customer_sales_order_items VALIDATE CONSTRAINT customer_sales_order_items_vat_type_check;
ALTER TABLE public.customer_sales_order_items VALIDATE CONSTRAINT customer_sales_order_items_vat_type_tax_amount_pair;
ALTER TABLE public.customer_sales_orders VALIDATE CONSTRAINT customer_sales_orders_amounts_are_check;

COMMENT ON COLUMN public.customer_sales_order_items.vat_type IS
  'The line''s VAT type (ledger spelling, gl.types VatType). Set with tax_amount or not at all. NULL: a legacy document-rate line (migration 1063).';
COMMENT ON COLUMN public.customer_sales_order_items.tax_amount IS
  'The VAT the line charges, rounded on the line (shared/vatLineAmounts). Set with vat_type or not at all (migration 1063).';
COMMENT ON COLUMN public.customer_sales_orders.amounts_are IS
  'exclusive | inclusive: how the lines'' unit prices were entered; a line''s line_total is its net either way. NULL reads as exclusive (migration 1063).';
