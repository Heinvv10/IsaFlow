/**
 * Why a stock movement was refused. `insufficient_stock`: an item's balance in a warehouse would fall below zero on `date`.
 * `item_deleted`: a tracked item was soft-deleted. `default_warehouse_inactive`: none was named and the default is inactive.
 * `typed_quantity`: a tracked item's quantity was typed by hand and has no movements behind it, so a first movement would replace it.
 */
export type StockRefusalCode = 'insufficient_stock' | 'future_stock_date' | 'warehouse_not_found' | 'item_deleted' | 'default_warehouse_inactive' | 'typed_quantity';

/** `typed_quantity` in words, for the ledger and for turning tracking on alike. `quantity` is a decimal string. */
export function typedQuantityMessage(items: ReadonlyArray<{ code: string; quantity: string }>): string {
  const one = items.length === 1;
  const named = `${items.slice(0, 10).map((i) => `${i.code} (${i.quantity})`).join(', ')}${items.length > 10 ? ` and ${items.length - 10} more` : ''}`;
  return `${one ? `Item ${items[0]!.code} has a quantity of ${items[0]!.quantity} that was` : `Items ${named} have quantities that were`} typed in by hand, with no stock movements behind ${one ? 'it' : 'them'}. `
    + `Opening stock cannot be recorded yet. To start counting from 0 instead, first clear ${one ? 'that quantity' : 'those quantities'}: ask a connected assistant (update_item with clear_typed_quantity: true) or send current_qty 0 to the items API. Then try again`;
}

/** One item and warehouse that would go negative: the first day it would, and the balance it would then have (a decimal string). */
export interface StockShortfall {
  itemId: string;
  itemCode: string;
  warehouseId: string | null;
  date: string;
  balance: string;
}

/** A refused stock movement, raised before anything is written. The message names at most the caller's own items and dates. */
export class StockLedgerError extends Error {
  readonly code = 'STOCK_LEDGER_REFUSED';
  constructor(message: string, readonly refusal: StockRefusalCode, readonly shortfalls: StockShortfall[] = []) {
    super(message);
    this.name = 'StockLedgerError';
  }
}
