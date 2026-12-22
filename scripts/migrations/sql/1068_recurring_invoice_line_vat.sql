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
--   recurring_invoices.version     INT NOT NULL DEFAULT 1: bumped by every template EDIT (recurring-invoices PUT) and by
--                                   nothing else (not a run, not a pause): the edit page sends the version it loaded and
--                                   a save from an older one is refused (recurringInvoiceEditBasis), so a stale page
--                                   cannot write its lines over someone else's save.
--   trg_recurring_invoices_typed_lines_kept  BEFORE UPDATE OF line_items: refuses an update that CHANGES the lines so
--                                   that any line carries no VAT type, over a template whose stored lines carry them,
--                                   keeping amounts_are as it was and NOT bumping the version (a line_items listed in a SET
--                                   but left as it was is not judged). Every edit of the new code bumps the version in the
--                                   statement that writes its lines. That is the write of code from before this migration
--                                   (its edit knows neither the types nor the version): the colour still serving it during
--                                   a deploy, or after a code-only rollback. It would read typed figures as one header
--                                   rate. The new code's edits bump the version; the run and a customer merge do not
--                                   write line_items; a legacy or no-VAT template's untyped lines are not judged.
--                                   SECURITY INVOKER: no app_definer_reviews row (930).
--
-- Backwards compatible: amounts_are is nullable with no default, so the colour still serving old code keeps writing
-- NULL (its templates are legacy); version has a constant default (no table rewrite). Locks: ADD COLUMN, the NOT VALID
-- CHECKs and CREATE TRIGGER take ACCESS EXCLUSIVE on recurring_invoices for catalogue changes; the two VALIDATEs then
-- scan the table (one row per template: small), and the whole file holds its locks to its COMMIT (one transaction: the
-- runner applies a file as one), so writers to recurring_invoices wait for the scan. lock_timeout bounds the wait for
-- the lock; a held table fails the file with nothing recorded: rerun it.
--
-- !!! ROLLBACK HAZARD: scripts/rollback-deploy.sh restores CODE ONLY. Code from before this migration does not read
-- !!! amounts_are or a line's vatType / taxAmount: once any template is TYPED, the old run mints it at ONE header rate
-- !!! (tax_rate = the template's highest line rate) on the lines' unit prices, so an EXEMPT or ZERO-RATED line is
-- !!! charged the standard rate, and an INCLUSIVE template is taxed again on its VAT-inclusive prices (overcharging by
-- !!! the VAT), every run, posted. Before rolling back past this migration check
-- !!!   SELECT count(*) FROM recurring_invoices WHERE amounts_are IS NOT NULL AND status IN ('active', 'paused');
-- !!! and if it is not 0, treat it as a human-gated incident (roll FORWARD instead, or pause every such template).
--
-- Rollback (code first, only while no template is typed): drop the trigger and its function, the three CHECKs,
-- amounts_are and version. With typed templates present the trigger is what stops the old code damaging them: keep it.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

ALTER TABLE public.recurring_invoices ADD COLUMN IF NOT EXISTS amounts_are TEXT NULL;
ALTER TABLE public.recurring_invoices ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1;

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

CREATE OR REPLACE FUNCTION public.recurring_invoices_typed_lines_kept_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.line_items IS DISTINCT FROM OLD.line_items
     AND OLD.amounts_are IS NOT NULL
     AND NEW.amounts_are IS NOT DISTINCT FROM OLD.amounts_are
     AND NEW.version IS NOT DISTINCT FROM OLD.version
     AND jsonb_path_exists(OLD.line_items, '$[*] ? (exists(@.vatType))')
     AND jsonb_typeof(NEW.line_items) = 'array'
     AND jsonb_path_exists(NEW.line_items, '$[*] ? (!exists(@.vatType))') THEN
    RAISE EXCEPTION 'recurring invoice % has lines with VAT types; this write carries none and is not a current edit: reload and edit it again', OLD.id
      USING ERRCODE = '23514', CONSTRAINT = 'recurring_invoices_typed_lines_kept';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_recurring_invoices_typed_lines_kept ON public.recurring_invoices;
CREATE TRIGGER trg_recurring_invoices_typed_lines_kept BEFORE UPDATE OF line_items ON public.recurring_invoices
  FOR EACH ROW EXECUTE FUNCTION public.recurring_invoices_typed_lines_kept_guard();
ALTER TABLE public.recurring_invoices ENABLE ALWAYS TRIGGER trg_recurring_invoices_typed_lines_kept;
REVOKE ALL ON FUNCTION public.recurring_invoices_typed_lines_kept_guard() FROM PUBLIC;

COMMENT ON COLUMN public.recurring_invoices.version IS
  'Bumped by every template edit and by nothing else; an edit based on an older version is refused (migration 1068).';
COMMENT ON COLUMN public.recurring_invoices.amounts_are IS
  'exclusive | inclusive: how the template lines'' unit prices were entered. NULL: a legacy template (one header tax_rate, untyped lines) that runs as before migration 1068.';
