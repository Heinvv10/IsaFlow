/**
 * Goods receipts and the stock ledger (Phase C1, docs/design/items-inventory-po-mcp.md, rules 4 and 8). A receipt writes one `grn`
 * movement for each line whose PO line names a tracked item, for the quantity received, on the received date; its cancel reverses the
 * movements that receipt wrote and no others. A line of an untracked item, or of none, does nothing here. Quantities only, posts nothing.
 *
 * Both `prepare*` calls run after the PO and its lines are locked and before the first write. Every refusal is a `GoodsReceivedError`.
 */
import type { DbRow } from '@/lib/neon';
import {
  StockLedgerError, assertCompanyWarehouse, prepareStock, prepareStockReversal, writeStock, type PreparedStock,
} from '../items/stockLedgerService';
import { GoodsReceivedError } from './goodsReceivedValidation';
import type { GRNInput } from './procurementService';

/** `stock_movements.reference_type` of a receipt's movements; `reference_id` is the note, `source_line_id` its grn_items row. */
const GRN_SOURCE = 'goods_received_note';

/** What a receipt wrote to the stock ledger. */
export interface ReceiptStock { warehouseId: string; movements: number }

async function asGrnRefusal<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof StockLedgerError) throw new GoodsReceivedError(`${err.message}. Nothing was written`, err.refusal, { shortfalls: err.shortfalls });
    throw err;
  }
}

/**
 * `poItems` are the PO's lines as locked, with their item_id; `noteLineIds` the id each received PO line's grn_items row will get. A
 * named warehouse is checked whether or not a line is tracked. Null when no received line names a tracked item.
 */
export function prepareReceiptStock(
  companyId: string, body: GRNInput, poItems: readonly DbRow[], noteLineIds: ReadonlyMap<string, string>,
): Promise<PreparedStock | null> {
  return asGrnRefusal(async () => {
    if (body.warehouseId) await assertCompanyWarehouse(companyId, body.warehouseId);
    const itemOf = new Map(poItems.map((p) => [String(p.id), p.item_id == null ? null : String(p.item_id)]));
    return prepareStock(companyId, body.items.flatMap((line) => {
      const itemId = itemOf.get(line.poItemId);
      return itemId && line.quantityReceived > 0 ? [{
        itemId, warehouseId: body.warehouseId ?? null, movementType: 'grn', quantity: line.quantityReceived, movementDate: body.receivedDate,
        sourceLineId: noteLineIds.get(line.poItemId)!,
      }] : [];
    }));
  });
}

export async function writeReceiptStock(stock: PreparedStock, grnId: string, userId: string): Promise<ReceiptStock> {
  const [warehouseId] = await asGrnRefusal(() => writeStock(stock, { type: GRN_SOURCE, id: grnId }, userId));
  return { warehouseId: warehouseId!, movements: stock.movements.length };
}

/** Null when the receipt wrote no movement (its items were not tracked when it was taken). */
export const prepareCancelStock = (companyId: string, grnId: string, deadline: number): Promise<PreparedStock | null> =>
  asGrnRefusal(() => prepareStockReversal(companyId, { type: GRN_SOURCE, id: grnId }, { deadline }));
