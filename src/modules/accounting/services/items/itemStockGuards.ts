/**
 * What the item master may not do to an item the stock ledger keeps (Phase C1, docs/design/items-inventory-po-mcp.md rules 1 and 2):
 * write a tracked item's `current_qty`, turn tracking off once it has movements, delete it while it has stock, or merge its movements
 * into another item. Each guard locks the item first, so a receipt running at the same moment is either seen or waits; each refusal comes before any write.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { log } from '@/lib/logger';
import { ROW_LOCK_BUDGET_MS, RowLockTimeoutError, withRowLockBudget } from '../core/rowLockBudget';
import { lockStockItems, stockOnHand } from './stockLedgerService';

/** The refused field and why; the routes answer a 4xx with it. */
export class ItemStockRefusal extends Error {
  readonly code = 'ITEM_STOCK_REFUSED';
  constructor(readonly field: 'id' | 'current_qty' | 'clear_typed_quantity' | 'item_type' | 'duplicateId', message: string) {
    super(message);
    this.name = 'ItemStockRefusal';
  }
}

/**
 * An edit from the items API that names `current_qty` or turns the item into a service (which untracks it). Refused, not ignored: a
 * caller that sends a quantity believes it set one, and answering 200 with another figure would hide that it did not. 0 is refused like any
 * other: a quantity typed before the item was tracked is cleared by naming it (`clearTypedQuantity`).
 */
export async function assertItemStockEdit(companyId: string, itemId: string, edit: { currentQty: boolean; toService: boolean }): Promise<void> {
  if (!edit.currentQty && !edit.toService) return;
  const [item] = await lockStockItems(companyId, [itemId], { trackedOnly: false });
  if (!item?.tracked) return;
  if (edit.currentQty) {
    throw new ItemStockRefusal('current_qty', 'This item is tracked: its quantity on hand comes from its stock movements and cannot be set here');
  }
  const moved = (await sql`SELECT 1 FROM stock_movements WHERE company_id = ${companyId}::uuid AND item_id = ${itemId}::uuid LIMIT 1`) as DbRow[];
  if (moved.length > 0) throw new ItemStockRefusal('item_type', 'An item with stock movements cannot become a service');
}

/**
 * Before `deleted_at` is set (POST /soft-delete): a tracked item must have no stock, or that stock would sit on an item nothing shows.
 * Deactivating an item is not a delete: an inactive item keeps its stock and still receives goods on order. The item is locked whatever
 * its flag, so tracking cannot be turned on, and stock received, between this answer and the delete. Trigger items_current_qty_is_stock
 * refuses the same for any other writer.
 */
export async function assertItemHasNoStock(companyId: string, itemId: string): Promise<void> {
  const [item] = await lockStockItems(companyId, [itemId], { trackedOnly: false });
  if (!item?.tracked) return;
  const onHand = await stockOnHand(companyId, item.id);
  if (onHand !== '0') throw new ItemStockRefusal('id', `Item ${item.code} has ${onHand} in stock, so it cannot be deleted. Make it inactive instead (update_item with is_active false), or first cancel the goods receipts its stock came from (cancel_goods_received)`);
}

/**
 * Every document line naming `itemId`, FOR UPDATE, so a merge holds them all BEFORE it locks an item: lines then items, as a receipt and
 * the GL account merge (gl/accountMergeDocumentRows, whose table order this follows) take them. This covers the lines that are there when
 * it runs. One added or re-pointed to the item afterwards is met by the caller's UPDATE, after the items, and can still deadlock with a
 * receipt of it: PostgreSQL ends one side with nothing written, it answers a retryable 503, and it can be sent again.
 */
async function lockLinesNaming(companyId: string, itemId: string, deadline: number): Promise<void> {
  await withRowLockBudget(async () => {
    await sql`SELECT l.id FROM supplier_invoice_items l JOIN supplier_invoices d ON d.id = l.supplier_invoice_id
               WHERE d.company_id = ${companyId}::uuid AND l.item_id = ${itemId}::uuid ORDER BY l.id FOR UPDATE OF l`;
    await sql`SELECT l.id FROM customer_invoice_items l JOIN customer_invoices d ON d.id = l.invoice_id
               WHERE d.company_id = ${companyId}::uuid AND l.item_id = ${itemId}::uuid ORDER BY l.id FOR UPDATE OF l`;
    await sql`SELECT l.id FROM po_items l JOIN purchase_orders d ON d.id = l.purchase_order_id
               WHERE d.company_id = ${companyId}::uuid AND l.item_id = ${itemId}::uuid ORDER BY l.id FOR UPDATE OF l`;
    await sql`SELECT l.id FROM customer_sales_order_items l JOIN customer_sales_orders d ON d.id = l.sales_order_id
               WHERE d.company_id = ${companyId}::uuid AND l.item_id = ${itemId}::uuid ORDER BY l.id FOR UPDATE OF l`;
    await sql`SELECT l.id FROM customer_quote_lines l JOIN customer_quotes d ON d.id = l.quote_id
               WHERE d.company_id = ${companyId}::uuid AND l.item_id = ${itemId}::uuid ORDER BY l.id FOR UPDATE OF l`;
  }, () => new RowLockTimeoutError('A document line of an item being merged'), { deadline });
}

/** One of the two items of a merge is not there, whether it went before the merge began or while it waited for its locks. */
export const mergedItemGone = (): ItemStockRefusal => new ItemStockRefusal('duplicateId',
  'One of the two items was not found: it may have been deleted or merged. Nothing was changed. Reload the items and try again');

/**
 * An item's stock rows are never moved to another item (append-only), so the duplicate of a merge may have none; the item that has
 * them is the one to keep. Nor may a tracked duplicate go into an untracked item: its open purchase order lines would stop moving stock.
 *
 * Locks: the lines naming the duplicate, then both items FOR NO KEY UPDATE in id order (`lockStockItems`: two of those exclude each
 * other, and neither blocks a document line's foreign key), then the duplicate alone FOR UPDATE. That last one waits for every document
 * that has written a line naming the duplicate and not committed (the line's foreign key holds the item FOR KEY SHARE), so the caller's
 * UPDATEs, whose snapshots come later, move that line too.
 *
 * Deadlocks that remain, accepted: with a request that has written such a line and then edits ANOTHER document's line naming the
 * duplicate, and with a receipt on a purchase order created after `lockLinesNaming` ran, which holds its line and waits for the item while
 * the merge wants that line. PostgreSQL ends one side with nothing written (a retryable 503); it can be sent again.
 *
 * NOT covered: a line that first names the duplicate while this holds it waits, and is then written onto the deleted item, because a
 * foreign key does not look at `deleted_at`. Receiving that line is refused (`item_deleted`).
 *
 * Both items must still be there, undeleted, once they are locked: another merge or a delete may have committed while this waited.
 */
export async function assertItemMergeKeepsStock(companyId: string, primaryId: string, duplicateId: string): Promise<void> {
  const deadline = Date.now() + ROW_LOCK_BUDGET_MS;
  await lockLinesNaming(companyId, duplicateId, deadline);
  const [primary, duplicate] = await lockStockItems(companyId, [primaryId, duplicateId], { trackedOnly: false, deadline });
  if (!primary || primary.deleted || !duplicate || duplicate.deleted) {
    throw mergedItemGone();
  }
  await withRowLockBudget(async () => sql`SELECT id FROM items WHERE id = ${duplicateId}::uuid AND company_id = ${companyId}::uuid FOR UPDATE`,
    () => new RowLockTimeoutError('A document naming the item being merged'), { deadline });
  const has = ((await sql`
    SELECT EXISTS (SELECT 1 FROM stock_movements WHERE company_id = ${companyId}::uuid AND product_id IS NULL AND item_id = ${primaryId}::uuid) AS kept,
           EXISTS (SELECT 1 FROM stock_movements WHERE company_id = ${companyId}::uuid AND product_id IS NULL AND item_id = ${duplicateId}::uuid) AS duplicate
  `) as DbRow[])[0]!;
  if (has.duplicate) {
    throw new ItemStockRefusal('duplicateId', has.kept
      ? 'Both items have stock movements, so they cannot be merged. Nothing was changed'
      : 'The duplicate has stock movements, which stay with their item. Merge the other way: keep the item that has the stock. Nothing was changed');
  }
  if (duplicate.tracked && !primary.tracked) {
    throw new ItemStockRefusal('duplicateId', `The duplicate (${duplicate.code}) is tracked and the item to keep (${primary.code}) is not, so its purchase order lines would stop adding to stock. Turn tracking on for ${primary.code}, or merge the other way. Nothing was changed`);
  }
}

/**
 * The session's active company must be the company being written: row security lets a member READ every company of theirs, but lets a
 * write touch only the active one, and skips the other rows of an UPDATE without an error. withAuth and the bearer pipeline set both from
 * one value, so a difference is a fault in our code and never the user's: a plain Error, answered 500 and logged by the route.
 */
export async function assertActiveCompany(companyId: string, what: string): Promise<void> {
  const row = ((await sql`SELECT app.current_company_id()::text AS active, app.current_company_id() IS NOT DISTINCT FROM ${companyId}::uuid AS same`) as DbRow[])[0]!;
  if (row.same !== true) throw new Error(`The ${what} was stopped: the active company of the database session (${row.active ? String(row.active) : 'none'}) is not the company it writes (${companyId}). Nothing was changed`);
}

/**
 * After a merge has re-pointed the duplicate's rows and before the duplicate is deleted: refuses when a row of this company still names
 * it. Row security leaves a row its UPDATE policy does not allow out of an UPDATE without an error, so the merge would report success and
 * leave that row on a deleted item. A plain read, never FOR UPDATE: a locking read is filtered by that same policy and would hide exactly
 * these rows. The caller's savepoint takes back what has moved.
 */
export async function assertNothingNamesDuplicate(companyId: string, duplicateId: string): Promise<void> {
  const left = ((await sql`
    SELECT 'supplier invoice lines' AS kind, count(*)::int AS n FROM supplier_invoice_items l JOIN supplier_invoices d ON d.id = l.supplier_invoice_id
     WHERE d.company_id = ${companyId}::uuid AND l.item_id = ${duplicateId}::uuid
    UNION ALL
    SELECT 'customer invoice lines', count(*)::int FROM customer_invoice_items l JOIN customer_invoices d ON d.id = l.invoice_id
     WHERE d.company_id = ${companyId}::uuid AND l.item_id = ${duplicateId}::uuid
    UNION ALL
    SELECT 'purchase order lines', count(*)::int FROM po_items l JOIN purchase_orders d ON d.id = l.purchase_order_id
     WHERE d.company_id = ${companyId}::uuid AND l.item_id = ${duplicateId}::uuid
    UNION ALL
    SELECT 'sales order lines', count(*)::int FROM customer_sales_order_items l JOIN customer_sales_orders d ON d.id = l.sales_order_id
     WHERE d.company_id = ${companyId}::uuid AND l.item_id = ${duplicateId}::uuid
    UNION ALL
    SELECT 'quote lines', count(*)::int FROM customer_quote_lines l JOIN customer_quotes d ON d.id = l.quote_id
     WHERE d.company_id = ${companyId}::uuid AND l.item_id = ${duplicateId}::uuid
    UNION ALL
    SELECT 'stock movements', count(*)::int FROM stock_movements WHERE company_id = ${companyId}::uuid AND item_id = ${duplicateId}::uuid
  `) as DbRow[]).filter((r) => Number(r.n) > 0).map((r) => `${String(r.kind)}: ${Number(r.n)}`);
  if (left.length === 0) return;
  log.error('Item merge refused: rows still name the duplicate', { companyId, duplicateId, left }, 'duplicate-merge');
  throw new ItemStockRefusal('duplicateId',
    `The merge was not done: some lines still name the duplicate and could not be moved (${left.join(', ')}). Nothing was changed. Try again, and contact support if it happens again`);
}
