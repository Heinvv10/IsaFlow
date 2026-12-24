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
--   recurring_invoices.version     INT NOT NULL DEFAULT 1: bumped by every template EDIT (recurring-invoices PUT; on a
--                                   legacy row also the previous API's edit, by the trigger below) and by nothing else
--                                   (not a run, not a pause): the edit page sends the version it loaded and
--                                   a save from an older one is refused (recurringInvoiceEditBasis), so a stale page
--                                   cannot write its lines over someone else's save.
--   trg_recurring_invoices_line_edit_version  BEFORE INSERT, and BEFORE UPDATE OF line_items or the header figures
--                                   (subtotal, tax_amount, total_amount, tax_rate). Stops the build from before this
--                                   migration (the colour still serving it during a deploy, or after a code-only rollback)
--                                   from writing a template the run would then mint wrong:
--                                   (1) a row WITHOUT amounts_are whose line_items gain a vatType (inserted with one, or
--                                       updated to carry one where its lines had none): the current page's lines posted
--                                       to the previous API, stored as legacy with one header rate on top. The previous
--                                       page's own lines (no types) still write a legacy template as before, and a row
--                                       from before this migration whose JSON already held a stray vatType key can still
--                                       be rewritten (a legacy template is legacy whatever its line JSON holds);
--                                   (2) on a template written since this migration (amounts_are set), any update that
--                                       changes line_items OR a header figure without bumping the version. Every edit of
--                                       the new code bumps the version in the very statement that writes them (the PUT's
--                                       UPDATE, or rearrangeTemplateLines for a kept re-order); code from before this
--                                       migration never does, so its edit is refused whatever it writes (untyped lines,
--                                       GET-copied lines with stale per-line VAT, identical lines with a header
--                                       recalculated at one rate). Not judged: a legacy template's update (amounts_are
--                                       NULL, lines without types), and updates that touch neither the lines nor the
--                                       figures (the run's advance, a pause, a customer merge, an edit of the name or dates).
--                                   (3) not a refusal: on a LEGACY row (amounts_are NULL before and after), an update that
--                                       changes line_items or a header figure WITHOUT bumping the version (the previous
--                                       API's edit) has its version advanced by one here, so a page loaded before it is
--                                       refused its save as out of date (recurringInvoiceEditBasis). A writer that bumped
--                                       it already (every edit of the new code) is left as it is: one bump, never two.
--                                   The older build answers its own generic 400 ('Update failed') to this refusal; the
--                                   error MESSAGE says what happened, since drivers log it.
--                                   SECURITY INVOKER: no app_definer_reviews row (930).
--
-- Backwards compatible: amounts_are is nullable with no default, so the colour still serving old code keeps writing
-- NULL (its templates are legacy); version has a constant default (no table rewrite). Locks: ADD COLUMN, the NOT VALID
-- CHECKs and CREATE TRIGGER take ACCESS EXCLUSIVE on recurring_invoices for catalogue changes; the three VALIDATEs then
-- scan the table (one row per template: small), and the whole file holds its locks to its COMMIT (one transaction: the
-- runner applies a file as one), so writers to recurring_invoices wait for the scan. lock_timeout bounds the wait for
-- the lock; a held table fails the file with nothing recorded: rerun it.
--
-- !!! ROLLBACK HAZARD: scripts/rollback-deploy.sh restores CODE ONLY. Code from before this migration does not read
-- !!! amounts_are or a line's vatType / taxAmount: its run judges a TYPED template by ONE header rate (tax_rate = the
-- !!! template's highest line rate) over the lines' unit prices, against the stored header within a tolerance of a cent
-- !!! per line (at most R1):
-- !!!   - a template mixing rates (a standard line beside a zero-rated or exempt one), or entered INCLUSIVE, does not
-- !!!     agree with that beyond the tolerance and the old run REFUSES it: it stops invoicing until the new code is back;
-- !!!   - an EXEMPT-only template runs at 0% as untyped lines, so it is reported as zero-rated (VAT201 field 2), not as
-- !!!     exempt (field 3);
-- !!!   - a standard-only template whose per-line VAT differs by cents from VAT on its subtotal passes that tolerance and
-- !!!     runs at the header-rate figure (seven lines of R14.29: R115.03, against R115.01 stored).
-- !!! Before rolling back past this migration check
-- !!!   SELECT count(*) FROM recurring_invoices WHERE amounts_are IS NOT NULL AND status IN ('active', 'paused');
-- !!! and if it is not 0, roll FORWARD instead, or pause every such template first.
--
-- A rollback (scripts/rollback-deploy.sh) switches nginx back to the older build while tabs on the new build may be open:
-- those pages then call the older API, which the trigger protects only partly; an ordinary release routes every request
-- to the new build after the nginx switch.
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

CREATE OR REPLACE FUNCTION public.recurring_invoices_line_edit_version_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  -- (1) Typed lines on a template without a VAT mode: inserted, or gained by its lines.
  IF NEW.amounts_are IS NULL
     AND jsonb_path_exists(NEW.line_items, '$[*] ? (exists(@.vatType))')
     AND (TG_OP = 'INSERT' OR NOT jsonb_path_exists(OLD.line_items, '$[*] ? (exists(@.vatType))')) THEN
    RAISE EXCEPTION 'recurring invoice %: this template was written by an out-of-date page or client; reload and try again', NEW.id
      USING ERRCODE = '23514', CONSTRAINT = 'recurring_invoices_line_edit_version';
  END IF;
  -- (2) A per-line VAT template's lines or figures changed without a version bump.
  IF TG_OP = 'UPDATE'
     AND OLD.amounts_are IS NOT NULL
     AND NEW.version IS NOT DISTINCT FROM OLD.version
     AND (NEW.line_items IS DISTINCT FROM OLD.line_items
          OR NEW.subtotal IS DISTINCT FROM OLD.subtotal OR NEW.tax_amount IS DISTINCT FROM OLD.tax_amount
          OR NEW.total_amount IS DISTINCT FROM OLD.total_amount OR NEW.tax_rate IS DISTINCT FROM OLD.tax_rate) THEN
    RAISE EXCEPTION 'recurring invoice %: this template was edited by an out-of-date page or client; reload and try again', OLD.id
      USING ERRCODE = '23514', CONSTRAINT = 'recurring_invoices_line_edit_version';
  END IF;
  -- (3) A legacy template's lines or figures changed by a writer that did not bump the version: bump it here, once.
  IF TG_OP = 'UPDATE'
     AND OLD.amounts_are IS NULL AND NEW.amounts_are IS NULL
     AND NEW.version IS NOT DISTINCT FROM OLD.version
     AND (NEW.line_items IS DISTINCT FROM OLD.line_items
          OR NEW.subtotal IS DISTINCT FROM OLD.subtotal OR NEW.tax_amount IS DISTINCT FROM OLD.tax_amount
          OR NEW.total_amount IS DISTINCT FROM OLD.total_amount OR NEW.tax_rate IS DISTINCT FROM OLD.tax_rate) THEN
    NEW.version := OLD.version + 1;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_recurring_invoices_line_edit_version ON public.recurring_invoices;
CREATE TRIGGER trg_recurring_invoices_line_edit_version
  BEFORE INSERT OR UPDATE OF line_items, subtotal, tax_amount, total_amount, tax_rate ON public.recurring_invoices
  FOR EACH ROW EXECUTE FUNCTION public.recurring_invoices_line_edit_version_guard();
ALTER TABLE public.recurring_invoices ENABLE ALWAYS TRIGGER trg_recurring_invoices_line_edit_version;
REVOKE ALL ON FUNCTION public.recurring_invoices_line_edit_version_guard() FROM PUBLIC;

COMMENT ON COLUMN public.recurring_invoices.version IS
  'Bumped by every template edit and by nothing else; an edit based on an older version is refused (migration 1068).';
COMMENT ON COLUMN public.recurring_invoices.amounts_are IS
  'exclusive | inclusive: how the template lines'' unit prices were entered. NULL: a legacy template (one header tax_rate, untyped lines) that runs as before migration 1068.';
