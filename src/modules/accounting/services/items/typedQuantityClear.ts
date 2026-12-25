/**
 * Clearing a quantity typed by hand: the one place that does it, for `update_item` and PUT /api/accounting/items, one item a call. The caller
 * names the number it clears, which is compared with the LOCKED row, so nobody clears a figure they have not seen. The old number, the
 * user and the time go to the audit log in the same transaction: a row that cannot be written stops the clearing.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { logAuditOrThrow } from '../core/auditTrailService';
import { ItemStockRefusal } from './itemStockGuards';
import { lockStockItems } from './stockLedgerService';
import { clearRefusal } from './typedQuantity';

export interface ClearActor { userId: string; /** `app` or `mcp:<tool>`, kept with the audit row. */ source: string }

/** Sets the quantity on hand to 0 (the opening quantity, cost and date stay), or says why not, before any write. Call it before the caller's own first write. A quantity of 0 writes nothing. */
export async function clearTypedQuantity(companyId: string, itemId: string, asked: string, actor: ClearActor): Promise<{ code: string; reason: string } | null> {
  const [item] = await lockStockItems(companyId, [itemId], { trackedOnly: false });
  if (!item) return { code: 'item_not_found', reason: 'no such item' };
  // After the lock, in a statement of its own: a receipt that held the item is seen.
  const moved = (await sql`SELECT 1 FROM stock_movements WHERE company_id = ${companyId}::uuid AND item_id = ${item.id}::uuid AND product_id IS NULL LIMIT 1`) as DbRow[];
  const refusal = clearRefusal(item, moved.length > 0, asked);
  if (refusal || item.quantity === '0') return refusal;
  await sql`UPDATE items SET current_qty = 0, updated_at = NOW() WHERE id = ${item.id}::uuid AND company_id = ${companyId}::uuid`;
  await logAuditOrThrow({
    companyId, userId: actor.userId, action: 'update', entityType: 'item', entityId: item.id, entityRef: item.code,
    changes: { fields: [{ field: 'current_qty', old: item.quantity, new: '0', label: 'Quantity on hand' }], metadata: { source: actor.source, reason: 'typed quantity cleared' } },
  });
  return null;
}

/** For PUT /api/accounting/items: a refusal is an `ItemStockRefusal`, thrown before any write (withAuth commits a 4xx). */
export async function clearFromItemsApi(companyId: string, itemId: string, asked: { quantity: string; userId: string }): Promise<void> {
  const refusal = await clearTypedQuantity(companyId, itemId, asked.quantity, { userId: asked.userId, source: 'app' });
  if (refusal) throw new ItemStockRefusal('clear_typed_quantity', refusal.reason);
}
