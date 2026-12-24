-- 1070: Stock ledger on items, Phase C1 slice 1: quantities only, posts nothing (docs/design/items-inventory-po-mcp.md, "Phase C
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
--                           warehouse_id, quantity, reverses_movement_type): a reversal is of the same company, item, warehouse and
--                           quantity as its original.
--                           A foreign key on the id alone would let one company's row name (and so use up) another company's.
--     reverses_movement_type  generated: the type a reversing row takes back (REVERSAL_OF in stockLedgerService.ts, turned round). It is in
--                           that foreign key too, so a reversal always has the OPPOSITE type of its original: a row that adds stock again
--                           while claiming to reverse a receipt would use up the receipt's one reversal.
--     quantity              NUMERIC(15,2) -> NUMERIC(19,4). items.current_qty NUMERIC(12,4) -> NUMERIC(19,4), so the cache holds what
--                           the rows can (a goods receipt line holds up to 9999999999999.99).
--     movement_type         gains issue (out), grn_reversal (out) and issue_reversal (in).
--     stock_movements_item_row: an item row (product_id NULL) has company_id, movement_date (1900 or later: a BC date or -infinity does
--                           not survive the service's YYYY-MM-DD text), warehouse_id and source_line_id, a positive
--                           quantity (a NaN is refused: Postgres sorts it above every number), one of the ledger's own eight types and
--                           NO COST: unit_cost and total_cost are NULL, not the columns' default 0. A row of another type, or with no
--                           source line, could not be reversed, so the receipt it names could never be cancelled.
--     stock_movements_reversal_shape: only an item row reverses, never itself, and only with a type that reverses one; the two
--                           *_reversal types always do.
--     stock_movements_not_future: an item row is not dated after today in South Africa (the service's todayInSast). A CHECK may read the
--                           clock here because time only makes it truer: a row that passed once passes at every later restore.
--     stock_movements_source_line_named: a source_line_id comes with its reference_type (NULLs are distinct in a unique index).
--     stock_movements_company_warehouse_fkey: a row's warehouse belongs to the row's company, (company_id, warehouse_id) ->
--                           warehouses(company_id, id). So an item row can never name a seeded warehouse with no company.
--   APPEND-ONLY.  An item row never changes and the app roles never delete one:
--     privileges            app_user (and app_service, which inherits it) and platform_admin lose UPDATE, DELETE and TRUNCATE. So do the
--                           Supabase API roles anon, authenticated and service_role, where they exist. app_user gets UPDATE back on
--                           item_id alone: the item merge re-points the legacy product rows that name the duplicate
--                           (duplicateMergeService). Nothing in the app deletes a movement (census 2026-12-23).
--     stock_movements_item_rows_append_only (BEFORE UPDATE, every role): an item row is never updated, nor a product row made into
--                           one. No role is exempt, so there is no role test to steer.
--   items_keep_tracking_with_stock (AFTER UPDATE OF inventory_tracked, item_type): tracking is not turned off on an item that has
--                           stock movements, whichever path writes it. It runs with the row lock held, so it sees a movement a
--                           concurrent receipt committed while the update waited.
--   items_current_qty_is_stock (AFTER INSERT OR UPDATE OF current_qty, inventory_tracked, deleted_at, on a tracked item): current_qty is the signed
--                           sum of the item's own rows, whoever writes it; any other value is refused. An update that leaves the value
--                           as it was passes, so an item tracked before this migration with a quantity entered on it can still be
--                           edited. Turning tracking on sets the sum when the quantity is 0 or NULL; over any other, which somebody typed,
--                           it is refused (items_typed_quantity_kept), unless the same statement sets it to the sum.
--                           A sum below zero is refused too (items_current_qty_not_negative), and so is deleting (deleted_at) a tracked
--                           item whose sum is not zero (items_deleted_has_no_stock). Deactivating it (is_active) is allowed.
--                           It guards items only: a movement inserted by raw SQL without refreshing the item is not caught.
--   stock_movements_typed_quantity_kept (AFTER INSERT, once per statement): the first movement of a tracked item is refused while the item
--                           holds a quantity other than 0: it was typed before this migration, and the refresh that follows the movement
--                           would write over it. Clear it to 0 first; no opening quantity is ever written for anybody. An item that had a
--                           movement before the statement passes, so a cancel is never refused. Not "enable always", for the restore below.
--                           NOT "enable always", unlike the two triggers above: a data-only restore loads items before their movements
--                           under session_replication_role = replica, and would be refused. No app role can set that parameter
--                           (superuser only). The two that are fire on UPDATE alone, which a restore does not do.
--   All three first require that the session can see the item (42501): they read stock_movements through row security, and a statement can
--                           clear its own claims in RETURNING, which runs before them. No other trigger, CHECK or function here reads a
--                           table through row security: the CHECKs read their own row, foreign keys are checked as the table owner, the
--                           append-only trigger reads nothing, and goods_received_note_cancel runs as migration_admin (BYPASSRLS).
--   The two on items are AFTER triggers on purpose. With a BEFORE UPDATE row trigger on the table PostgreSQL picks the row lock from the columns
--                           an UPDATE names, not from the values that change, so every item edit (they all name `code`) would lock
--                           FOR UPDATE and wait on, or deadlock with, document lines that hold the item FOR KEY SHARE.
--   warehouses        location_type (warehouse / site / vehicle, default warehouse); one default per company
--                     (warehouses_company_default_key). The unique code per company (warehouses_company_id_code_key, 244b) and row
--                     security (tenant_isolation, FORCE) already exist and are not touched. The seeded MAIN row has no company: no
--                     tenant session can see it.
--
--   goods_received_note_cancel(note, reason) (1021's SECURITY DEFINER, replaced here; same signature, owner, grants and outcomes, in
--                           the same order) gains one last refusal, 'stock_not_reversed': the note's item movements are not all reversed.
--                           The service writes the reversal first, in the same savepoint, so a refusal undoes both. Without it a cancel
--                           by the previous release (below) would leave the stock on hand for good. It reads the movements as its owner,
--                           migration_admin, which must bypass row security: this migration aborts if it does not.
--
-- SERVICE RULES THE DATABASE DOES NOT HOLD (stockLedgerService; raw SQL as an app role can break them): the balance per warehouse and per
--   day never below zero (the database refuses only a negative total, when current_qty is refreshed); the document a movement names
--   (reference_type, reference_id, source_line_id) exists; a reversal is dated as its original and reverses an item row, not a product
--   row; the item is tracked and not deleted; the warehouse is active; a typed quantity is cleared to 0 only by naming it, with an audit row
--   (raw SQL that sets 0 on an item with no movements passes here: 0 is the sum of none).
--
-- stock_row_fill_company (1005) is unchanged: with product_id NULL its lookup finds nothing and company_id stays NULL, which
-- stock_movements_item_row then refuses.
--
-- One SECURITY DEFINER function changes (goods_received_note_cancel; its app_definer_reviews row is updated below) and no table is added
--   (nothing for migration-rls.baseline).
--
-- LOCKS. ACCESS EXCLUSIVE on stock_movements, items and warehouses, taken together at the start (all or none, retried for 10 s, then it
--   stops with nothing changed) and held to the end: stock_movements is rewritten once (quantity's new scale, the generated column) and
--   scanned for its constraints; items (a wider precision) and warehouses are catalog changes. 240 movements on production when 1005 was
--   written. lock_timeout 5s covers any other lock.
--
-- OLD COLOUR. It inserts product rows only (POST /stock-adjustments), which every new CHECK accepts, reads quantity through Number(), and
--   its item merge UPDATEs item_id only, which app_user keeps; on an item row that UPDATE is refused and the merge rolls back whole.
--   CANCEL. It does not reverse stock movements. Cancelling a note whose movements the new code wrote is therefore refused
--   ('stock_not_reversed'), with nothing written. That release does not know the outcome and shows its fallback: "Goods received note not
--   found" (the MCP tool: code not_found). The note is there; cancel it once the new code is back. A note with no movements cancels as before.
--   RECEIPT. A receipt it TAKES of a tracked item writes NO movement, and nothing refuses it: the item's stock is then short by that
--   receipt. To find them, with the time the old release ran (a receipt from before the item was tracked looks the same and is right
--   as it is):
--     SELECT DISTINCT g.company_id, g.id AS note_id, g.grn_number, po.po_number, po.status AS po_status, i.code, i.deleted_at
--       FROM goods_received_notes g JOIN purchase_orders po ON po.id = g.purchase_order_id JOIN grn_items gi ON gi.grn_id = g.id
--       JOIN po_items pi ON pi.id = gi.po_item_id JOIN items i ON i.id = pi.item_id AND i.inventory_tracked
--      WHERE g.status <> 'cancelled' AND gi.quantity_received > 0 AND g.created_at BETWEEN <rolled back> AND <rolled forward>
--        AND NOT EXISTS (SELECT 1 FROM stock_movements sm WHERE sm.source_line_id = gi.id);
--   Repair, with the new code back, by po_status:
--   not 'closed': cancel the note and receive the goods again (a note on a live bill needs the bill cancelled first).
--   'closed': do NOT cancel the note. The cancel works, but a closed PO receives nothing and nothing reopens one closed by hand, so the
--   receipt would be lost. No tool or screen repairs it. Write the movements the old release left out, as postgres, one note at a time;
--   the note, its bill and the PO stay as they are, and a later cancel of the note reverses the movements. It stops with nothing written on
--   a note that needs no repair, a PO that is not closed, a company with no active default warehouse, an item with a typed quantity
--   (clear that first), or a deleted item (deleted_at above): one deleted item stops the whole note, because stock is never put on a deleted
--   item. Restore the item first (PUT /api/accounting/soft-delete), then run it.
--   THIS WRITES LIVE STOCK: get approval first, take a backup, and run the find query above before and after it.
--     DO $$ DECLARE note uuid := '<note_id>'; written int; BEGIN
--       PERFORM 1 FROM purchase_orders WHERE id = (SELECT purchase_order_id FROM goods_received_notes WHERE id = note) FOR UPDATE;
--       PERFORM 1 FROM items WHERE id IN (SELECT pi.item_id FROM grn_items gi JOIN po_items pi ON pi.id = gi.po_item_id WHERE gi.grn_id = note)
--         ORDER BY id FOR NO KEY UPDATE;
--       IF EXISTS (SELECT 1 FROM grn_items gi JOIN po_items pi ON pi.id = gi.po_item_id JOIN items i ON i.id = pi.item_id
--                   WHERE gi.grn_id = note AND gi.quantity_received > 0 AND i.inventory_tracked AND i.deleted_at IS NOT NULL
--                     AND NOT EXISTS (SELECT 1 FROM stock_movements sm WHERE sm.source_line_id = gi.id)) THEN
--         RAISE EXCEPTION 'note % names a deleted item, so nothing was written; restore the item first', note;
--       END IF;
--       INSERT INTO stock_movements (company_id, item_id, warehouse_id, movement_type, quantity, unit_cost, total_cost, movement_date,
--                                    reference_type, reference_id, source_line_id, created_by)
--       SELECT g.company_id, i.id, w.id, 'grn', gi.quantity_received, NULL, NULL, g.received_date, 'goods_received_note', g.id, gi.id, 'repair 1070'
--         FROM goods_received_notes g JOIN purchase_orders po ON po.id = g.purchase_order_id AND po.status = 'closed'
--         JOIN grn_items gi ON gi.grn_id = g.id AND gi.quantity_received > 0 JOIN po_items pi ON pi.id = gi.po_item_id
--         JOIN items i ON i.id = pi.item_id AND i.company_id = g.company_id AND i.inventory_tracked
--         JOIN LATERAL (SELECT id, is_active FROM warehouses WHERE company_id = g.company_id AND (is_default OR code = 'MAIN')
--                        ORDER BY is_default IS TRUE DESC LIMIT 1) w ON w.is_active IS NOT FALSE
--        WHERE g.id = note AND g.status <> 'cancelled' AND NOT EXISTS (SELECT 1 FROM stock_movements sm WHERE sm.source_line_id = gi.id);
--       GET DIAGNOSTICS written = ROW_COUNT;
--       IF written = 0 THEN RAISE EXCEPTION 'nothing to repair on note %, or no active default warehouse', note; END IF;
--       UPDATE items i SET current_qty = COALESCE(i.current_qty, 0) + m.q
--         FROM (SELECT item_id, sum(quantity) AS q FROM stock_movements WHERE reference_id = note AND created_by = 'repair 1070' GROUP BY item_id) m
--        WHERE i.id = m.item_id;
--     END $$;
--   DELETE. Its soft delete of a tracked item with stock is refused by the trigger (23514, a 500 there, nothing written).
--   MERGE. It merges a tracked duplicate WITHOUT movements into an untracked item, and nothing refuses it: the lines re-pointed to the
--   kept item then move no stock. Repair, with the new code back: turn tracking on for the kept item, then repair the receipts taken
--   meanwhile as above. The merge does not store which item was kept; the application log does ("Item merge complete", primaryId). To
--   find the duplicates:
--     SELECT company_id, id, code, deleted_at FROM items
--      WHERE inventory_tracked AND deleted_at BETWEEN <rolled back> AND <rolled forward> AND notes LIKE '%Merged into another item.%';
--   Its item edit names current_qty in every UPDATE and passes while the value is unchanged; a PUT that sends another quantity for a
--   tracked item is refused with 23514 (a 500 there, nothing written), except 0 for an item with no movements: that
--   clears a typed quantity with no audit row and without asking for the number. Its bulk upsert and update_item may turn tracking on, but not over a typed quantity: 23514, a 500 there, nothing written.
--   It has no clear_typed_quantity: wait for the new code.
--
-- Rollback (down SQL; roll the code back first, and only while there is no item row: they are the stock record):
--   (Run it whole, in one session, as postgres: psql -v ON_ERROR_STOP=1 -f <file>. It is one transaction: when there is an item row, when one
--   of the tables is in use, or when any step fails, it stops and nothing has changed. If a table was in use, run it again.)
--   BEGIN;
--   LOCK TABLE public.stock_movements, public.items, public.warehouses IN ACCESS EXCLUSIVE MODE NOWAIT;
--   SET LOCAL row_security = off;
--   (With that, a role that row security would hide item rows from gets an error, not an empty answer.)
--   DO $$ BEGIN
--     IF EXISTS (SELECT 1 FROM public.stock_movements WHERE product_id IS NULL) THEN
--       RAISE EXCEPTION '1070 rollback: stock_movements holds item rows, which are the stock record, so nothing was changed';
--     END IF;
--   END $$;
--   (Here, inside this transaction, run 1021's DROP / CREATE FUNCTION goods_received_note_cancel with its OWNER, REVOKE, GRANT and
--   app_definer_reviews statements.)
--   (migration_admin keeps SELECT on stock_movements: it had ALL on the table before this migration, from 348, so the GRANT below added
--   nothing, and a REVOKE here would leave it with less than it had.)
--   DROP TRIGGER IF EXISTS stock_movements_typed_quantity_kept ON public.stock_movements;
--   DROP FUNCTION IF EXISTS public.stock_movements_typed_quantity_kept();
--   DROP TRIGGER IF EXISTS items_current_qty_is_stock ON public.items; DROP FUNCTION IF EXISTS public.items_current_qty_is_stock();
--   DROP TRIGGER IF EXISTS items_keep_tracking_with_stock ON public.items; DROP FUNCTION IF EXISTS public.items_keep_tracking_with_stock();
--   DROP TRIGGER IF EXISTS stock_movements_item_rows_append_only ON public.stock_movements;
--   DROP FUNCTION IF EXISTS public.stock_movements_item_rows_append_only();
--   REVOKE UPDATE (item_id) ON public.stock_movements FROM app_user; GRANT UPDATE, DELETE ON public.stock_movements TO app_user, platform_admin;
--   ALTER TABLE public.stock_movements DROP CONSTRAINT IF EXISTS stock_movements_reversal_fkey, DROP CONSTRAINT IF EXISTS
--     stock_movements_company_warehouse_fkey, DROP CONSTRAINT IF EXISTS stock_movements_item_row, DROP CONSTRAINT IF EXISTS
--     stock_movements_reversal_shape, DROP CONSTRAINT IF EXISTS stock_movements_source_line_named, DROP CONSTRAINT IF EXISTS
--     stock_movements_not_future, DROP CONSTRAINT IF EXISTS stock_movements_product_or_item, DROP CONSTRAINT IF EXISTS stock_movements_movement_type_check;
--   ALTER TABLE public.stock_movements ADD CONSTRAINT stock_movements_movement_type_check CHECK (movement_type IN ('purchase', 'sale',
--     'adjustment_in', 'adjustment_out', 'transfer_in', 'transfer_out', 'write_off', 'count', 'grn', 'return_in', 'return_out'));
--   DROP INDEX IF EXISTS public.stock_movements_reversal_target_key, public.stock_movements_reverses_key,
--     public.stock_movements_source_line_key, public.idx_stock_movements_item_balance, public.idx_stock_movements_item_source,
--     public.warehouses_company_default_key, public.warehouses_company_id_id_key;
--   ALTER TABLE public.stock_movements DROP COLUMN IF EXISTS reverses_movement_type, DROP COLUMN IF EXISTS reverses_movement_id, DROP COLUMN IF EXISTS source_line_id,
--     DROP COLUMN IF EXISTS movement_date, ALTER COLUMN product_id SET NOT NULL;
--   ALTER TABLE public.warehouses DROP COLUMN IF EXISTS location_type;
--   COMMENT ON COLUMN public.items.current_qty IS NULL;
--   SELECT public.app_service_sync_policies();
--   DELETE FROM public.schema_migrations WHERE name = '1070_stock_ledger_item_rows.sql';
--   (Without that DELETE the next deploy takes 1070 as applied and does not apply it again, and the new code runs without it.)
--   (anon, authenticated and service_role do not get UPDATE, DELETE and TRUNCATE on stock_movements back, where they had them: as a rule
--   they should not have them.)
--   (quantity and current_qty stay NUMERIC(19,4): narrowing them could round.)
--   COMMIT;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- The three tables at once or none. Taken one by one, this migration would hold `warehouses` while it waits for `stock_movements`, and a
-- stock write holds them the other way round (its foreign key check): a deadlock that cancels a user's request. NOWAIT also never queues,
-- so no request waits behind this one while it tries. Leaving the inner block on the error releases what it had.
DO $$
DECLARE
  give_up timestamptz := clock_timestamp() + interval '10 seconds';
BEGIN
  LOOP
    BEGIN
      LOCK TABLE public.stock_movements, public.items, public.warehouses IN ACCESS EXCLUSIVE MODE NOWAIT;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF clock_timestamp() > give_up THEN
        RAISE EXCEPTION '1070: stock_movements, items or warehouses stayed in use, so nothing was changed; run the migration again' USING ERRCODE = '55P03';
      END IF;
    END;
    PERFORM pg_sleep(0.02);
  END LOOP;
END $$;

-- ── warehouses ───────────────────────────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.warehouses ADD COLUMN IF NOT EXISTS location_type TEXT NOT NULL DEFAULT 'warehouse';
ALTER TABLE public.warehouses DROP CONSTRAINT IF EXISTS warehouses_location_type_check;
ALTER TABLE public.warehouses ADD CONSTRAINT warehouses_location_type_check
  CHECK (location_type IN ('warehouse', 'site', 'vehicle')) NOT VALID;
ALTER TABLE public.warehouses VALIDATE CONSTRAINT warehouses_location_type_check;

-- No code ever wrote a second default. If a company has two, which one receives its stock is a person's choice: stop, change nothing.
DO $$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM (SELECT 1 FROM public.warehouses WHERE is_default AND company_id IS NOT NULL GROUP BY company_id HAVING count(*) > 1) d;
  IF n > 0 THEN
    RAISE EXCEPTION '1070: % company(ies) have more than one default warehouse, so nothing was changed. Leave is_default on one warehouse of each, then run the migration again', n;
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS warehouses_company_default_key ON public.warehouses (company_id) WHERE is_default;
CREATE UNIQUE INDEX IF NOT EXISTS warehouses_company_id_id_key ON public.warehouses (company_id, id);

-- ── stock_movements: columns ─────────────────────────────────────────────────────────────────────────────────────
-- One statement, so the table is rewritten once: the stored generated column and quantity's new scale each need a rewrite.
ALTER TABLE public.stock_movements
  ALTER COLUMN product_id DROP NOT NULL,
  ALTER COLUMN quantity TYPE NUMERIC(19,4),
  ADD COLUMN IF NOT EXISTS movement_date DATE,
  ADD COLUMN IF NOT EXISTS source_line_id UUID,
  ADD COLUMN IF NOT EXISTS reverses_movement_id UUID,
  ADD COLUMN IF NOT EXISTS reverses_movement_type TEXT GENERATED ALWAYS AS (
    CASE WHEN reverses_movement_id IS NOT NULL THEN CASE movement_type
      WHEN 'grn_reversal' THEN 'grn' WHEN 'issue_reversal' THEN 'issue'
      WHEN 'adjustment_out' THEN 'adjustment_in' WHEN 'adjustment_in' THEN 'adjustment_out'
      WHEN 'transfer_out' THEN 'transfer_in' WHEN 'transfer_in' THEN 'transfer_out' END END) STORED;
-- On a second run the trigger below is there, and PostgreSQL refuses to alter the type of a column a trigger names. No other trigger
-- names a column whose type is altered here.
DROP TRIGGER IF EXISTS items_current_qty_is_stock ON public.items;
ALTER TABLE public.items ALTER COLUMN current_qty TYPE NUMERIC(19,4);

COMMENT ON COLUMN public.stock_movements.movement_date IS '1070: the day the stock moved. Set on every item row; NULL on legacy product rows.';
COMMENT ON COLUMN public.items.current_qty IS
  '1070: for an inventory_tracked item, a cache of the signed sum of its stock_movements item rows, written only by stockLedgerService.';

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
  OR (company_id IS NOT NULL AND movement_date >= DATE '1900-01-01' AND movement_date IS NOT NULL AND warehouse_id IS NOT NULL
      AND unit_cost IS NULL AND total_cost IS NULL
      AND quantity > 0 AND quantity <> 'NaN'::numeric AND source_line_id IS NOT NULL
      AND movement_type IN ('grn', 'grn_reversal', 'issue', 'issue_reversal', 'adjustment_in', 'adjustment_out', 'transfer_in', 'transfer_out'))) NOT VALID;
ALTER TABLE public.stock_movements VALIDATE CONSTRAINT stock_movements_item_row;

ALTER TABLE public.stock_movements DROP CONSTRAINT IF EXISTS stock_movements_reversal_shape;
ALTER TABLE public.stock_movements ADD CONSTRAINT stock_movements_reversal_shape CHECK (
  CASE WHEN reverses_movement_id IS NULL THEN movement_type NOT IN ('grn_reversal', 'issue_reversal')
       ELSE product_id IS NULL AND reverses_movement_id <> id AND reverses_movement_type IS NOT NULL END) NOT VALID;
ALTER TABLE public.stock_movements VALIDATE CONSTRAINT stock_movements_reversal_shape;

ALTER TABLE public.stock_movements DROP CONSTRAINT IF EXISTS stock_movements_not_future;
ALTER TABLE public.stock_movements ADD CONSTRAINT stock_movements_not_future CHECK (
  product_id IS NOT NULL OR movement_date <= (clock_timestamp() AT TIME ZONE 'Africa/Johannesburg')::date) NOT VALID;
ALTER TABLE public.stock_movements VALIDATE CONSTRAINT stock_movements_not_future;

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
  ON public.stock_movements (id, company_id, item_id, warehouse_id, quantity, movement_type);
-- The balance check and the reversal's lookup by source document.
CREATE INDEX IF NOT EXISTS idx_stock_movements_item_balance
  ON public.stock_movements (company_id, item_id, warehouse_id, movement_date) WHERE product_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_stock_movements_item_source
  ON public.stock_movements (company_id, reference_type, reference_id) WHERE product_id IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.stock_movements'::regclass AND conname = 'stock_movements_reversal_fkey') THEN
    ALTER TABLE public.stock_movements ADD CONSTRAINT stock_movements_reversal_fkey
      FOREIGN KEY (reverses_movement_id, company_id, item_id, warehouse_id, quantity, reverses_movement_type)
      REFERENCES public.stock_movements (id, company_id, item_id, warehouse_id, quantity, movement_type) NOT VALID;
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
    RAISE NOTICE '1070: stock_movements has row(s) naming a warehouse that is not the company''s; stock_movements_company_warehouse_fkey stays NOT VALID';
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
      RAISE EXCEPTION '1070: % can still UPDATE or DELETE stock_movements', r;
    END IF;
  END LOOP;
END $$;
-- app_service's policies mirror app_user's privileges (915): its DELETE mirror goes with the privilege, in this transaction.
DROP POLICY IF EXISTS app_service_delete ON public.stock_movements;

-- ── Tracking stays on while there is stock history ───────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.items_keep_tracking_with_stock() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  has_stock_rows boolean;
BEGIN
  -- Row security applies in here with the claims as they are NOW, and RETURNING runs before this trigger: a statement can change its own
  -- claims there, and the item's movements would then read as none. So they are read THROUGH the item: who cannot see the item cannot see
  -- its movements (one company, one rule), gets no row, and is refused.
  SELECT EXISTS (SELECT 1 FROM public.stock_movements sm WHERE sm.item_id = i.id) INTO has_stock_rows FROM public.items i WHERE i.id = NEW.id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the item changed is not visible to this session, so its stock cannot be checked' USING ERRCODE = '42501';
  END IF;
  IF has_stock_rows THEN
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
  deleting boolean := TG_OP = 'UPDATE' AND NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL;
  on_hand numeric;
BEGIN
  -- Read through the item, for the reason given in items_keep_tracking_with_stock.
  SELECT COALESCE(sum(CASE
           WHEN sm.movement_type IN ('purchase', 'return_in', 'adjustment_in', 'transfer_in', 'grn', 'issue_reversal') THEN sm.quantity
           WHEN sm.movement_type IN ('sale', 'return_out', 'adjustment_out', 'transfer_out', 'write_off', 'issue', 'grn_reversal') THEN -sm.quantity END), 0)
    INTO on_hand
    FROM public.items i LEFT JOIN public.stock_movements sm ON sm.company_id = i.company_id AND sm.item_id = i.id AND sm.product_id IS NULL
   WHERE i.id = NEW.id GROUP BY i.id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the item changed is not visible to this session, so its stock cannot be checked' USING ERRCODE = '42501';
  END IF;
  IF unchanged AND OLD.inventory_tracked AND NOT deleting THEN RETURN NULL; END IF;
  IF on_hand < 0 THEN
    RAISE EXCEPTION 'the stock of a tracked item cannot be below zero (its movements add up to %)', on_hand
      USING ERRCODE = '23514', CONSTRAINT = 'items_current_qty_not_negative';
  END IF;
  IF deleting AND on_hand <> 0 THEN
    RAISE EXCEPTION 'a tracked item with stock (%) cannot be deleted', on_hand USING ERRCODE = '23514', CONSTRAINT = 'items_deleted_has_no_stock';
  END IF;
  IF unchanged AND OLD.inventory_tracked THEN RETURN NULL; END IF;
  IF NEW.current_qty IS NOT DISTINCT FROM on_hand THEN RETURN NULL; END IF;
  IF unchanged AND COALESCE(NEW.current_qty, 0) <> 0 THEN -- tracking was turned on over a quantity entered on the item: never replaced silently
    RAISE EXCEPTION 'item % has a quantity of % that was entered on the item, with no stock movements behind it: clear it to 0 before tracking is turned on',
      NEW.code, trim_scale(NEW.current_qty) USING ERRCODE = '23514', CONSTRAINT = 'items_typed_quantity_kept';
  END IF;
  IF unchanged THEN -- tracking was turned on at 0 or with no quantity: from here on it is the ledger's
    UPDATE public.items SET current_qty = on_hand WHERE id = NEW.id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'the quantity of the item now tracked could not be set from its stock movements' USING ERRCODE = '42501';
    END IF;
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'the quantity on hand of a tracked item is the sum of its stock movements (%), not %', on_hand, NEW.current_qty
    USING ERRCODE = '23514', CONSTRAINT = 'items_current_qty_is_stock';
END $$;
REVOKE ALL ON FUNCTION public.items_current_qty_is_stock() FROM PUBLIC;
CREATE TRIGGER items_current_qty_is_stock AFTER INSERT OR UPDATE OF current_qty, inventory_tracked, deleted_at ON public.items
  FOR EACH ROW WHEN (NEW.inventory_tracked) EXECUTE FUNCTION public.items_current_qty_is_stock();

-- ── The first movement of an item does not write over a quantity entered on the item ───────────────────────────────────
-- Here and not in items_current_qty_is_stock: that one sees the refresh AFTER the movement, when a typed 25 and a quantity the ledger wrote
-- look alike. Judged once per statement, over the rows it wrote; an item that had a movement before it is the ledger's already, so a
-- reversal is never refused. Not ENABLE ALWAYS: a data-only restore loads the items, quantities included, before their movements.
CREATE OR REPLACE FUNCTION public.stock_movements_typed_quantity_kept() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  bad record;
BEGIN
  -- An item this session cannot see is refused too, for the reason given in items_keep_tracking_with_stock.
  SELECT i.id, i.code, i.current_qty INTO bad
    FROM (SELECT DISTINCT item_id FROM written WHERE product_id IS NULL) w LEFT JOIN public.items i ON i.id = w.item_id
   WHERE i.id IS NULL OR (i.inventory_tracked AND COALESCE(i.current_qty, 0) <> 0 AND NOT EXISTS (
           SELECT 1 FROM public.stock_movements sm WHERE sm.company_id = i.company_id AND sm.item_id = i.id AND sm.product_id IS NULL
              AND NOT EXISTS (SELECT 1 FROM written n WHERE n.id = sm.id)))
   ORDER BY i.id NULLS FIRST LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF bad.id IS NULL THEN
    RAISE EXCEPTION 'the item moved is not visible to this session, so its quantity cannot be checked' USING ERRCODE = '42501';
  END IF;
  RAISE EXCEPTION 'item % has a quantity of % that was entered on the item, with no stock movements behind it: clear it to 0 before stock is moved on it',
    bad.code, trim_scale(bad.current_qty) USING ERRCODE = '23514', CONSTRAINT = 'stock_movements_typed_quantity_kept';
END $$;
REVOKE ALL ON FUNCTION public.stock_movements_typed_quantity_kept() FROM PUBLIC;
DROP TRIGGER IF EXISTS stock_movements_typed_quantity_kept ON public.stock_movements;
CREATE TRIGGER stock_movements_typed_quantity_kept AFTER INSERT ON public.stock_movements
  REFERENCING NEW TABLE AS written FOR EACH STATEMENT EXECUTE FUNCTION public.stock_movements_typed_quantity_kept();

-- ── Cancelling a note: not while its stock is still on hand ──────────────────────────────────────────────────────
-- 1021's function, verbatim but for the 'stock_not_reversed' refusal. The rules and locks are described there.
CREATE OR REPLACE FUNCTION public.goods_received_note_cancel(p_grn uuid, p_reason text)
RETURNS TABLE (outcome text, po_status text, receipt_status text)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_company uuid := app.current_company_id();
  v_user text := auth.uid();
  v_po uuid;
  v_po_status text;
  v_status text;
  v_receipt text;
  v_moved uuid[];
BEGIN
  IF v_company IS NULL OR v_user IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.company_users cu WHERE cu.company_id = v_company AND cu.user_id = v_user
  ) THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::text, NULL::text; RETURN;
  END IF;
  -- The role rule of the cancel_goods_received tool (the MCP write fence, canWrite: owner, admin, manager), for a direct caller too:
  -- a member below manager reverses no receipt. Decided before any lock or write.
  IF NOT EXISTS (
    SELECT 1 FROM public.company_users cu WHERE cu.company_id = v_company AND cu.user_id = v_user AND cu.role IN ('owner', 'admin', 'manager')
  ) THEN
    RETURN QUERY SELECT 'role_not_allowed'::text, NULL::text, NULL::text; RETURN;
  END IF;
  SELECT g.purchase_order_id INTO v_po FROM public.goods_received_notes g WHERE g.id = p_grn AND g.company_id = v_company;
  IF NOT FOUND THEN RETURN QUERY SELECT 'not_found'::text, NULL::text, NULL::text; RETURN; END IF;

  SELECT po.status INTO v_po_status FROM public.purchase_orders po WHERE po.id = v_po AND po.company_id = v_company FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'not_found'::text, NULL::text, NULL::text; RETURN; END IF;
  PERFORM 1 FROM public.po_items pi WHERE pi.purchase_order_id = v_po ORDER BY pi.id FOR UPDATE;
  SELECT g.status INTO v_status FROM public.goods_received_notes g
   WHERE g.id = p_grn AND g.company_id = v_company AND g.purchase_order_id = v_po FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'not_found'::text, NULL::text, NULL::text; RETURN; END IF;

  IF v_status = 'cancelled' THEN RETURN QUERY SELECT 'already_cancelled'::text, v_po_status, NULL::text; RETURN; END IF;
  IF v_po_status NOT IN ('approved', 'partially_received', 'received', 'closed') THEN
    RETURN QUERY SELECT 'po_not_receivable'::text, v_po_status, NULL::text; RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM public.grn_items gi WHERE gi.grn_id = p_grn
              AND NOT EXISTS (SELECT 1 FROM public.po_items pi WHERE pi.id = gi.po_item_id AND pi.purchase_order_id = v_po)) THEN
    RETURN QUERY SELECT 'items_not_on_po'::text, v_po_status, NULL::text; RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM public.supplier_invoices si
              WHERE si.company_id = v_company AND si.grn_id = p_grn AND si.deleted_at IS NULL AND si.status IS DISTINCT FROM 'cancelled') THEN
    RETURN QUERY SELECT 'grn_on_bill'::text, v_po_status, NULL::text; RETURN;
  END IF;
  -- The cancel takes this note's quantity off each line it names. A line must keep what the OTHER live notes of the PO still account for
  -- (and so not fall below zero): where it would not, the line's total was not written with the notes (an item added with a note but
  -- without the line's quantity, or the total edited), and taking the quantity off would let more be received than was ordered.
  -- Refused before anything is written.
  IF EXISTS (
    SELECT 1 FROM public.po_items pi
      JOIN (SELECT gi.po_item_id, sum(gi.quantity_received) AS qty FROM public.grn_items gi WHERE gi.grn_id = p_grn GROUP BY gi.po_item_id) r
        ON r.po_item_id = pi.id
     WHERE pi.purchase_order_id = v_po AND r.qty > 0
       AND COALESCE(pi.quantity_received, 0) - r.qty < COALESCE((
         SELECT sum(g2i.quantity_received) FROM public.grn_items g2i JOIN public.goods_received_notes g2 ON g2.id = g2i.grn_id
          WHERE g2i.po_item_id = pi.id AND g2.id <> p_grn AND g2.purchase_order_id = v_po AND g2.company_id = v_company
            AND g2.status IS DISTINCT FROM 'cancelled'), 0)
  ) THEN
    RETURN QUERY SELECT 'receipts_disagree'::text, v_po_status, NULL::text; RETURN;
  END IF;
  -- 1070: the note's stock goes back with it, never after it (a cancelled note is never cancelled again, so nothing would reverse it later).
  -- Last, so every refusal above answers as before.
  IF EXISTS (
    SELECT 1 FROM public.stock_movements sm
     WHERE sm.company_id = v_company AND sm.product_id IS NULL AND sm.reference_type = 'goods_received_note' AND sm.reference_id = p_grn
       AND sm.reverses_movement_id IS NULL AND NOT EXISTS (SELECT 1 FROM public.stock_movements r WHERE r.reverses_movement_id = sm.id)
  ) THEN
    RETURN QUERY SELECT 'stock_not_reversed'::text, v_po_status, NULL::text; RETURN;
  END IF;

  UPDATE public.goods_received_notes SET status = 'cancelled', cancelled_at = now(), cancelled_by = v_user, cancel_reason = btrim(p_reason)
   WHERE id = p_grn AND company_id = v_company;
  UPDATE public.po_items pi SET quantity_received = COALESCE(pi.quantity_received, 0) - r.qty
    FROM (SELECT gi.po_item_id, sum(gi.quantity_received) AS qty FROM public.grn_items gi WHERE gi.grn_id = p_grn GROUP BY gi.po_item_id) r
   WHERE pi.id = r.po_item_id AND pi.purchase_order_id = v_po AND r.qty > 0;
  -- goodsReceivedService.recomputePoReceiptStatus, the same CASE.
  SELECT CASE
      WHEN NOT EXISTS (SELECT 1 FROM public.po_items pi WHERE pi.purchase_order_id = v_po AND COALESCE(pi.quantity_received, 0) < pi.quantity) THEN 'received'
      WHEN EXISTS (SELECT 1 FROM public.po_items pi WHERE pi.purchase_order_id = v_po AND pi.quantity_received > 0) THEN 'partially_received'
      ELSE 'approved' END INTO v_receipt;
  IF v_po_status = 'closed' THEN
    UPDATE public.purchase_orders po SET closed_from_status = CASE WHEN po.closed_from_status IS NULL THEN NULL ELSE v_receipt END, updated_at = now()
     WHERE po.id = v_po AND po.company_id = v_company;
    WITH moved AS (
      UPDATE public.purchase_order_bill_links l SET closed_po_from_status = NULL
       WHERE l.company_id = v_company AND l.purchase_order_id = v_po AND l.closed_po_from_status IS NOT NULL AND l.closed_po_from_status <> v_receipt
      RETURNING l.id
    ) SELECT array_agg(m.id) INTO v_moved FROM moved m;
    IF v_moved IS NOT NULL THEN
      UPDATE public.purchase_order_bill_links l SET closed_po_from_status = v_receipt WHERE l.id = ANY (v_moved);
    END IF;
  ELSE
    UPDATE public.purchase_orders po SET status = v_receipt, updated_at = now() WHERE po.id = v_po AND po.company_id = v_company;
    v_po_status := v_receipt;
  END IF;
  RETURN QUERY SELECT 'cancelled'::text, v_po_status, v_receipt;
END;
$$;
ALTER FUNCTION public.goods_received_note_cancel(uuid, text) OWNER TO migration_admin;
REVOKE ALL ON FUNCTION public.goods_received_note_cancel(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.goods_received_note_cancel(uuid, text) TO app_user, app_service;
GRANT SELECT ON public.stock_movements TO migration_admin;

-- The function reads stock_movements as its owner, and the table's row security is FORCED: an owner that does not bypass it would see no
-- movement, 'stock_not_reversed' would never be answered, and nothing would show it. Fail closed.
DO $$
DECLARE
  v_owner text;
BEGIN
  SELECT r.rolname INTO v_owner FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
   WHERE p.oid = 'public.goods_received_note_cancel(uuid, text)'::regprocedure AND NOT (r.rolsuper OR r.rolbypassrls);
  IF FOUND THEN
    RAISE EXCEPTION '1070: % owns goods_received_note_cancel but does not bypass row security, so it could not see a note''s stock movements; give it BYPASSRLS first', v_owner;
  END IF;
END $$;

INSERT INTO public.app_definer_reviews (signature, writes, body_md5)
VALUES ('goods_received_note_cancel(uuid,text)',
        'goods_received_notes (status cancelled, cancelled_at / cancelled_by = auth.uid() / cancel_reason of one note of the session company), po_items.quantity_received of that note''s PO (less the note''s items), purchase_orders.status / updated_at of that PO (recomputed; a closed PO keeps its status and has closed_from_status recomputed when it holds one), purchase_order_bill_links.closed_po_from_status of that PO''s links (a closed PO''s closing record, recomputed); only for an owner, admin or manager of the session company, and only when the note is not cancelled, its PO is approved / partially_received / received / closed, every item names a line of that PO, no live bill carries it, its PO lines keep at least what the PO''s other live notes account for, and every item stock movement it wrote is reversed; reads company_users, grn_items, supplier_invoices, stock_movements',
        public.app_definer_hash('public.goods_received_note_cancel(uuid, text)'::regprocedure))
ON CONFLICT (signature) DO UPDATE SET writes = EXCLUDED.writes, body_md5 = EXCLUDED.body_md5;
