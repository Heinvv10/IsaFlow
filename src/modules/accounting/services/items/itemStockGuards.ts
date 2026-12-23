/**
 * What the item master may not do to an item the stock ledger keeps (Phase C1, docs/design/items-inventory-po-mcp.md rules 1 and 2):
 * write a tracked item's `current_qty`, turn tracking off once it has movements, or merge its movements into another item. Each guard
 * locks the item first, so a receipt running at the same moment is either seen or waits; each refusal comes before any write.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { ROW_LOCK_BUDGET_MS, RowLockTimeoutError, withRowLockBudget } from '../core/rowLockBudget';
import { lockStockItems } from './stockLedgerService';

/** The refused field and why; the routes answer a 4xx with it. */
export class ItemStockRefusal extends Error {
  readonly code = 'ITEM_STOCK_REFUSED';
  constructor(readonly field: 'current_qty' | 'item_type' | 'duplicateId', message: string) {
    super(message);
    this.name = 'ItemStockRefusal';
  }
}

/**
 * An edit from the items API that names `current_qty` or turns the item into a service (which untracks it). Refused, not ignored: a
 * caller that sends a quantity believes it set one, and answering 200 with another figure would hide that it did not.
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
 * An item's stock rows are never moved to another item (append-only), so the duplicate of a merge may have none; the item that has
 * them is the one to keep. Locks as a receipt does, lines then items: the PO lines naming the duplicate, then both items FOR NO KEY
 * UPDATE (`lockStockItems`: two of those exclude each other, and neither blocks a document line's foreign key). Both items must still
 * be there, undeleted, once they are locked: another merge or a delete may have committed while this waited.
 */
export async function assertItemMergeKeepsStock(companyId: string, primaryId: string, duplicateId: string): Promise<void> {
  const deadline = Date.now() + ROW_LOCK_BUDGET_MS;
  await withRowLockBudget(async () => sql`
      SELECT pi.id FROM po_items pi JOIN purchase_orders po ON po.id = pi.purchase_order_id
       WHERE po.company_id = ${companyId}::uuid AND pi.item_id = ${duplicateId}::uuid ORDER BY pi.id FOR UPDATE OF pi`,
  () => new RowLockTimeoutError('A purchase order line of an item being merged'), { deadline });
  const items = await lockStockItems(companyId, [primaryId, duplicateId], { trackedOnly: false, deadline });
  if (items.some((i) => !i || i.deleted)) throw new Error('One or both items not found for this company');
  const has = ((await sql`
    SELECT EXISTS (SELECT 1 FROM stock_movements WHERE company_id = ${companyId}::uuid AND product_id IS NULL AND item_id = ${primaryId}::uuid) AS kept,
           EXISTS (SELECT 1 FROM stock_movements WHERE company_id = ${companyId}::uuid AND product_id IS NULL AND item_id = ${duplicateId}::uuid) AS duplicate
  `) as DbRow[])[0]!;
  if (!has.duplicate) return;
  throw new ItemStockRefusal('duplicateId', has.kept
    ? 'Both items have stock movements, so they cannot be merged. Nothing was changed'
    : 'The duplicate has stock movements, which stay with their item. Merge the other way: keep the item that has the stock. Nothing was changed');
}
