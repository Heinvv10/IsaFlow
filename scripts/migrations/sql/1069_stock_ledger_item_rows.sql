-- 1069: Stock ledger on items, Phase C1 slice 1: quantities only, posts nothing (docs/design/items-inventory-po-mcp.md, "Phase C
-- ruling and split").
--
-- WHAT.
--   stock_movements   takes rows for an ITEM (item_id, no product_id) beside the legacy rows for a product.
--     product_id            becomes nullable; stock_movements_product_or_item: a row names a product or an item.
--     movement_date DATE    the day the stock moved (created_at is when the row was written). NULL on product rows.
--     source_line_id UUID   the document line that wrote the row. stock_movements_source_line_key (unique on company_id,
--                           reference_type, source_line_id, reversals excluded): one source line writes one movement.
--     reverses_movement_id  the row this one takes back. stock_movements_reverses_key: a row is reversed once.
--                           stock_movements_reversal_fkey is the self foreign key, on (reverses_movement_id, company_id, item_id,
--                           warehouse_id, quantity): a reversal is of the same company, item, warehouse and quantity as its original.
--                           A foreign key on the id alone would let one company's row name (and so use up) another company's.
--     quantity              NUMERIC(15,2) -> NUMERIC(19,4). items.current_qty NUMERIC(12,4) -> NUMERIC(19,4), so the cache holds what
--                           the rows can (a goods receipt line holds up to 9999999999999.99).
--     movement_type         gains issue (out), grn_reversal (out) and issue_reversal (in).
--     stock_movements_item_row: an item row (product_id NULL) has company_id, movement_date and warehouse_id, a positive quantity (a
--                           NaN is refused: Postgres sorts it above every number), a type that is a change (never 'count') and NO
--                           COST: unit_cost and total_cost are NULL, not the columns' default 0.
--     stock_movements_reversal_shape: only an item row reverses, never itself; the two *_reversal types always do.
--     stock_movements_source_line_named: a source_line_id comes with its reference_type (NULLs are distinct in a unique index).
--     stock_movements_company_warehouse_fkey: a row's warehouse belongs to the row's company, (company_id, warehouse_id) ->
--                           warehouses(company_id, id). So an item row can never name a seeded warehouse with no company.
--   APPEND-ONLY.  An item row never changes and the app roles never delete one:
--     privileges            app_user (and app_service, which inherits it), platform_admin and the Supabase API roles lose UPDATE and
--                           DELETE. app_user gets UPDATE back on item_id alone: the item merge re-points the legacy product rows that
--                           name the duplicate (duplicateMergeService). Nothing in the app deletes a movement (census 2026-12-23).
--     stock_movements_item_rows_append_only (BEFORE UPDATE, every role): an item row is never updated, nor a product row made into
--                           one. No role is exempt, so there is no role test to steer.
--   items_keep_tracking_with_stock (AFTER UPDATE OF inventory_tracked, item_type): tracking is not turned off on an item that has
--                           stock movements, whichever path writes it. It runs with the row lock held, so it sees a movement a
--                           concurrent receipt committed while the update waited.
--   items_current_qty_is_stock (AFTER INSERT OR UPDATE OF current_qty, inventory_tracked, on a tracked item): current_qty is the signed
--                           sum of the item's own rows, whoever writes it; any other value is refused. An update that leaves the value
--                           as it was passes, so an item tracked before this migration with a quantity typed in by hand can still be
--                           edited (its first stock movement corrects it). Turning tracking on sets the sum, replacing what was typed.
--                           It guards items only: a movement inserted by raw SQL without refreshing the item is not caught.
--   Both are AFTER triggers on purpose. With a BEFORE UPDATE row trigger on the table PostgreSQL picks the row lock from the columns
--                           an UPDATE names, not from the values that change, so every item edit (they all name `code`) would lock
--                           FOR UPDATE and wait on, or deadlock with, document lines that hold the item FOR KEY SHARE.
--   warehouses        location_type (warehouse / site / vehicle, default warehouse); one default per company
--                     (warehouses_company_default_key). The unique code per company (warehouses_company_id_code_key, 244b) and row
--                     security (tenant_isolation, FORCE) already exist and are not touched. The seeded MAIN row has no company: no
--                     tenant session can see it.
--
-- stock_row_fill_company (1005) is unchanged: with product_id NULL its lookup finds nothing and company_id stays NULL, which
-- stock_movements_item_row then refuses.
--
-- NO SECURITY DEFINER function is added or changed (nothing for app_definer_reviews), and no table (nothing for migration-rls.baseline).
--
-- LOCKS. ACCESS EXCLUSIVE on stock_movements for the whole migration (quantity's new scale rewrites the table; 240 rows on
--   production when 1005 was written) and briefly on items (a wider precision is a catalog change, no rewrite) and warehouses.
--   lock_timeout 5s turns a blocked lock into a failed, retryable migration.
--
-- OLD COLOUR. It inserts product rows only (POST /stock-adjustments), which every new CHECK accepts, reads quantity through Number(), and
--   its item merge UPDATEs item_id only, which app_user keeps; on an item row that UPDATE is refused and the merge rolls back whole.
--   It cancels a goods received note WITHOUT reversing its stock movements: after a code-only rollback, a note whose movements the new
--   code wrote must not be cancelled until the new code is back (the stock would stay on hand).
--   Its item edit names current_qty in every UPDATE and passes while the value is unchanged; a PUT that sends another quantity for a
--   tracked item is refused with 23514 (a 500 there, nothing written). Its bulk upsert may turn tracking on.
--
-- Rollback (down SQL; roll the code back first, and only while there is no item row: they are the stock record):
--   DROP TRIGGER IF EXISTS items_current_qty_is_stock ON public.items; DROP FUNCTION IF EXISTS public.items_current_qty_is_stock();
--   DROP TRIGGER IF EXISTS items_keep_tracking_with_stock ON public.items; DROP FUNCTION IF EXISTS public.items_keep_tracking_with_stock();
--   DROP TRIGGER IF EXISTS stock_movements_item_rows_append_only ON public.stock_movements;
--   DROP FUNCTION IF EXISTS public.stock_movements_item_rows_append_only();
--   GRANT UPDATE, DELETE ON public.stock_movements TO app_user, platform_admin;
--   ALTER TABLE public.stock_movements DROP CONSTRAINT IF EXISTS stock_movements_reversal_fkey, DROP CONSTRAINT IF EXISTS
--     stock_movements_company_warehouse_fkey, DROP CONSTRAINT IF EXISTS stock_movements_item_row, DROP CONSTRAINT IF EXISTS
--     stock_movements_reversal_shape, DROP CONSTRAINT IF EXISTS stock_movements_source_line_named, DROP CONSTRAINT IF EXISTS
--     stock_movements_product_or_item, DROP CONSTRAINT IF EXISTS stock_movements_movement_type_check;
--   ALTER TABLE public.stock_movements ADD CONSTRAINT stock_movements_movement_type_check CHECK (movement_type IN ('purchase', 'sale',
--     'adjustment_in', 'adjustment_out', 'transfer_in', 'transfer_out', 'write_off', 'count', 'grn', 'return_in', 'return_out'));
--   DROP INDEX IF EXISTS public.stock_movements_reversal_target_key, public.stock_movements_reverses_key,
--     public.stock_movements_source_line_key, public.idx_stock_movements_item_balance, public.idx_stock_movements_item_source,
--     public.warehouses_company_default_key, public.warehouses_company_id_id_key;
--   ALTER TABLE public.stock_movements DROP COLUMN IF EXISTS reverses_movement_id, DROP COLUMN IF EXISTS source_line_id,
--     DROP COLUMN IF EXISTS movement_date, ALTER COLUMN product_id SET NOT NULL;
--   ALTER TABLE public.warehouses DROP COLUMN IF EXISTS location_type;
--   SELECT public.app_service_sync_policies();
--   (quantity and current_qty stay NUMERIC(19,4): narrowing them could round.)

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- ── warehouses ───────────────────────────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.warehouses ADD COLUMN IF NOT EXISTS location_type TEXT NOT NULL DEFAULT 'warehouse';
ALTER TABLE public.warehouses DROP CONSTRAINT IF EXISTS warehouses_location_type_check;
ALTER TABLE public.warehouses ADD CONSTRAINT warehouses_location_type_check
  CHECK (location_type IN ('warehouse', 'site', 'vehicle')) NOT VALID;
ALTER TABLE public.warehouses VALIDATE CONSTRAINT warehouses_location_type_check;

-- No code ever wrote a second default; if a company has two, the oldest stays, so the unique index can be built.
UPDATE public.warehouses w SET is_default = false
 WHERE w.is_default AND w.company_id IS NOT NULL
   AND EXISTS (SELECT 1 FROM public.warehouses o WHERE o.company_id = w.company_id AND o.is_default
                AND (COALESCE(o.created_at, '-infinity'), o.id) < (COALESCE(w.created_at, '-infinity'), w.id));
CREATE UNIQUE INDEX IF NOT EXISTS warehouses_company_default_key ON public.warehouses (company_id) WHERE is_default;
CREATE UNIQUE INDEX IF NOT EXISTS warehouses_company_id_id_key ON public.warehouses (company_id, id);

-- ── stock_movements: columns ─────────────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.stock_movements ALTER COLUMN product_id DROP NOT NULL;
ALTER TABLE public.stock_movements ADD COLUMN IF NOT EXISTS movement_date DATE;
ALTER TABLE public.stock_movements ADD COLUMN IF NOT EXISTS source_line_id UUID;
ALTER TABLE public.stock_movements ADD COLUMN IF NOT EXISTS reverses_movement_id UUID;
ALTER TABLE public.stock_movements ALTER COLUMN quantity TYPE NUMERIC(19,4);
ALTER TABLE public.items ALTER COLUMN current_qty TYPE NUMERIC(19,4);

COMMENT ON COLUMN public.stock_movements.movement_date IS '1069: the day the stock moved. Set on every item row; NULL on legacy product rows.';
COMMENT ON COLUMN public.items.current_qty IS
  '1069: for an inventory_tracked item, a cache of the signed sum of its stock_movements item rows, written only by stockLedgerService.';

-- ── stock_movements: what a row may be ───────────────────────────────────────────────────────────────────────────
ALTER TABLE public.stock_movements DROP CONSTRAINT IF EXISTS stock_movements_movement_type_check;
ALTER TABLE public.stock_movements ADD CONSTRAINT stock_movements_movement_type_check CHECK (movement_type IN (
  'purchase', 'sale', 'adjustment_in', 'adjustment_out', 'transfer_in', 'transfer_out', 'write_off', 'count',
  'grn', 'return_in', 'return_out', 'issue', 'grn_reversal', 'issue_reversal')) NOT VALID;
ALTER TABLE public.stock_movements VALIDATE CONSTRAINT stock_movements_movement_type_check;

ALTER TABLE public.stock_movements DROP CONSTRAINT IF EXISTS stock_movements_product_or_item;
ALTER TABLE public.stock_movements ADD CONSTRAINT stock_movements_product_or_item
  CHECK (product_id IS NOT NULL OR item_id IS NOT NULL) NOT VALID;
ALTER TABLE public.stock_movements VALIDATE CONSTRAINT stock_movements_product_or_item;

ALTER TABLE public.stock_movements DROP CONSTRAINT IF EXISTS stock_movements_item_row;
ALTER TABLE public.stock_movements ADD CONSTRAINT stock_movements_item_row CHECK (
  product_id IS NOT NULL
  OR (company_id IS NOT NULL AND movement_date IS NOT NULL AND warehouse_id IS NOT NULL
      AND unit_cost IS NULL AND total_cost IS NULL
      AND quantity > 0 AND quantity <> 'NaN'::numeric AND movement_type <> 'count')) NOT VALID;
ALTER TABLE public.stock_movements VALIDATE CONSTRAINT stock_movements_item_row;

ALTER TABLE public.stock_movements DROP CONSTRAINT IF EXISTS stock_movements_reversal_shape;
ALTER TABLE public.stock_movements ADD CONSTRAINT stock_movements_reversal_shape CHECK (
  CASE WHEN reverses_movement_id IS NULL THEN movement_type NOT IN ('grn_reversal', 'issue_reversal')
       ELSE product_id IS NULL AND reverses_movement_id <> id END) NOT VALID;
ALTER TABLE public.stock_movements VALIDATE CONSTRAINT stock_movements_reversal_shape;

ALTER TABLE public.stock_movements DROP CONSTRAINT IF EXISTS stock_movements_source_line_named;
ALTER TABLE public.stock_movements ADD CONSTRAINT stock_movements_source_line_named
  CHECK (source_line_id IS NULL OR reference_type IS NOT NULL) NOT VALID;
ALTER TABLE public.stock_movements VALIDATE CONSTRAINT stock_movements_source_line_named;

CREATE UNIQUE INDEX IF NOT EXISTS stock_movements_source_line_key ON public.stock_movements (company_id, reference_type, source_line_id)
  WHERE source_line_id IS NOT NULL AND reverses_movement_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS stock_movements_reverses_key ON public.stock_movements (reverses_movement_id)
  WHERE reverses_movement_id IS NOT NULL;
-- What the self foreign key references: id is the primary key, so this is unique by construction.
CREATE UNIQUE INDEX IF NOT EXISTS stock_movements_reversal_target_key
  ON public.stock_movements (id, company_id, item_id, warehouse_id, quantity);
-- The balance check and the reversal's lookup by source document.
CREATE INDEX IF NOT EXISTS idx_stock_movements_item_balance
  ON public.stock_movements (company_id, item_id, warehouse_id, movement_date) WHERE product_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_stock_movements_item_source
  ON public.stock_movements (company_id, reference_type, reference_id) WHERE product_id IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.stock_movements'::regclass AND conname = 'stock_movements_reversal_fkey') THEN
    ALTER TABLE public.stock_movements ADD CONSTRAINT stock_movements_reversal_fkey
      FOREIGN KEY (reverses_movement_id, company_id, item_id, warehouse_id, quantity)
      REFERENCES public.stock_movements (id, company_id, item_id, warehouse_id, quantity) NOT VALID;
  END IF;
  ALTER TABLE public.stock_movements VALIDATE CONSTRAINT stock_movements_reversal_fkey;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.stock_movements'::regclass AND conname = 'stock_movements_company_warehouse_fkey') THEN
    ALTER TABLE public.stock_movements ADD CONSTRAINT stock_movements_company_warehouse_fkey
      FOREIGN KEY (company_id, warehouse_id) REFERENCES public.warehouses (company_id, id) NOT VALID;
  END IF;
  -- A legacy product row may name a seeded warehouse (no company). New rows are held to the rule either way; every item row is new.
  IF NOT EXISTS (SELECT 1 FROM public.stock_movements sm WHERE sm.company_id IS NOT NULL AND sm.warehouse_id IS NOT NULL
                  AND NOT EXISTS (SELECT 1 FROM public.warehouses w WHERE w.id = sm.warehouse_id AND w.company_id = sm.company_id)) THEN
    ALTER TABLE public.stock_movements VALIDATE CONSTRAINT stock_movements_company_warehouse_fkey;
  ELSE
    RAISE NOTICE '1069: stock_movements has row(s) naming a warehouse that is not the company''s; stock_movements_company_warehouse_fkey stays NOT VALID';
  END IF;
END $$;

-- ── Item rows are append-only ────────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.stock_movements_item_rows_append_only() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'an item''s stock movement is never changed; write a reversing movement' USING ERRCODE = '23514',
    CONSTRAINT = 'stock_movements_item_rows_append_only';
END $$;
REVOKE ALL ON FUNCTION public.stock_movements_item_rows_append_only() FROM PUBLIC;
DROP TRIGGER IF EXISTS stock_movements_item_rows_append_only ON public.stock_movements;
CREATE TRIGGER stock_movements_item_rows_append_only BEFORE UPDATE ON public.stock_movements
  FOR EACH ROW WHEN (OLD.product_id IS NULL OR NEW.product_id IS NULL) EXECUTE FUNCTION public.stock_movements_item_rows_append_only();
ALTER TABLE public.stock_movements ENABLE ALWAYS TRIGGER stock_movements_item_rows_append_only;

DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['app_user', 'app_service', 'platform_admin', 'anon', 'authenticated', 'service_role'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON public.stock_movements FROM %I', r);
  END LOOP;
  -- After the REVOKE, which also drops a column privilege: the item merge re-points a legacy product row's item.
  GRANT UPDATE (item_id) ON public.stock_movements TO app_user;
  -- Fail closed: a REVOKE by a role that is not the grantor is only a warning.
  FOREACH r IN ARRAY ARRAY['app_user', 'app_service', 'platform_admin'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    IF has_table_privilege(r, 'public.stock_movements', 'UPDATE') OR has_table_privilege(r, 'public.stock_movements', 'DELETE') THEN
      RAISE EXCEPTION '1069: % can still UPDATE or DELETE stock_movements', r;
    END IF;
  END LOOP;
END $$;
-- app_service's policies mirror app_user's privileges (915): its DELETE mirror goes with the privilege, in this transaction.
DROP POLICY IF EXISTS app_service_delete ON public.stock_movements;

-- ── Tracking stays on while there is stock history ───────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.items_keep_tracking_with_stock() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.stock_movements sm WHERE sm.item_id = NEW.id) THEN
    RAISE EXCEPTION 'an item with stock movements stays tracked' USING ERRCODE = '23514', CONSTRAINT = 'items_keep_tracking_with_stock';
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.items_keep_tracking_with_stock() FROM PUBLIC;
DROP TRIGGER IF EXISTS items_keep_tracking_with_stock ON public.items;
CREATE TRIGGER items_keep_tracking_with_stock AFTER UPDATE OF inventory_tracked, item_type ON public.items
  FOR EACH ROW WHEN (OLD.inventory_tracked AND NOT NEW.inventory_tracked) EXECUTE FUNCTION public.items_keep_tracking_with_stock();
ALTER TABLE public.items ENABLE ALWAYS TRIGGER items_keep_tracking_with_stock;

-- ── A tracked item's current_qty is the sum of its stock rows ────────────────────────────────────────────────────
-- The two type lists are INBOUND_MOVEMENT_TYPES / OUTBOUND_MOVEMENT_TYPES of stockValuationService.ts (stockWritersCensus.test.ts).
CREATE OR REPLACE FUNCTION public.items_current_qty_is_stock() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  unchanged boolean := TG_OP = 'UPDATE' AND NEW.current_qty IS NOT DISTINCT FROM OLD.current_qty;
  on_hand numeric;
BEGIN
  IF unchanged AND OLD.inventory_tracked THEN RETURN NULL; END IF;
  SELECT COALESCE(sum(CASE
           WHEN sm.movement_type IN ('purchase', 'return_in', 'adjustment_in', 'transfer_in', 'grn', 'issue_reversal') THEN sm.quantity
           WHEN sm.movement_type IN ('sale', 'return_out', 'adjustment_out', 'transfer_out', 'write_off', 'issue', 'grn_reversal') THEN -sm.quantity END), 0)
    INTO on_hand FROM public.stock_movements sm WHERE sm.company_id = NEW.company_id AND sm.item_id = NEW.id AND sm.product_id IS NULL;
  IF NEW.current_qty IS NOT DISTINCT FROM on_hand THEN RETURN NULL; END IF;
  IF unchanged THEN -- tracking was turned on: from here on the quantity is the ledger's
    UPDATE public.items SET current_qty = on_hand WHERE id = NEW.id;
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'the quantity on hand of a tracked item is the sum of its stock movements (%), not %', on_hand, NEW.current_qty
    USING ERRCODE = '23514', CONSTRAINT = 'items_current_qty_is_stock';
END $$;
REVOKE ALL ON FUNCTION public.items_current_qty_is_stock() FROM PUBLIC;
DROP TRIGGER IF EXISTS items_current_qty_is_stock ON public.items;
CREATE TRIGGER items_current_qty_is_stock AFTER INSERT OR UPDATE OF current_qty, inventory_tracked ON public.items
  FOR EACH ROW WHEN (NEW.inventory_tracked) EXECUTE FUNCTION public.items_current_qty_is_stock();
ALTER TABLE public.items ENABLE ALWAYS TRIGGER items_current_qty_is_stock;
