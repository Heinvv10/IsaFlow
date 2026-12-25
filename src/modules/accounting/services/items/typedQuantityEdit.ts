/**
 * The quantity part of PUT /api/accounting/items (docs/design/items-inventory-po-mcp.md rule 11), before the edit's own write: the stock guard,
 * the clearing of a typed quantity, and the audit row of an untracked item's quantity typed over. A quantity other than 0 may be the only
 * record of stock counted by hand, so the number that goes is kept with the user and the time, in the edit's own transaction: a row that
 * cannot be written stops the edit.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { logAuditOrThrow } from '../core/auditTrailService';
import { assertItemStockEdit } from './itemStockGuards';
import { lockStockItems } from './stockLedgerService';
import { clearFromItemsApi } from './typedQuantityClear';

/** A quantity as decimal text, and who sends it. */
export interface QuantityByUser { quantity: string; userId: string }

export async function prepareItemStockEdit(
  companyId: string, itemId: string, edit: { item_type?: string; current_qty?: QuantityByUser; clear_typed_quantity?: QuantityByUser },
): Promise<void> {
  await assertItemStockEdit(companyId, itemId, { currentQty: edit.current_qty !== undefined, toService: edit.item_type === 'service' });
  if (edit.clear_typed_quantity) await clearFromItemsApi(companyId, itemId, edit.clear_typed_quantity);
  if (edit.current_qty) await auditQuantityEdit(companyId, itemId, edit.current_qty);
}

/** Nothing for a quantity of 0 typed over, or for the same number again, compared as the column stores it. */
async function auditQuantityEdit(companyId: string, itemId: string, { quantity, userId }: QuantityByUser): Promise<void> {
  const [item] = await lockStockItems(companyId, [itemId], { trackedOnly: false }); // the guard's lock, still held: the row as it is now
  if (!item || item.quantity === '0') return;
  const now = String(((await sql`SELECT trim_scale(round(${quantity}::numeric, 4))::text AS q`) as DbRow[])[0]!.q);
  if (now === item.quantity) return;
  await logAuditOrThrow({
    companyId, userId, action: 'update', entityType: 'item', entityId: item.id, entityRef: item.code,
    changes: { fields: [{ field: 'current_qty', old: item.quantity, new: now, label: 'Quantity on hand' }], metadata: { source: 'app', reason: 'typed quantity changed' } },
  });
}
