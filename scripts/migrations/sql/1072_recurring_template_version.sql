-- 1072_recurring_template_version.sql (#2049)
-- recurring_transaction_templates.version: how many times the row has changed. The edit form sends every field back, the
-- next run date included, so a form loaded before a run would restore the old date and the next run would make a second
-- document. The save names the version it loaded and is refused when it is older (recurringTemplateEditBasis).
--
-- A trigger moves it, not the application: every writer counts (an edit, a run, a pause, a customer merge, and the build
-- from before this migration, which serves during a deploy and after a rollback). A writer cannot set it. An update that
-- changes nothing does not move it. SECURITY INVOKER: no app_definer_reviews row (930).
--
-- The colour still serving old code is unaffected: the column has a constant default (no table rewrite) and its form
-- sends no version. Rollback (code only): the column and trigger can stay.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

ALTER TABLE public.recurring_transaction_templates ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1;

COMMENT ON COLUMN public.recurring_transaction_templates.version IS
  'Moved by trigger on every change of the row; an edit based on an older value is refused.';

CREATE OR REPLACE FUNCTION public.bump_recurring_transaction_template_version() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  NEW.version := OLD.version + 1;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS trg_recurring_transaction_templates_version ON public.recurring_transaction_templates;
CREATE TRIGGER trg_recurring_transaction_templates_version
  BEFORE UPDATE ON public.recurring_transaction_templates
  FOR EACH ROW WHEN (OLD.* IS DISTINCT FROM NEW.*)
  EXECUTE FUNCTION public.bump_recurring_transaction_template_version();
